import { expect, test } from "@playwright/test";
import type { ClientMessage } from "@foxban/shared";
import { createSampleBoard } from "@foxban/shared/sample-board";
import { createDemoServer } from "../src/demo/server";
import { memoryStorage, openDemoBoard as openWithHistory, snapshotOf, type DemoServer } from "./demo-helpers";

// Service-free (ADR 0049): every board change a visitor can make, sent to the demo server as the web client sends it
// (ADR 0132). What comes back is what the BoardDO would send: the echo, its server-only frames, or an error with the
// mutation id. "After a reload" is a fresh demo server over the same storage.

const NOW = Date.UTC(2026, 11, 5, 9, 0, 0);
const sample = createSampleBoard(NOW);

function demo() {
  const storage = memoryStorage();
  return { storage, server: createDemoServer({ storage, now: () => NOW }), reload: () => createDemoServer({ storage, now: () => NOW }) };
}

/** The board socket without the card history it also sends: demo-history.spec.ts covers that. */
async function openDemoBoard(server: DemoServer) {
  const board = await openWithHistory(server);
  return { ...board, send: (msg: Parameters<typeof board.send>[0]) => board.send(msg).filter((frame) => frame.type !== "activity.recorded") };
}

const refusal =(mutationId: string | null) => [{ type: "error", mutationId, message: expect.any(String) }];

test("a message the shared schemas reject is answered with an error, with its mutation id when it has one", async () => {
  const { server } = demo();
  const board = await openDemoBoard(server);
  expect(board.send("{not json")).toEqual(refusal(null));
  expect(board.send({ type: "card.teleport", id: "sample-card-drag" })).toEqual(refusal(null));
  // Every shape is strict: a key the protocol does not know is refused, not relayed.
  expect(board.send({ type: "column.rename", mutationId: "m-extra", id: "sample-col-todo", title: "Backlog", colour: "red" })).toEqual(refusal("m-extra"));
});

const create = (id: string, extra: Partial<Extract<ClientMessage, { type: "card.create" }>> = {}): ClientMessage => ({
  type: "card.create",
  mutationId: `m-create-${id}`,
  id,
  columnId: "sample-col-todo",
  title: `Card ${id}`,
  position: "a5",
  ...extra,
});

test.describe("cards", () => {
  test("a new card is echoed, then numbered after the sample board's ten, and the count goes on after a reload", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    const first = create("card-1");
    expect(board.send(first)).toEqual([first, { type: "card.numbered", mutationId: "m-create-card-1", id: "card-1", taskNumber: 11 }]);

    const reloaded = reload();
    expect((await snapshotOf(reloaded)).cards.find((card) => card.id === "card-1")).toMatchObject({ title: "Card card-1", taskNumber: 11 });
    expect((await openDemoBoard(reloaded)).send(create("card-2"))).toContainEqual(expect.objectContaining({ type: "card.numbered", id: "card-2", taskNumber: 12 }));
  });

  test("a new card may be assigned to You or a teammate, and is refused in a missing column, under a taken id or for anyone else", async () => {
    const { server } = demo();
    const board = await openDemoBoard(server);
    expect(board.send(create("card-mira", { assigneeId: "sample-mira" }))).toHaveLength(2);
    expect(board.send(create("card-you", { assigneeId: "sample-you" }))).toHaveLength(2);
    expect(board.send(create("card-x", { mutationId: "m-stranger", assigneeId: "someone-else" }))).toEqual(refusal("m-stranger"));
    expect(board.send(create("card-x", { mutationId: "m-nowhere", columnId: "no-such-column" }))).toEqual(refusal("m-nowhere"));
    expect(board.send(create("sample-card-drag", { mutationId: "m-taken" }))).toEqual(refusal("m-taken"));
    // Refusals took no number.
    expect(board.send(create("card-next"))).toContainEqual(expect.objectContaining({ type: "card.numbered", taskNumber: 13 }));
  });

  test("a card's edits are each echoed and stay after a reload", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    const id = "sample-card-labels";
    const edits: ClientMessage[] = [
      { type: "card.update", mutationId: "m-1", id, title: "Labelled", description: "Now with **more**." },
      { type: "card.move", mutationId: "m-2", id, columnId: "sample-col-doing", position: "Zz" },
      { type: "card.assign", mutationId: "m-3", id, assigneeId: "sample-theo" },
      { type: "card.prioritize", mutationId: "m-4", id, priority: "lowest" },
      { type: "card.retype", mutationId: "m-5", id, taskType: "spike" },
      { type: "card.schedule", mutationId: "m-6", id, dueDate: "2026-12-24" },
    ];
    for (const edit of edits) expect(board.send(edit)).toEqual([edit]);
    expect((await snapshotOf(reload())).cards.find((card) => card.id === id)).toMatchObject({
      title: "Labelled",
      description: "Now with **more**.",
      columnId: "sample-col-doing",
      position: "Zz",
      assigneeId: "sample-theo",
      priority: "lowest",
      taskType: "spike",
      dueDate: "2026-12-24",
    });
  });

  test("a card can be unassigned and unscheduled, but not moved to a missing column, given to a stranger, or a subtask retyped", async () => {
    const { server } = demo();
    const board = await openDemoBoard(server);
    expect(board.send({ type: "card.assign", mutationId: "m-1", id: "sample-card-assign", assigneeId: null })).toHaveLength(1);
    expect(board.send({ type: "card.schedule", mutationId: "m-2", id: "sample-card-assign", dueDate: null })).toHaveLength(1);
    expect(board.send({ type: "card.move", mutationId: "m-3", id: "sample-card-drag", columnId: "no-such-column", position: "a0" })).toEqual(refusal("m-3"));
    expect(board.send({ type: "card.assign", mutationId: "m-4", id: "sample-card-drag", assigneeId: "someone-else" })).toEqual(refusal("m-4"));
    expect(board.send({ type: "card.retype", mutationId: "m-5", id: "sample-card-subtask", taskType: "bug" })).toEqual(refusal("m-5"));
  });
});

const sampleCard = (id: string) => sample.snapshot.cards.find((card) => card.id === id)!;

test.describe("archive and restore", () => {
  test("archiving a card sends it archived, and it stays archived after a reload", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    const archive: ClientMessage = { type: "card.delete", mutationId: "m-archive", id: "sample-card-blocked" };
    expect(board.send(archive)).toEqual([
      archive,
      {
        type: "cards.archived",
        mutationId: "m-archive",
        cards: [{ ...sampleCard("sample-card-blocked"), archivedAt: NOW, archivedColumnTitle: "To do" }],
      },
    ]);
    const snapshot = await snapshotOf(reload());
    expect(snapshot.cards.map((card) => card.id)).not.toContain("sample-card-blocked");
    expect(snapshot.archivedCards).toEqual([expect.objectContaining({ id: "sample-card-blocked", archivedColumnTitle: "To do" })]);
  });

  test("a restored card comes back with its description, into the column it is restored to", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    board.send({ type: "card.delete", mutationId: "m-archive", id: "sample-card-blocked" });
    const restore: ClientMessage = { type: "card.restore", mutationId: "m-restore", id: "sample-card-blocked", columnId: "sample-col-doing", position: "a9" };
    expect(board.send(restore)).toEqual([restore, { type: "card.restored", id: "sample-card-blocked", description: sampleCard("sample-card-blocked").description }]);
    const snapshot = await snapshotOf(reload());
    expect(snapshot.archivedCards).toEqual([]);
    expect(snapshot.cards.find((card) => card.id === "sample-card-blocked")).toMatchObject({ columnId: "sample-col-doing", position: "a9", description: sampleCard("sample-card-blocked").description });
  });

  test("purging an archived card deletes it with its comments and links; an active card is not purged", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    const notArchived: ClientMessage = { type: "card.purge", mutationId: "m-purge-active", id: "sample-card-drag" };
    expect(board.send(notArchived)).toEqual([notArchived]);
    board.send({ type: "card.delete", mutationId: "m-archive", id: "sample-card-blocked" });
    const purge: ClientMessage = { type: "card.purge", mutationId: "m-purge", id: "sample-card-blocked" };
    expect(board.send(purge)).toEqual([purge, { type: "archive.purged", cardIds: ["sample-card-blocked"] }]);

    const reloaded = reload();
    const snapshot = await snapshotOf(reloaded);
    expect(snapshot.archivedCards).toEqual([]);
    expect(snapshot.cards.map((card) => card.id)).toContain("sample-card-drag");
    expect(snapshot.relations.map((relation) => relation.id)).toEqual(["sample-relation-subtask"]);
    expect(snapshot.commentCounts).not.toHaveProperty("sample-card-blocked");
    const comments = await reloaded.fetch(new Request("http://localhost/boards/demo-board/cards/sample-card-blocked/comments"));
    expect(((await comments.json()) as { comments: unknown[] }).comments).toEqual([]);
  });

  test("an archived card is read-only, and is restored only into a column that exists", async () => {
    const { server } = demo();
    const board = await openDemoBoard(server);
    board.send({ type: "card.delete", mutationId: "m-archive", id: "sample-card-checklist" });
    const id = "sample-card-checklist";
    const writes: ClientMessage[] = [
      { type: "card.update", mutationId: "m-1", id, title: "Edited" },
      { type: "card.move", mutationId: "m-2", id, columnId: "sample-col-doing", position: "a9" },
      { type: "card.assign", mutationId: "m-3", id, assigneeId: null },
      { type: "card.prioritize", mutationId: "m-4", id, priority: "low" },
      { type: "card.schedule", mutationId: "m-5", id, dueDate: null },
      { type: "card.retype", mutationId: "m-6", id, taskType: "bug" },
      { type: "card.delete", mutationId: "m-7", id },
      { type: "checklist.create", mutationId: "m-8", id: "item-new", cardId: id, text: "More", position: "a9" },
      { type: "checklist.update", mutationId: "m-9", id: "sample-check-1", done: true },
      { type: "checklist.delete", mutationId: "m-10", id: "sample-check-1" },
      { type: "comment.create", mutationId: "m-11", id: "comment-new", cardId: id, authorId: "sample-you", parentCommentId: null, body: "Hi", createdAt: NOW },
      { type: "label.assign", mutationId: "m-12", id: "join-new", cardId: id, labelId: "sample-label-design" },
      { type: "relation.create", mutationId: "m-13", id: "relation-new", sourceCardId: id, targetCardId: "sample-card-drag", kind: "relates" },
      { type: "card.restore", mutationId: "m-14", id, columnId: "no-such-column", position: "a9" },
      { type: "card.restore", mutationId: "m-15", id: "sample-card-drag", columnId: "sample-col-todo", position: "a9" },
    ];
    for (const write of writes) expect(board.send(write)).toEqual(refusal(write.mutationId));
  });
});

test.describe("columns", () => {
  test("a column rename is echoed and stays renamed after a reload", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    const rename: ClientMessage = { type: "column.rename", mutationId: "m-1", id: "sample-col-todo", title: "Backlog" };
    expect(board.send(rename)).toEqual([rename]);
    expect((await snapshotOf(reload())).columns.find((column) => column.id === "sample-col-todo")?.title).toBe("Backlog");
  });

  test("a new column is echoed and stays, moves are kept, and a taken id is refused", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    const add: ClientMessage = { type: "column.create", mutationId: "m-1", id: "col-review", title: "Review", position: "a3" };
    const move: ClientMessage = { type: "column.move", mutationId: "m-2", id: "col-review", position: "a1V" };
    expect(board.send(add)).toEqual([add]);
    expect(board.send(move)).toEqual([move]);
    expect(board.send({ ...add, mutationId: "m-3" })).toEqual(refusal("m-3"));
    expect((await snapshotOf(reload())).columns.find((column) => column.id === "col-review")).toMatchObject({ title: "Review", position: "a1V" });
  });

  test("deleting a column archives its cards under its title", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    const remove: ClientMessage = { type: "column.delete", mutationId: "m-delete", id: "sample-col-doing" };
    const frames = board.send(remove);
    expect(frames[0]).toEqual(remove);
    expect(frames.slice(1)).toEqual([{ type: "cards.archived", mutationId: "m-delete", cards: expect.any(Array) }]);
    const archived = frames[1]!.type === "cards.archived" ? frames[1]!.cards : [];
    expect(archived.map((card) => card.id).sort()).toEqual(["sample-card-assign", "sample-card-comments", "sample-card-epic", "sample-card-subtask"]);
    for (const card of archived) expect(card).toMatchObject({ archivedColumnTitle: "Doing", archivedAt: NOW, columnId: "sample-col-doing" });

    const snapshot = await snapshotOf(reload());
    expect(snapshot.columns.map((column) => column.id)).toEqual(["sample-col-todo", "sample-col-done"]);
    expect(snapshot.archivedCards.map((card) => card.id).sort()).toEqual(["sample-card-assign", "sample-card-comments", "sample-card-epic", "sample-card-subtask"]);
  });
});

test.describe("workflow", () => {
  test("the starting and completed columns are configured against the roles the visitor saw, and then guard their columns", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    // A new rightmost column takes the completed role while the roles follow the board's ends.
    board.send({ type: "column.create", mutationId: "m-0", id: "col-shipped", title: "Shipped", position: "a3" });
    const configure: ClientMessage = {
      type: "workflow.configure",
      mutationId: "m-1",
      expectedStartingColumnId: "sample-col-todo",
      expectedCompletedColumnId: "col-shipped",
      startingColumnId: "sample-col-doing",
      completedColumnId: "sample-col-done",
    };
    expect(board.send({ ...configure, mutationId: "m-same", completedColumnId: "sample-col-doing" })).toEqual(refusal("m-same"));
    expect(board.send({ ...configure, mutationId: "m-missing", completedColumnId: "no-such-column" })).toEqual(refusal("m-missing"));
    expect(board.send(configure)).toEqual([configure]);
    // Configured against roles that have since changed.
    expect(board.send({ ...configure, mutationId: "m-stale" })).toEqual(refusal("m-stale"));
    // A chosen role's column needs a replacement first; another column goes as usual.
    expect(board.send({ type: "column.delete", mutationId: "m-delete-role", id: "sample-col-done" })).toEqual(refusal("m-delete-role"));
    expect(board.send({ type: "column.delete", mutationId: "m-delete", id: "col-shipped" })).toHaveLength(1);

    const snapshot = await snapshotOf(reload());
    expect(snapshot.workflowRolesExplicit).toBe(true);
    expect(snapshot.columns.find((column) => column.starting)?.id).toBe("sample-col-doing");
    expect(snapshot.columns.find((column) => column.completed)?.id).toBe("sample-col-done");
  });
});

test.describe("checklist", () => {
  test("checklist items are added, ticked, renamed and deleted, and stay that way after a reload", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    const changes: ClientMessage[] = [
      { type: "checklist.create", mutationId: "m-1", id: "item-new", cardId: "sample-card-checklist", text: "Mine", position: "a3" },
      { type: "checklist.update", mutationId: "m-2", id: "sample-check-1", done: true },
      { type: "checklist.update", mutationId: "m-3", id: "sample-check-2", text: "Renamed" },
      { type: "checklist.delete", mutationId: "m-4", id: "sample-check-3" },
    ];
    for (const change of changes) expect(board.send(change)).toEqual([change]);
    expect((await snapshotOf(reload())).checklistItems).toEqual([
      { id: "sample-check-1", cardId: "sample-card-checklist", text: "Tick this item", done: true, position: "a0" },
      { id: "sample-check-2", cardId: "sample-card-checklist", text: "Renamed", done: false, position: "a1" },
      { id: "item-new", cardId: "sample-card-checklist", text: "Mine", done: false, position: "a3" },
    ]);
  });

  test("an item under a taken id or on a card that does not exist is refused", async () => {
    const { server } = demo();
    const board = await openDemoBoard(server);
    expect(board.send({ type: "checklist.create", mutationId: "m-1", id: "sample-check-1", cardId: "sample-card-checklist", text: "Again", position: "a3" })).toEqual(refusal("m-1"));
    expect(board.send({ type: "checklist.create", mutationId: "m-2", id: "item-new", cardId: "no-such-card", text: "Lost", position: "a0" })).toEqual(refusal("m-2"));
  });
});

test.describe("labels", () => {
  test("labels are created, edited, put on and taken off cards, and deleted from every card, and stay that way after a reload", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    const changes: ClientMessage[] = [
      { type: "label.create", mutationId: "m-1", id: "label-urgent", name: "Urgent", color: "red" },
      { type: "label.update", mutationId: "m-2", id: "label-urgent", name: "Very urgent" },
      { type: "label.assign", mutationId: "m-3", id: "join-urgent", cardId: "sample-card-drag", labelId: "label-urgent" },
      { type: "label.unassign", mutationId: "m-4", id: "sample-card-label-1" },
      { type: "label.delete", mutationId: "m-5", id: "sample-label-design" },
    ];
    for (const change of changes) expect(board.send(change)).toEqual([change]);
    const snapshot = await snapshotOf(reload());
    expect(snapshot.labels).toEqual([
      { id: "sample-label-tutorial", name: "Tutorial", color: "blue" },
      { id: "label-urgent", name: "Very urgent", color: "red" },
    ]);
    expect(snapshot.cardLabels).toEqual([
      { id: "sample-card-label-2", cardId: "sample-card-labels", labelId: "sample-label-tutorial" },
      { id: "join-urgent", cardId: "sample-card-drag", labelId: "label-urgent" },
    ]);
  });

  test("a label under a taken id, or one put on a missing card, of a missing label or under a taken id, is refused", async () => {
    const { server } = demo();
    const board = await openDemoBoard(server);
    expect(board.send({ type: "label.create", mutationId: "m-1", id: "sample-label-design", name: "Again", color: "red" })).toEqual(refusal("m-1"));
    expect(board.send({ type: "label.assign", mutationId: "m-2", id: "join-new", cardId: "no-such-card", labelId: "sample-label-design" })).toEqual(refusal("m-2"));
    expect(board.send({ type: "label.assign", mutationId: "m-3", id: "join-new", cardId: "sample-card-drag", labelId: "no-such-label" })).toEqual(refusal("m-3"));
    expect(board.send({ type: "label.assign", mutationId: "m-4", id: "sample-card-label-1", cardId: "sample-card-drag", labelId: "sample-label-design" })).toEqual(refusal("m-4"));
  });
});

test.describe("comments", () => {
  const comment = (id: string, extra: Partial<Extract<ClientMessage, { type: "comment.create" }>> = {}): ClientMessage => ({
    type: "comment.create",
    mutationId: `m-${id}`,
    id,
    cardId: "sample-card-drag",
    authorId: "sample-you",
    parentCommentId: null,
    body: `Comment ${id}`,
    createdAt: NOW,
    ...extra,
  });

  async function listed(server: ReturnType<typeof createDemoServer>, cardId = "sample-card-drag") {
    const response = await server.fetch(new Request(`http://localhost/boards/demo-board/cards/${cardId}/comments`));
    return ((await response.json()) as { comments: { id: string; body: string; deleted: boolean }[] }).comments
      .map(({ id, body, deleted }) => ({ id, body, deleted }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  test("your comments are posted, edited, answered and deleted, and their card's comments list shows each step, after a reload too", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    expect(board.send(comment("c-1"))).toEqual([comment("c-1")]);
    const edit: ClientMessage = { type: "comment.update", mutationId: "m-edit", id: "c-1", cardId: "sample-card-drag", body: "Edited", updatedAt: NOW + 1 };
    expect(board.send(edit)).toEqual([edit]);
    board.send(comment("c-2", { parentCommentId: "c-1", createdAt: NOW + 2 }));
    expect(await listed(reload())).toEqual([
      { id: "c-1", body: "Edited", deleted: false },
      { id: "c-2", body: "Comment c-2", deleted: false },
    ]);
    expect((await snapshotOf(reload())).commentCounts["sample-card-drag"]).toBe(2);

    // A root with a reply stays as a tombstone until its last reply goes.
    board.send({ type: "comment.delete", mutationId: "m-delete-1", id: "c-1", cardId: "sample-card-drag" });
    expect(await listed(reload())).toEqual([
      { id: "c-1", body: "", deleted: true },
      { id: "c-2", body: "Comment c-2", deleted: false },
    ]);
    board.send({ type: "comment.delete", mutationId: "m-delete-2", id: "c-2", cardId: "sample-card-drag" });
    expect(await listed(reload())).toEqual([]);
    expect((await snapshotOf(reload())).commentCounts).not.toHaveProperty("sample-card-drag");
  });

  test("comments are posted only as You, changed only by their author, and answered only on their own thread", async () => {
    const { server } = demo();
    const board = await openDemoBoard(server);
    board.send(comment("c-1"));
    board.send(comment("c-reply", { parentCommentId: "c-1" }));
    const refused: ClientMessage[] = [
      comment("c-as-mira", { authorId: "sample-mira" }),
      comment("c-1", { mutationId: "m-taken" }),
      comment("c-lost", { cardId: "no-such-card" }),
      // A reply to a reply, and a reply on another card's thread.
      comment("c-deep", { parentCommentId: "c-reply" }),
      comment("c-elsewhere", { cardId: "sample-card-checklist", parentCommentId: "c-1" }),
      // Mira's comment on the comments card.
      { type: "comment.update", mutationId: "m-edit-mira", id: "sample-comment-1", cardId: "sample-card-comments", body: "Mine now", updatedAt: NOW },
      { type: "comment.delete", mutationId: "m-delete-mira", id: "sample-comment-1", cardId: "sample-card-comments" },
      // Named under the wrong card.
      { type: "comment.update", mutationId: "m-edit-wrong-card", id: "c-1", cardId: "sample-card-checklist", body: "Moved?", updatedAt: NOW },
      { type: "comment.delete", mutationId: "m-delete-missing", id: "no-such-comment", cardId: "sample-card-drag" },
    ];
    for (const msg of refused) expect(board.send(msg)).toEqual(refusal(msg.mutationId));
    board.send({ type: "comment.delete", mutationId: "m-delete-1", id: "c-1", cardId: "sample-card-drag" });
    expect(board.send({ type: "comment.delete", mutationId: "m-delete-again", id: "c-1", cardId: "sample-card-drag" })).toEqual(refusal("m-delete-again"));
  });
});

test.describe("relations and subtasks", () => {
  const link = (id: string, sourceCardId: string, targetCardId: string, kind: "relates" | "blocks" | "subtask" = "relates"): ClientMessage => ({
    type: "relation.create",
    mutationId: `m-${id}`,
    id,
    sourceCardId,
    targetCardId,
    kind,
  });

  test("cards are linked and unlinked, a subtask link makes its target a subtask until it goes, and it all stays after a reload", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    for (const msg of [link("rel-relates", "sample-card-drag", "sample-card-tabs"), link("rel-sub", "sample-card-labels", "sample-card-drag", "subtask")]) {
      expect(board.send(msg)).toEqual([msg]);
    }
    let snapshot = await snapshotOf(reload());
    expect(snapshot.relations.map((relation) => relation.id)).toEqual(["sample-relation-subtask", "sample-relation-blocks", "rel-relates", "rel-sub"]);
    expect(snapshot.cards.find((card) => card.id === "sample-card-drag")?.taskType).toBe("subtask");

    const unlink: ClientMessage = { type: "relation.delete", mutationId: "m-unlink", id: "rel-sub" };
    expect(board.send(unlink)).toEqual([unlink]);
    snapshot = await snapshotOf(reload());
    expect(snapshot.relations.map((relation) => relation.id)).toEqual(["sample-relation-subtask", "sample-relation-blocks", "rel-relates"]);
    expect(snapshot.cards.find((card) => card.id === "sample-card-drag")?.taskType).toBe("task");
  });

  test("a link to itself, a second link of the same kind either way, a link to a missing card and an impossible subtask link are refused", async () => {
    const { server } = demo();
    const board = await openDemoBoard(server);
    const refused: ClientMessage[] = [
      link("rel-1", "sample-card-drag", "sample-card-drag"),
      // The epic already blocks the blocked card.
      link("rel-2", "sample-card-blocked", "sample-card-epic", "blocks"),
      link("rel-3", "sample-card-drag", "no-such-card"),
      link("sample-relation-blocks", "sample-card-drag", "sample-card-tabs"),
      // A subtask cannot have subtasks, a card has one parent, and a parent is never a subtask.
      link("rel-4", "sample-card-subtask", "sample-card-drag", "subtask"),
      link("rel-5", "sample-card-drag", "sample-card-subtask", "subtask"),
      link("rel-6", "sample-card-drag", "sample-card-epic", "subtask"),
    ];
    for (const msg of refused) expect(board.send(msg)).toEqual(refusal(msg.mutationId));
  });

  const subtask = (id: string, extra: Partial<Extract<ClientMessage, { type: "subtask.create" }>> = {}): ClientMessage => ({
    type: "subtask.create",
    mutationId: `m-${id}`,
    id,
    parentCardId: "sample-card-epic",
    relationId: `rel-${id}`,
    title: `Subtask ${id}`,
    position: "a5",
    ...extra,
  });

  test("a new subtask is numbered and linked to its parent, and a checklist item becomes one in its place", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    expect(board.send(subtask("sub-1"))).toEqual([subtask("sub-1"), { type: "card.numbered", mutationId: "m-sub-1", id: "sub-1", taskNumber: 11 }]);
    const convert = subtask("sub-2", { parentCardId: "sample-card-checklist", title: "Tick this item", checklistItemId: "sample-check-1" });
    expect(board.send(convert)).toEqual([convert, { type: "card.numbered", mutationId: "m-sub-2", id: "sub-2", taskNumber: 12 }]);

    const snapshot = await snapshotOf(reload());
    expect(snapshot.cards.filter((card) => card.id.startsWith("sub-"))).toEqual([
      expect.objectContaining({ id: "sub-1", title: "Subtask sub-1", taskType: "subtask", taskNumber: 11 }),
      expect.objectContaining({ id: "sub-2", title: "Tick this item", taskType: "subtask", taskNumber: 12 }),
    ]);
    expect(snapshot.relations).toEqual(expect.arrayContaining([
      { id: "rel-sub-1", sourceCardId: "sample-card-epic", targetCardId: "sub-1", kind: "subtask" },
      { id: "rel-sub-2", sourceCardId: "sample-card-checklist", targetCardId: "sub-2", kind: "subtask" },
    ]));
    expect(snapshot.checklistItems.map((item) => item.id)).toEqual(["sample-check-2", "sample-check-3"]);
  });

  test("a retried subtask keeps its number and takes no new one; any other use of its ids, a missing or subtask parent, or a changed item is refused", async () => {
    const { server } = demo();
    const board = await openDemoBoard(server);
    board.send(subtask("sub-1"));
    expect(board.send(subtask("sub-1"))).toEqual([subtask("sub-1"), { type: "card.numbered", mutationId: "m-sub-1", id: "sub-1", taskNumber: 11 }]);
    const refused: ClientMessage[] = [
      subtask("sub-1", { mutationId: "m-other-title", title: "Another title" }),
      subtask("sub-2", { mutationId: "m-taken-relation", relationId: "rel-sub-1" }),
      subtask("sub-3", { parentCardId: "no-such-card" }),
      subtask("sub-4", { parentCardId: "sample-card-subtask" }),
      // The item is on another card, or its text is not the title the visitor converted.
      subtask("sub-5", { parentCardId: "sample-card-drag", title: "Tick this item", checklistItemId: "sample-check-1" }),
      subtask("sub-6", { parentCardId: "sample-card-checklist", title: "Old text", checklistItemId: "sample-check-1" }),
    ];
    for (const msg of refused) expect(board.send(msg)).toEqual(refusal(msg.mutationId));
    expect(board.send(create("card-next"))).toContainEqual(expect.objectContaining({ type: "card.numbered", taskNumber: 12 }));
  });

  // The epic and its subtask sit in Doing at a2 and a3; a new rightmost column is the completed one while the roles follow the ends.
  const finish = (extra: Partial<Extract<ClientMessage, { type: "card.finish" }>> = {}): ClientMessage => ({
    type: "card.finish",
    mutationId: "m-finish",
    id: "sample-card-epic",
    columnId: "col-shipped",
    position: "a0",
    scope: "family",
    expectedParentColumnId: "sample-col-doing",
    expectedParentPosition: "a2",
    expectedFamily: [{ id: "sample-card-subtask", parentId: "sample-card-epic", columnId: "sample-col-doing", position: "a3" }],
    children: [{ id: "sample-card-subtask", position: "a1" }],
    ...extra,
  });

  test("finishing a family moves the parent and its open subtasks to the completed column together, and they stay done after a reload", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    board.send({ type: "column.create", mutationId: "m-column", id: "col-shipped", title: "Shipped", position: "a3" });
    expect(board.send(finish())).toEqual([finish()]);
    const snapshot = await snapshotOf(reload());
    expect(snapshot.cards.filter((card) => card.columnId === "col-shipped")).toEqual([
      expect.objectContaining({ id: "sample-card-epic", position: "a0", subtaskDone: true }),
      expect.objectContaining({ id: "sample-card-subtask", position: "a1", subtaskDone: true }),
    ]);
  });

  test("a family finish reviewed against a family that has since changed is refused", async () => {
    const { server } = demo();
    const board = await openDemoBoard(server);
    board.send({ type: "column.create", mutationId: "m-column", id: "col-shipped", title: "Shipped", position: "a3" });
    const stale: ClientMessage[] = [
      finish({ mutationId: "m-not-completed", columnId: "sample-col-todo" }),
      finish({ mutationId: "m-parent-moved", expectedParentPosition: "a1" }),
      finish({ mutationId: "m-family-changed", expectedFamily: [] }),
      finish({ mutationId: "m-children-left-out", children: [] }),
      finish({ mutationId: "m-children-twice", children: [{ id: "sample-card-subtask", position: "a1" }, { id: "sample-card-subtask", position: "a2" }] }),
    ];
    for (const msg of stale) expect(board.send(msg)).toEqual(refusal(msg.mutationId));
    // The parent alone, its open subtask left where it is.
    expect(board.send(finish({ mutationId: "m-parent", scope: "parent", children: [] }))).toHaveLength(1);
  });
});

test.describe("rebalance", () => {
  // Past the 40 characters at which the board rewrites the list a key landed in (ADR 0076).
  const LONG_KEY = `a1${"V".repeat(39)}`;

  test("a card dropped with a long key gets its column's cards re-keyed in their order, after a reload too", async () => {
    const { server, reload } = demo();
    const board = await openDemoBoard(server);
    const move: ClientMessage = { type: "card.move", mutationId: "m-move", id: "sample-card-drag", columnId: "sample-col-doing", position: LONG_KEY };
    const rekeyed = [
      { id: "sample-card-assign", position: "a0" },
      { id: "sample-card-comments", position: "a1" },
      { id: "sample-card-drag", position: "a2" },
      { id: "sample-card-epic", position: "a3" },
      { id: "sample-card-subtask", position: "a4" },
    ];
    expect(board.send(move)).toEqual([move, { type: "positions.rebalanced", table: "cards", positions: rekeyed }]);
    const doing = (await snapshotOf(reload())).cards.filter((card) => card.columnId === "sample-col-doing");
    expect(doing.map(({ id, position }) => ({ id, position })).sort((a, b) => a.position.localeCompare(b.position))).toEqual(rekeyed);
  });

  test("a new card's long key is re-keyed after its number, and a column's long key re-keys the columns", async () => {
    const { server } = demo();
    const board = await openDemoBoard(server);
    expect(board.send(create("card-long", { columnId: "sample-col-done", position: LONG_KEY })).map((frame) => frame.type)).toEqual(["card.create", "card.numbered", "positions.rebalanced"]);
    const move: ClientMessage = { type: "column.move", mutationId: "m-column", id: "sample-col-todo", position: LONG_KEY };
    expect(board.send(move)).toEqual([
      move,
      {
        type: "positions.rebalanced",
        table: "columns",
        positions: [
          { id: "sample-col-doing", position: "a0" },
          { id: "sample-col-todo", position: "a1" },
          { id: "sample-col-done", position: "a2" },
        ],
      },
    ]);
  });
});
