import { type ClientMessage, type ServerMessage } from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { CARD_TRANSFER_IMPORT_PATH, CARD_TRANSFER_PREPARE_PATH } from "../src/board-api";
import {
  type Client,
  closeOpenClients,
  transferHeaders,
  connect,
  snapshotOf,
  awaitMatching,
  awaitBroadcast,
  awaitActivity,
  awaitError,
} from "./board-do-kit";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(closeOpenClients);

describe("BoardDO subtasks", () => {
  /** Column A with a parent and a second column B, all through the wire. */
  async function seedParent(client: Client): Promise<void> {
    client.send({ type: "column.create", mutationId: "s-col-a", id: "col-a", title: "Todo", position: "a0" });
    await awaitBroadcast(client, "s-col-a");
    client.send({ type: "column.create", mutationId: "s-col-b", id: "col-b", title: "Doing", position: "a1" });
    await awaitBroadcast(client, "s-col-b");
    client.send({
      type: "card.create",
      mutationId: "s-parent",
      id: "parent-1",
      columnId: "col-a",
      title: "Parent task",
      position: "a0",
    });
    await awaitBroadcast(client, "s-parent");
    await awaitMatching(client, (m): m is Extract<ServerMessage, { type: "card.numbered" }> =>
      m.type === "card.numbered" && m.id === "parent-1",
    );
  }

  function createSubtask(
    client: Client,
    mutationId: string,
    overrides: Partial<Extract<ClientMessage, { type: "subtask.create" }>> = {},
  ): void {
    client.send({
      type: "subtask.create",
      mutationId,
      id: `${mutationId}-child`,
      parentCardId: "parent-1",
      relationId: `${mutationId}-rel`,
      title: "Write docs",
      position: "a1",
      ...overrides,
    });
  }

  it("starts a child in the starting column, completes it by moving it and keeps the family on restart", async () => {
    const board = "board-subtask-complete";
    const a = await connect(board);
    await snapshotOf(a);
    await seedParent(a);

    // The second column took the completed role, so moving the parent there completes it.
    a.send({ type: "card.move", mutationId: "m-parent", id: "parent-1", columnId: "col-b", position: "a0" });
    await awaitBroadcast(a, "m-parent");
    createSubtask(a, "sc-1");
    const broadcast = await awaitBroadcast(a, "sc-1");
    expect(broadcast).toMatchObject({ type: "subtask.create", id: "sc-1-child", parentCardId: "parent-1" });
    const numbered = await awaitMatching(a, (m): m is Extract<ServerMessage, { type: "card.numbered" }> =>
      m.type === "card.numbered" && m.id === "sc-1-child",
    );
    expect(numbered.taskNumber).toBeGreaterThan(0);
    const creationActivity = await awaitActivity(a, "sc-1");
    expect(creationActivity.map((activity) => [activity.cardId, activity.detail.type])).toEqual([
      ["sc-1-child", "card.created"],
      ["parent-1", "relation.added"],
      ["sc-1-child", "relation.added"],
    ]);

    // The child starts in the starting column, not in its parent's.
    const afterCreate = await snapshotOf(await connect(board));
    expect(afterCreate.cards.find((card) => card.id === "sc-1-child")).toMatchObject({
      columnId: "col-a",
      subtaskDone: false,
      taskType: "subtask",
    });

    // Subtask is a real immutable type and cannot become a parent itself.
    a.send({
      type: "card.retype",
      mutationId: "retype-child",
      id: "sc-1-child",
      taskType: "bug",
    });
    expect(await awaitError(a, "retype-child")).toMatchObject({
      message: "Subtask type cannot be changed.",
    });
    createSubtask(a, "nested-child", { parentCardId: "sc-1-child" });
    expect(await awaitError(a, "nested-child")).toMatchObject({
      message: "Subtasks cannot have subtasks.",
    });

    // Completion is the child's own move; the parent does not follow.
    a.send({ type: "card.move", mutationId: "cmp-1", id: "sc-1-child", columnId: "col-b", position: "a1" });
    await awaitBroadcast(a, "cmp-1");
    const completed = await snapshotOf(await connect(board));
    expect(completed.cards.map((card) => [card.id, card.columnId, card.subtaskDone])).toEqual([
      ["parent-1", "col-b", true],
      ["sc-1-child", "col-b", true],
    ]);
    a.send({ type: "card.move", mutationId: "reopen-1", id: "sc-1-child", columnId: "col-a", position: "a1" });
    await awaitBroadcast(a, "reopen-1");

    // A restarted DO serves the same family.
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    await expect(
      runInDurableObject(stub, (_instance, state) => state.abort("restart")),
    ).rejects.toThrow();
    const restarted = await snapshotOf(await connect(board));
    expect(restarted.cards.map((card) => [card.id, card.columnId, card.subtaskDone])).toEqual([
      ["parent-1", "col-b", true],
      ["sc-1-child", "col-a", false],
    ]);
    expect(restarted.relations).toEqual([
      { id: "sc-1-rel", sourceCardId: "parent-1", targetCardId: "sc-1-child", kind: "subtask" },
    ]);
  });
  it("converts a checklist item atomically, refusing a changed or missing item without touching either side", async () => {
    const board = "board-subtask-convert";
    const a = await connect(board);
    await snapshotOf(a);
    await seedParent(a);

    a.send({
      type: "checklist.create",
      mutationId: "ck-1",
      id: "item-1",
      cardId: "parent-1",
      text: "Write docs",
      position: "a0",
    });
    await awaitBroadcast(a, "ck-1");
    a.send({ type: "checklist.update", mutationId: "ck-done", id: "item-1", done: true });
    await awaitBroadcast(a, "ck-done");

    // The item changed underneath the click: nothing is written and it survives.
    createSubtask(a, "sc-changed", { title: "Write the docs", checklistItemId: "item-1" });
    expect(await awaitError(a, "sc-changed")).toMatchObject({
      message: "Checklist item changed. Try converting it again.",
    });

    // A missing item is its own refusal.
    createSubtask(a, "sc-missing", { checklistItemId: "item-gone" });
    expect(await awaitError(a, "sc-missing")).toMatchObject({
      message: "Checklist item is unavailable.",
    });

    const beforeSuccess = await snapshotOf(await connect(board));
    expect(beforeSuccess.cards.map((card) => card.id)).toEqual(["parent-1"]);
    expect(beforeSuccess.checklistItems.map((item) => item.id)).toEqual(["item-1"]);
    expect(beforeSuccess.relations).toEqual([]);

    // The accepted conversion copies the item's own done value and removes only it.
    createSubtask(a, "sc-ok", { checklistItemId: "item-1" });
    await awaitBroadcast(a, "sc-ok");
    const converted = await snapshotOf(await connect(board));
    expect(converted.checklistItems).toEqual([]);
    expect(converted.cards.find((card) => card.id === "sc-ok-child")).toMatchObject({
      title: "Write docs",
      subtaskDone: true,
      columnId: "col-b",
    });
    expect(converted.relations).toEqual([
      { id: "sc-ok-rel", sourceCardId: "parent-1", targetCardId: "sc-ok-child", kind: "subtask" },
    ]);
    // Conversion keeps its own history on the parent: the item it absorbed.
    expect((await awaitActivity(a, "sc-ok")).map((activity) => [activity.cardId, activity.detail.type])).toEqual([
      ["sc-ok-child", "card.created"],
      ["parent-1", "checklist.deleted"],
      ["parent-1", "relation.added"],
      ["sc-ok-child", "relation.added"],
    ]);
  });

  it("replays a deliberate retry as the same creation and refuses a conflicting identity", async () => {
    const board = "board-subtask-retry";
    const a = await connect(board);
    await snapshotOf(a);
    await seedParent(a);

    createSubtask(a, "retry-1");
    await awaitBroadcast(a, "retry-1");
    const firstNumber = await awaitMatching(a, (m): m is Extract<ServerMessage, { type: "card.numbered" }> =>
      m.type === "card.numbered" && m.id === "retry-1-child",
    );
    await awaitActivity(a, "retry-1");

    // The same ids arrive again: the same card, the same number, no second child
    // and no second history record.
    createSubtask(a, "retry-2", { id: "retry-1-child", relationId: "retry-1-rel" });
    await awaitBroadcast(a, "retry-2");
    const replayNumber = await awaitMatching(a, (m): m is Extract<ServerMessage, { type: "card.numbered" }> =>
      m.type === "card.numbered" && m.id === "retry-1-child",
    );
    expect(replayNumber.taskNumber).toBe(firstNumber.taskNumber);
    a.send({ type: "card.prioritize", mutationId: "after-replay", id: "retry-1-child", priority: "low" });
    await awaitBroadcast(a, "after-replay");
    expect((await a.next()).message).toMatchObject({
      type: "activity.recorded",
      mutationId: "after-replay",
      activities: [{ detail: { type: "priority.changed" } }],
    });
    const afterReplay = await snapshotOf(await connect(board));
    expect(afterReplay.cards.filter((card) => card.id === "retry-1-child")).toHaveLength(1);

    // A child id that already exists for another link is somebody else's identity.
    createSubtask(a, "conflict-1", { id: "retry-1-child", relationId: "other-rel" });
    expect(await awaitError(a, "conflict-1")).toMatchObject({
      message: "Subtask identity is already in use.",
    });
    // An unrelated card (no link at all) is never read as a successful creation.
    a.send({
      type: "card.create",
      mutationId: "plain-card",
      id: "plain-1",
      columnId: "col-a",
      title: "Plain",
      position: "a2",
    });
    await awaitBroadcast(a, "plain-card");
    await awaitMatching(a, (m): m is Extract<ServerMessage, { type: "card.numbered" }> =>
      m.type === "card.numbered" && m.id === "plain-1",
    );
    createSubtask(a, "conflict-2", { id: "plain-1", relationId: "plain-rel" });
    expect(await awaitError(a, "conflict-2")).toMatchObject({
      message: "Subtask identity is already in use.",
    });
  });

  it("rejects a replay whose stored title does not match the requested identity", async () => {
    const board = "board-subtask-title-identity";
    const a = await connect(board);
    await snapshotOf(a);
    await seedParent(a);

    // A stored child has since been renamed by a peer. A retry that names those
    // ids with a different title is a colliding identity, not this creation.
    createSubtask(a, "title-1");
    await awaitBroadcast(a, "title-1");
    await awaitMatching(a, (m): m is Extract<ServerMessage, { type: "card.numbered" }> =>
      m.type === "card.numbered" && m.id === "title-1-child",
    );
    a.send({
      type: "card.update",
      mutationId: "rename-child",
      id: "title-1-child",
      title: "Renamed by a peer",
    });
    await awaitBroadcast(a, "rename-child");

    createSubtask(a, "title-2", { id: "title-1-child", relationId: "title-1-rel" });
    expect(await awaitError(a, "title-2")).toMatchObject({
      message: "Subtask identity is already in use.",
    });

    // The exact identity still replays: same ids, same stored title, one child.
    createSubtask(a, "title-3", {
      id: "title-1-child",
      relationId: "title-1-rel",
      title: "Renamed by a peer",
    });
    await awaitBroadcast(a, "title-3");
    a.send({ type: "card.prioritize", mutationId: "after-title-replay", id: "title-1-child", priority: "low" });
    await awaitBroadcast(a, "after-title-replay");
    expect((await a.next()).message).toMatchObject({
      type: "activity.recorded",
      mutationId: "after-title-replay",
      activities: [{ detail: { type: "priority.changed" } }],
    });
    const snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.filter((card) => card.id === "title-1-child")).toHaveLength(1);
  });

  it("converts an item whose stored text carries surrounding whitespace", async () => {
    const board = "board-subtask-whitespace";
    const a = await connect(board);
    await snapshotOf(a);
    await seedParent(a);

    a.send({
      type: "checklist.create",
      mutationId: "ws-item",
      id: "item-ws",
      cardId: "parent-1",
      text: " Write docs ",
      position: "a0",
    });
    await awaitBroadcast(a, "ws-item");

    // The conversion sends the exact stored text, so only a real change refuses.
    createSubtask(a, "ws-convert", { title: " Write docs ", checklistItemId: "item-ws" });
    await awaitBroadcast(a, "ws-convert");
    const converted = await snapshotOf(await connect(board));
    expect(converted.checklistItems).toEqual([]);
    expect(converted.cards.find((card) => card.id === "ws-convert-child")).toMatchObject({
      title: " Write docs ",
    });
  });

  it("rejects a cycle that runs through a discarded legacy parent edge", async () => {
    const board = "board-subtask-legacy-cycle";
    const a = await connect(board);
    await snapshotOf(a);
    await seedParent(a);
    for (const id of ["card-x", "card-q", "card-r"]) {
      a.send({
        type: "card.create",
        mutationId: `seed-${id}`,
        id,
        columnId: "col-a",
        title: id,
        position: "a1",
      });
      await awaitBroadcast(a, `seed-${id}`);
      await awaitMatching(a, (m): m is Extract<ServerMessage, { type: "card.numbered" }> =>
        m.type === "card.numbered" && m.id === id,
      );
    }

    // Legacy rows predate hierarchy validation: P has TWO stored parents (X and
    // Q), and R is X's stored parent. Collapsing this into one parent per child
    // would drop one of those edges, so a walk that keeps only the last one never
    // reaches R and would accept the cycle below.
    await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_i, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO card_relations(id, source_card_id, target_card_id, kind) VALUES ('legacy-x-p', 'card-x', 'parent-1', 'subtask')");
      sql.exec("INSERT INTO card_relations(id, source_card_id, target_card_id, kind) VALUES ('legacy-q-p', 'card-q', 'parent-1', 'subtask')");
      sql.exec("INSERT INTO card_relations(id, source_card_id, target_card_id, kind) VALUES ('legacy-r-x', 'card-r', 'card-x', 'subtask')");
    });

    // parent-1 -> card-r would close card-r -> card-x -> parent-1 -> card-r.
    // Only the full traversal sees it: the target has no stored parent, the pair
    // is new, and neither endpoint is self-linked.
    a.send({
      type: "relation.create",
      mutationId: "close-cycle",
      id: "rel-close",
      sourceCardId: "parent-1",
      targetCardId: "card-r",
      kind: "subtask",
    });
    expect(await awaitError(a, "close-cycle")).toMatchObject({
      message: "Invalid subtask hierarchy.",
    });

    // A target that already owns a child may not itself become a subtask.
    a.send({
      type: "relation.create",
      mutationId: "bad-nested-link",
      id: "rel-nested",
      sourceCardId: "card-q",
      targetCardId: "card-r",
      kind: "subtask",
    });
    expect(await awaitError(a, "bad-nested-link")).toMatchObject({
      message: "Invalid subtask hierarchy.",
    });

    // Retaining that child edge through archive does not reopen the nesting path.
    a.send({ type: "card.delete", mutationId: "archive-x", id: "card-x" });
    await awaitBroadcast(a, "archive-x");
    await awaitMatching(a, (message): message is Extract<ServerMessage, { type: "cards.archived" }> =>
      message.type === "cards.archived",
    );
    a.send({
      type: "relation.create",
      mutationId: "bad-nested-archived",
      id: "rel-nested-archived",
      sourceCardId: "card-q",
      targetCardId: "card-r",
      kind: "subtask",
    });
    expect(await awaitError(a, "bad-nested-archived")).toMatchObject({
      message: "Invalid subtask hierarchy.",
    });
  });

  it("exports a completed, unlinked subtask's completion and lets the destination's columns decide", async () => {
    const source = "board-subtask-transfer-source";
    const destination = "board-subtask-transfer-dest";
    const a = await connect(source);
    await snapshotOf(a);
    await seedParent(a);
    createSubtask(a, "xfer-1");
    await awaitBroadcast(a, "xfer-1");

    // Complete the child by moving it, then unlink it: it keeps its column.
    a.send({ type: "card.move", mutationId: "xfer-done", id: "xfer-1-child", columnId: "col-b", position: "a1" });
    await awaitBroadcast(a, "xfer-done");
    a.send({ type: "relation.delete", mutationId: "xfer-unlink", id: "xfer-1-rel" });
    await awaitBroadcast(a, "xfer-unlink");
    const unlinked = await snapshotOf(await connect(source));
    expect(unlinked.relations).toEqual([]);
    expect(unlinked.cards.find((card) => card.id === "xfer-1-child")).toMatchObject({
      columnId: "col-b",
      subtaskDone: true,
      taskType: "task",
    });

    // The source bundle exports the completion.
    const sourceStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(source));
    const prepared = await sourceStub.fetch(
      `https://board.internal${CARD_TRANSFER_PREPARE_PATH}`,
      {
        method: "POST",
        headers: await transferHeaders(source),
        body: JSON.stringify({
          transferId: "xfer-subtask-1",
          cardId: "xfer-1-child",
          destinationBoardId: destination,
        }),
      },
    );
    expect(prepared.status).toBe(200);
    const preparedBody = await prepared.json<{ bundle: { card: { subtaskDone: boolean } } }>();
    expect(preparedBody.bundle.card.subtaskDone).toBe(true);

    // The destination has one column and so no completed one: nothing there is done.
    const destClient = await connect(destination);
    await snapshotOf(destClient);
    destClient.send({
      type: "column.create",
      mutationId: "dest-col",
      id: "dest-col-1",
      title: "Todo",
      position: "a0",
    });
    await awaitBroadcast(destClient, "dest-col");
    const destStub = env.BOARD_DO.get(env.BOARD_DO.idFromName(destination));
    const imported = await destStub.fetch(
      `https://board.internal${CARD_TRANSFER_IMPORT_PATH}`,
      {
        method: "POST",
        headers: await transferHeaders(destination),
        body: JSON.stringify({
          transferId: "xfer-subtask-1",
          sourceBoardId: source,
          destinationColumnId: "dest-col-1",
          assigneeId: null,
          bundle: preparedBody.bundle,
        }),
      },
    );
    expect(imported.status).toBe(200);
    const afterImport = await snapshotOf(await connect(destination));
    expect(afterImport.cards.find((card) => card.title === "Write docs")?.subtaskDone).toBe(false);
  });
  it("refuses a subtask under an archived parent with its own message and leaves the child where it is", async () => {
    const board = "board-subtask-unavailable";
    const a = await connect(board);
    await snapshotOf(a);
    await seedParent(a);
    createSubtask(a, "live-1");
    await awaitBroadcast(a, "live-1");

    // Archive is per card: only the parent goes, and creation under it is refused
    // by name.
    a.send({ type: "card.delete", mutationId: "del-parent", id: "parent-1" });
    await awaitBroadcast(a, "del-parent");
    const archived = await awaitMatching(a, (m): m is Extract<ServerMessage, { type: "cards.archived" }> =>
      m.type === "cards.archived",
    );
    expect(archived.cards.map((card) => card.id)).toEqual(["parent-1"]);
    createSubtask(a, "after-archive");
    expect(await awaitError(a, "after-archive")).toMatchObject({
      message: "Parent task is unavailable.",
    });

    const snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.map((card) => [card.id, card.columnId])).toEqual([["live-1-child", "col-a"]]);
    expect(snapshot.archivedCards.map((card) => card.id)).toEqual(["parent-1"]);
  });
  it("archives only the card it names and restores it into the column it is sent to", async () => {
    const board = "board-subtask-archive";
    const a = await connect(board);
    await snapshotOf(a);
    await seedParent(a);
    createSubtask(a, "arch-1");
    await awaitBroadcast(a, "arch-1");

    // Deleting the parent archives it alone; the child keeps its own column.
    a.send({ type: "card.delete", mutationId: "arch-parent", id: "parent-1" });
    await awaitBroadcast(a, "arch-parent");
    const frame = await awaitMatching(a, (message): message is Extract<ServerMessage, { type: "cards.archived" }> =>
      message.type === "cards.archived",
    );
    expect(frame.cards.map((card) => [card.id, card.columnId, card.archivedColumnTitle])).toEqual([
      ["parent-1", "col-a", "Todo"],
    ]);
    const afterArchive = await snapshotOf(await connect(board));
    expect(afterArchive.cards.map((card) => card.id)).toEqual(["arch-1-child"]);

    // Restore uses the submitted column, retained link or not.
    a.send({ type: "card.restore", mutationId: "restore-parent", id: "parent-1", columnId: "col-b", position: "a0" });
    await awaitBroadcast(a, "restore-parent");
    const restored = await snapshotOf(await connect(board));
    expect(restored.archivedCards).toEqual([]);
    expect(restored.cards.map((card) => [card.id, card.columnId, card.subtaskDone]).sort()).toEqual([
      ["arch-1-child", "col-a", false],
      ["parent-1", "col-b", true],
    ]);
    expect(restored.relations).toHaveLength(1);
  });

  it("deleting a column archives only the cards stored in it", async () => {
    const board = "board-subtask-column-delete";
    const a = await connect(board);
    await snapshotOf(a);
    await seedParent(a);
    createSubtask(a, "col-1");
    await awaitBroadcast(a, "col-1");
    a.send({ type: "card.move", mutationId: "parent-to-b", id: "parent-1", columnId: "col-b", position: "a0" });
    await awaitBroadcast(a, "parent-to-b");
    a.send({ type: "column.delete", mutationId: "del-b", id: "col-b" });
    await awaitBroadcast(a, "del-b");
    const frame = await awaitMatching(a, (m): m is Extract<ServerMessage, { type: "cards.archived" }> =>
      m.type === "cards.archived",
    );
    expect(frame.cards.map((card) => [card.id, card.columnId, card.archivedColumnTitle])).toEqual([
      ["parent-1", "col-b", "Doing"],
    ]);
    const snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.map((card) => [card.id, card.columnId])).toEqual([["col-1-child", "col-a"]]);
  });
  it("refuses invalid subtask links through relation.create", async () => {
    const board = "board-subtask-invalid-links";
    const a = await connect(board);
    await snapshotOf(a);
    await seedParent(a);
    a.send({
      type: "card.create",
      mutationId: "second-card",
      id: "card-2",
      columnId: "col-a",
      title: "Second",
      position: "a1",
    });
    await awaitBroadcast(a, "second-card");
    await awaitMatching(a, (m): m is Extract<ServerMessage, { type: "card.numbered" }> =>
      m.type === "card.numbered" && m.id === "card-2",
    );

    // A self-link is not a hierarchy.
    a.send({
      type: "relation.create",
      mutationId: "bad-self",
      id: "rel-self",
      sourceCardId: "parent-1",
      targetCardId: "parent-1",
      kind: "subtask",
    });
    expect(await awaitError(a, "bad-self")).toMatchObject({ message: "Invalid subtask hierarchy." });

    // A missing endpoint is not a hierarchy either.
    a.send({
      type: "relation.create",
      mutationId: "bad-missing",
      id: "rel-missing",
      sourceCardId: "parent-1",
      targetCardId: "ghost",
      kind: "subtask",
    });
    expect(await awaitError(a, "bad-missing")).toMatchObject({
      message: "Invalid subtask hierarchy.",
    });

    // The first valid link lands.
    a.send({
      type: "relation.create",
      mutationId: "ok-link",
      id: "rel-ok",
      sourceCardId: "parent-1",
      targetCardId: "card-2",
      kind: "subtask",
    });
    await awaitBroadcast(a, "ok-link");

    // A third card may not become a second parent of the same child.
    a.send({
      type: "card.create",
      mutationId: "third-card",
      id: "card-3",
      columnId: "col-a",
      title: "Third",
      position: "a2",
    });
    await awaitBroadcast(a, "third-card");
    await awaitMatching(a, (m): m is Extract<ServerMessage, { type: "card.numbered" }> =>
      m.type === "card.numbered" && m.id === "card-3",
    );
    a.send({
      type: "relation.create",
      mutationId: "bad-second-parent",
      id: "rel-second",
      sourceCardId: "card-3",
      targetCardId: "card-2",
      kind: "subtask",
    });
    expect(await awaitError(a, "bad-second-parent")).toMatchObject({
      message: "Invalid subtask hierarchy.",
    });

    // A cycle back through the child is refused as well: walking up from the new
    // parent reaches it.
    a.send({
      type: "relation.create",
      mutationId: "bad-cycle",
      id: "rel-cycle",
      sourceCardId: "card-2",
      targetCardId: "parent-1",
      kind: "subtask",
    });
    expect(await awaitError(a, "bad-cycle")).toMatchObject({
      message: "Invalid subtask hierarchy.",
    });

    // Related-card links keep their old policy: no hierarchy rules apply.
    a.send({
      type: "relation.create",
      mutationId: "ok-relates",
      id: "rel-relates",
      sourceCardId: "card-2",
      targetCardId: "parent-1",
      kind: "relates",
    });
    await awaitBroadcast(a, "ok-relates");

    // The stored board holds exactly the accepted links.
    const snapshot = await snapshotOf(await connect(board));
    expect(snapshot.relations).toEqual([
      { id: "rel-ok", sourceCardId: "parent-1", targetCardId: "card-2", kind: "subtask" },
      { id: "rel-relates", sourceCardId: "card-2", targetCardId: "parent-1", kind: "relates" },
    ]);
    expect(snapshot.cards.find((card) => card.id === "card-2")?.taskType).toBe("subtask");
  });

  it("migrates existing rows to incomplete without touching anything else", async () => {
    const board = "board-subtask-v21";
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    const initial = await connect(board);
    await snapshotOf(initial);
    initial.close();

    // Roll the schema back to v20 and drop the completion column, with a card already there.
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE cards DROP COLUMN subtask_done");
      sql.exec("UPDATE meta SET value = 20 WHERE key = 'schema_version'");
      sql.exec("INSERT INTO columns(id, title, position) VALUES ('col-legacy', 'Legacy', 'a0')");
      sql.exec(
        `INSERT INTO cards(
           id, column_id, title, description, position, priority, task_type,
           created_at, updated_at, task_number
         ) VALUES ('card-legacy', 'col-legacy', 'Legacy card', 'kept', 'a0', 'high', 'bug', 100, 100, 1)`,
      );
    });

    // The next request runs migrations v21 and v22.
    await expect(
      runInDurableObject(stub, (_instance, state) => state.abort("restart")),
    ).rejects.toThrow();
    const migrated = await snapshotOf(await connect(board));
    expect(migrated.cards).toHaveLength(1);
    expect(migrated.cards[0]).toMatchObject({
      id: "card-legacy",
      title: "Legacy card",
      description: "kept",
      priority: "high",
      taskType: "bug",
      subtaskDone: false,
    });
  });

  it("migrates existing linked children to the immutable subtask type", async () => {
    const board = "board-subtask-v22";
    const a = await connect(board);
    await snapshotOf(a);
    await seedParent(a);
    createSubtask(a, "legacy-type");
    await awaitBroadcast(a, "legacy-type");
    await awaitMatching(a, (message): message is Extract<ServerMessage, { type: "card.numbered" }> =>
      message.type === "card.numbered" && message.id === "legacy-type-child",
    );
    a.send({
      type: "card.create",
      mutationId: "legacy-grandchild-card",
      id: "legacy-grandchild",
      columnId: "col-b",
      title: "Legacy grandchild",
      position: "a2",
    });
    await awaitBroadcast(a, "legacy-grandchild-card");
    await awaitMatching(a, (message): message is Extract<ServerMessage, { type: "card.numbered" }> =>
      message.type === "card.numbered" && message.id === "legacy-grandchild",
    );
    a.close();

    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE cards SET task_type = 'task' WHERE id IN ('legacy-type-child', 'legacy-grandchild')",
      );
      state.storage.sql.exec(
        `INSERT INTO card_relations(id, source_card_id, target_card_id, kind)
         VALUES ('legacy-nested-rel', 'legacy-type-child', 'legacy-grandchild', 'subtask')`,
      );
      state.storage.sql.exec(
        "UPDATE meta SET value = 21 WHERE key = 'schema_version'",
      );
    });
    await expect(
      runInDurableObject(stub, (_instance, state) => state.abort("restart")),
    ).rejects.toThrow();

    const migrated = await snapshotOf(await connect(board));
    expect(migrated.cards.find((card) => card.id === "legacy-type-child")?.taskType).toBe(
      "subtask",
    );
    expect(migrated.cards.find((card) => card.id === "legacy-grandchild")).toMatchObject({
      taskType: "subtask",
      columnId: "col-a",
    });
    expect(migrated.relations).toEqual([
      {
        id: "legacy-type-rel",
        sourceCardId: "parent-1",
        targetCardId: "legacy-type-child",
        kind: "subtask",
      },
    ]);
  });
});

describe("subtask mode conversion (ADR 0067)", () => {
  type LegacyCard = { id: string; column: string; position: string; type?: "task" | "subtask"; done?: boolean; archived?: boolean };
  type Legacy = {
    columns: Array<[id: string, position: string]>;
    roles?: { starting: string; completed: string };
    cards: LegacyCard[];
    relations: Array<[id: string, source: string, target: string, kind?: string]>;
  };
  const stubOf = (board: string) => env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
  async function restart(board: string): Promise<void> {
    await expect(runInDurableObject(stubOf(board), (_instance, state) => state.abort("restart"))).rejects.toThrow();
  }
  /** Writes a board as schema v28 left it, restarts the DO so the conversion step runs, and reads it back. */
  async function convert(board: string, legacy: Legacy) {
    const initial = await connect(board);
    await snapshotOf(initial);
    initial.close();
    await runInDurableObject(stubOf(board), (_instance, state) => {
      const sql = state.storage.sql;
      for (const [id, position] of legacy.columns) {
        sql.exec(
          "INSERT INTO columns(id, title, position, starting, completed) VALUES (?, ?, ?, ?, ?)",
          id, id, position, legacy.roles?.starting === id ? 1 : 0, legacy.roles?.completed === id ? 1 : 0,
        );
      }
      legacy.cards.forEach((card, index) => {
        sql.exec(
          `INSERT INTO cards(id, column_id, title, description, position, task_number, priority,
                             task_type, subtask_done, created_at, updated_at, archived_at, archived_column_title)
           VALUES (?, ?, ?, '', ?, ?, 'medium', ?, ?, 1, 1, ?, ?)`,
          card.id, card.column, card.id, card.position, index + 1, card.type ?? "task", card.done ? 1 : 0,
          card.archived ? 1 : null, card.archived ? "Old" : null,
        );
      });
      for (const [id, source, target, kind] of legacy.relations) {
        sql.exec(
          "INSERT INTO card_relations(id, source_card_id, target_card_id, kind) VALUES (?, ?, ?, ?)",
          id, source, target, kind ?? "subtask",
        );
      }
      sql.exec("UPDATE meta SET value = 28 WHERE key = 'schema_version'");
    });
    await restart(board);
    return snapshotOf(await connect(board));
  }
  const placement = (snapshot: Awaited<ReturnType<typeof snapshotOf>>, id: string) => {
    const card = snapshot.cards.find((candidate) => candidate.id === id)!;
    return [card.columnId, card.taskType] as const;
  };
  const three: Legacy["columns"] = [["first", "a0"], ["work", "a1"], ["done", "a2"]];

  it("gives the leftmost column the starting role and the rightmost the completed one", async () => {
    const snapshot = await convert("conv-roles", { columns: [["mid", "a1"], ["last", "a2"], ["first", "a0"]], cards: [], relations: [] });
    expect(
      snapshot.columns.map((c) => [c.id, c.starting, c.completed]).sort(),
    ).toEqual([["first", true, false], ["last", false, true], ["mid", false, false]]);
    // No cards: the roles keep following the board's ends.
    expect(snapshot.workflowRolesExplicit).toBe(false);
  });

  it("makes the roles explicit when it assigns them to a board that holds any card, archived or not", async () => {
    const columns: Legacy["columns"] = [["first", "a0"], ["last", "a1"]];
    const active = await convert("conv-explicit-active", { columns, cards: [{ id: "task", column: "first", position: "a0" }], relations: [] });
    expect(active.workflowRolesExplicit).toBe(true);
    const archived = await convert("conv-explicit-archived", { columns, cards: [{ id: "gone", column: "first", position: "a0", archived: true }], relations: [] });
    expect(archived.workflowRolesExplicit).toBe(true);
    // A single column with cards got no roles, so nothing was chosen for it.
    const single = await convert("conv-explicit-single", { columns: [["only", "a0"]], cards: [{ id: "task", column: "only", position: "a0" }], relations: [] });
    expect(single.workflowRolesExplicit).toBe(false);
  });

  it("moves a finished child to the completed column, after that column's own cards", async () => {
    const snapshot = await convert("conv-done", {
      columns: three,
      cards: [
        { id: "parent", column: "work", position: "a0" },
        { id: "finished", column: "done", position: "a3" },
        { id: "child", column: "first", position: "a5", type: "subtask", done: true },
      ],
      relations: [["link", "parent", "child"]],
    });
    expect(placement(snapshot, "child")).toEqual(["done", "subtask"]);
    const child = snapshot.cards.find((card) => card.id === "child")!;
    expect(child.position > "a3").toBe(true);
    expect(child.subtaskDone).toBe(true);
    expect(placement(snapshot, "parent")).toEqual(["work", "task"]);
    expect(snapshot.relations).toEqual([{ id: "link", sourceCardId: "parent", targetCardId: "child", kind: "subtask" }]);
  });

  it("sends an unfinished child under a completed parent to the starting column", async () => {
    const snapshot = await convert("conv-open-under-done", {
      columns: three,
      cards: [
        { id: "first-card", column: "first", position: "a0" },
        { id: "parent", column: "done", position: "a0" },
        { id: "child", column: "work", position: "a1", type: "subtask" },
      ],
      relations: [["link", "parent", "child"]],
    });
    expect(placement(snapshot, "child")).toEqual(["first", "subtask"]);
    expect(snapshot.cards.find((card) => card.id === "child")!.position > "a0").toBe(true);
    expect(snapshot.cards.find((card) => card.id === "child")!.subtaskDone).toBe(false);
  });

  it("keeps an unfinished child in the column it was shown in, appending movers in their position order", async () => {
    const snapshot = await convert("conv-displayed", {
      columns: three,
      cards: [
        { id: "parent", column: "work", position: "a0" },
        { id: "stays", column: "work", position: "a9", type: "subtask" },
        { id: "late", column: "first", position: "a3", type: "subtask" },
        { id: "early", column: "first", position: "a1", type: "subtask" },
      ],
      relations: [["l1", "parent", "stays"], ["l2", "parent", "late"], ["l3", "parent", "early"]],
    });
    // Shown in the parent's column whatever the stale fallback says.
    for (const id of ["stays", "late", "early"]) expect(placement(snapshot, id)).toEqual(["work", "subtask"]);
    const position = (id: string) => snapshot.cards.find((card) => card.id === id)!.position;
    expect(position("stays")).toBe("a9");
    expect(position("early") > "a9" && position("late") > position("early")).toBe(true);
  });

  it("turns children with no parent the forest accepts into tasks and drops only their subtask links", async () => {
    const snapshot = await convert("conv-detached", {
      columns: three,
      cards: [
        { id: "p1", column: "work", position: "a0" },
        { id: "p2", column: "work", position: "a1" },
        { id: "gone-parent", column: "work", position: "a2", archived: true },
        { id: "loose", column: "work", position: "a3", type: "subtask" },
        { id: "cycle-a", column: "work", position: "a4", type: "subtask" },
        { id: "cycle-b", column: "work", position: "a5", type: "subtask" },
        { id: "two-parents", column: "work", position: "a6", type: "subtask" },
        { id: "kept", column: "work", position: "a7", type: "subtask" },
        { id: "ok", column: "work", position: "a8", type: "subtask" },
      ],
      relations: [
        ["cycle-1", "cycle-a", "cycle-b"],
        ["cycle-2", "cycle-b", "cycle-a"],
        ["two-1", "p1", "two-parents"],
        ["two-2", "p2", "two-parents"],
        ["kept-link", "gone-parent", "kept"],
        ["ok-link", "p1", "ok"],
        ["unrelated", "p1", "loose", "blocks"],
      ],
    });
    for (const id of ["loose", "cycle-a", "cycle-b", "two-parents"]) {
      expect(placement(snapshot, id)).toEqual(["work", "task"]);
    }
    // A child of an archived parent keeps its link: restoring the parent reattaches it.
    expect(placement(snapshot, "kept")).toEqual(["work", "subtask"]);
    expect(placement(snapshot, "ok")).toEqual(["work", "subtask"]);
    expect(snapshot.relations.map((relation) => relation.id).sort()).toEqual(["kept-link", "ok-link", "unrelated"]);
  });

  it("places a child of an archived parent by its own data", async () => {
    const snapshot = await convert("conv-archived-parent", {
      columns: three,
      cards: [
        { id: "gone", column: "work", position: "a0", archived: true },
        { id: "first-card", column: "first", position: "a0" },
        { id: "finished", column: "first", position: "a1", type: "subtask", done: true },
        { id: "open-in-done", column: "done", position: "a2", type: "subtask" },
        { id: "open-in-work", column: "work", position: "a3", type: "subtask" },
      ],
      relations: [["l1", "gone", "finished"], ["l2", "gone", "open-in-done"], ["l3", "gone", "open-in-work"]],
    });
    // Done goes to the completed column; an open child stored there stays open in the starting column.
    expect(placement(snapshot, "finished")).toEqual(["done", "subtask"]);
    expect(placement(snapshot, "open-in-done")).toEqual(["first", "subtask"]);
    expect(placement(snapshot, "open-in-work")).toEqual(["work", "subtask"]);
    expect(snapshot.relations.map((relation) => relation.id).sort()).toEqual(["l1", "l2", "l3"]);
    expect(snapshot.archivedCards.map((card) => card.id)).toEqual(["gone"]);
  });

  it("keeps a child under its active parent when a second parent is archived", async () => {
    const snapshot = await convert("conv-active-and-archived-parent", {
      columns: three,
      cards: [
        { id: "active", column: "work", position: "a0" },
        { id: "gone", column: "work", position: "a1", archived: true },
        { id: "child", column: "first", position: "a2", type: "subtask" },
      ],
      relations: [["live", "active", "child"], ["old", "gone", "child"]],
    });
    // Displayed under the active parent in Work, so it stays a subtask there with both links.
    expect(placement(snapshot, "child")).toEqual(["work", "subtask"]);
    expect(snapshot.relations.map((relation) => relation.id).sort()).toEqual(["live", "old"]);
  });

  it("leaves a board that already has a starting column exactly as it is", async () => {
    const legacy: Legacy = {
      columns: three,
      roles: { starting: "work", completed: "done" },
      cards: [
        { id: "parent", column: "done", position: "a0" },
        { id: "child", column: "first", position: "a1", type: "subtask", done: true },
        { id: "loose", column: "first", position: "a2", type: "subtask" },
      ],
      relations: [["link", "parent", "child"]],
    };
    const snapshot = await convert("conv-configured", legacy);
    expect(snapshot.columns.map((c) => [c.id, c.starting, c.completed]).sort()).toEqual([
      ["done", false, true], ["first", false, false], ["work", true, false],
    ]);
    // An admin chose these roles, so they stay.
    expect(snapshot.workflowRolesExplicit).toBe(true);
    expect(snapshot.cards.map((card) => [card.id, card.columnId, card.position, card.taskType])).toEqual([
      ["parent", "done", "a0", "task"], ["child", "first", "a1", "subtask"], ["loose", "first", "a2", "subtask"],
    ]);
    expect(snapshot.relations).toHaveLength(1);
  });

  it("gives a board with fewer than two columns no roles and keeps children in their parent's column", async () => {
    const snapshot = await convert("conv-one-column", {
      columns: [["only", "a0"]],
      cards: [
        { id: "parent", column: "only", position: "a0" },
        { id: "child", column: "only", position: "a1", type: "subtask", done: true },
        { id: "loose", column: "only", position: "a2", type: "subtask" },
      ],
      relations: [["link", "parent", "child"]],
    });
    expect(snapshot.columns.map((c) => [c.id, c.starting, c.completed])).toEqual([["only", false, false]]);
    expect(placement(snapshot, "child")).toEqual(["only", "subtask"]);
    expect(placement(snapshot, "loose")).toEqual(["only", "task"]);
    // With no completed column nothing is done, whatever the old flag said.
    expect(snapshot.cards.some((card) => card.subtaskDone)).toBe(false);

    const empty = await convert("conv-no-columns", { columns: [], cards: [], relations: [] });
    expect(empty.columns).toEqual([]);
    expect(empty.cards).toEqual([]);
  });

  it("does not touch archived cards or the links they keep", async () => {
    const snapshot = await convert("conv-archived", {
      columns: three,
      cards: [
        { id: "parent", column: "work", position: "a0" },
        { id: "archived-child", column: "first", position: "a1", type: "subtask", done: true, archived: true },
        { id: "archived-loose", column: "first", position: "a2", type: "subtask", archived: true },
      ],
      relations: [["link", "parent", "archived-child"]],
    });
    expect(snapshot.archivedCards.map((card) => [card.id, card.columnId, card.position, card.taskType])).toEqual([
      ["archived-child", "first", "a1", "subtask"], ["archived-loose", "first", "a2", "subtask"],
    ]);
    expect(snapshot.relations).toHaveLength(1);
    expect(snapshot.cards.map((card) => card.id)).toEqual(["parent"]);
  });

  it("changes nothing when run a second time", async () => {
    const board = "conv-twice";
    const first = await convert(board, {
      columns: three,
      cards: [
        { id: "parent", column: "work", position: "a0" },
        { id: "child", column: "first", position: "a1", type: "subtask", done: true },
        { id: "open", column: "first", position: "a2", type: "subtask" },
        { id: "loose", column: "first", position: "a3", type: "subtask" },
      ],
      relations: [["l1", "parent", "child"], ["l2", "parent", "open"]],
    });
    // The first pass did convert.
    expect(placement(first, "child")).toEqual(["done", "subtask"]);
    expect(placement(first, "open")).toEqual(["work", "subtask"]);
    expect(placement(first, "loose")).toEqual(["first", "task"]);
    await runInDurableObject(stubOf(board), (_instance, state) => {
      state.storage.sql.exec("UPDATE meta SET value = 28 WHERE key = 'schema_version'");
    });
    await restart(board);
    const second = await snapshotOf(await connect(board));
    expect(second.cards).toEqual(first.cards);
    expect(second.columns).toEqual(first.columns);
    expect(second.relations).toEqual(first.relations);
  });
});
