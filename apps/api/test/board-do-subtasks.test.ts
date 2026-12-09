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
    await awaitMatching(
      client,
      (m): m is Extract<ServerMessage, { type: "card.numbered" }> => m.type === "card.numbered" && m.id === "parent-1",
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
    const numbered = await awaitMatching(
      a,
      (m): m is Extract<ServerMessage, { type: "card.numbered" }> =>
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
    await expect(runInDurableObject(stub, (_instance, state) => state.abort("restart"))).rejects.toThrow();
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
    const firstNumber = await awaitMatching(
      a,
      (m): m is Extract<ServerMessage, { type: "card.numbered" }> =>
        m.type === "card.numbered" && m.id === "retry-1-child",
    );
    await awaitActivity(a, "retry-1");

    // The same ids arrive again: the same card, the same number, no second child
    // and no second history record.
    createSubtask(a, "retry-2", { id: "retry-1-child", relationId: "retry-1-rel" });
    await awaitBroadcast(a, "retry-2");
    const replayNumber = await awaitMatching(
      a,
      (m): m is Extract<ServerMessage, { type: "card.numbered" }> =>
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
    await awaitMatching(
      a,
      (m): m is Extract<ServerMessage, { type: "card.numbered" }> => m.type === "card.numbered" && m.id === "plain-1",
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
    await awaitMatching(
      a,
      (m): m is Extract<ServerMessage, { type: "card.numbered" }> =>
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

  it("rejects a cycle that runs through a discarded extra parent edge", async () => {
    const board = "board-subtask-extra-parent-cycle";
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
      await awaitMatching(
        a,
        (m): m is Extract<ServerMessage, { type: "card.numbered" }> => m.type === "card.numbered" && m.id === id,
      );
    }

    // Rows written straight to storage, past hierarchy validation: P has TWO stored parents (X and
    // Q), and R is X's stored parent. Collapsing this into one parent per child
    // would drop one of those edges, so a walk that keeps only the last one never
    // reaches R and would accept the cycle below.
    await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_i, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO card_relations(id, source_card_id, target_card_id, kind) VALUES ('legacy-x-p', 'card-x', 'parent-1', 'subtask')",
      );
      sql.exec(
        "INSERT INTO card_relations(id, source_card_id, target_card_id, kind) VALUES ('legacy-q-p', 'card-q', 'parent-1', 'subtask')",
      );
      sql.exec(
        "INSERT INTO card_relations(id, source_card_id, target_card_id, kind) VALUES ('legacy-r-x', 'card-r', 'card-x', 'subtask')",
      );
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
    await awaitMatching(
      a,
      (message): message is Extract<ServerMessage, { type: "cards.archived" }> => message.type === "cards.archived",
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
    const prepared = await sourceStub.fetch(`https://board.internal${CARD_TRANSFER_PREPARE_PATH}`, {
      method: "POST",
      headers: await transferHeaders(source),
      body: JSON.stringify({
        transferId: "xfer-subtask-1",
        cardId: "xfer-1-child",
        destinationBoardId: destination,
      }),
    });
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
    const imported = await destStub.fetch(`https://board.internal${CARD_TRANSFER_IMPORT_PATH}`, {
      method: "POST",
      headers: await transferHeaders(destination),
      body: JSON.stringify({
        transferId: "xfer-subtask-1",
        sourceBoardId: source,
        destinationColumnId: "dest-col-1",
        assigneeId: null,
        bundle: preparedBody.bundle,
      }),
    });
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
    const archived = await awaitMatching(
      a,
      (m): m is Extract<ServerMessage, { type: "cards.archived" }> => m.type === "cards.archived",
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
    const frame = await awaitMatching(
      a,
      (message): message is Extract<ServerMessage, { type: "cards.archived" }> => message.type === "cards.archived",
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
    const frame = await awaitMatching(
      a,
      (m): m is Extract<ServerMessage, { type: "cards.archived" }> => m.type === "cards.archived",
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
    await awaitMatching(
      a,
      (m): m is Extract<ServerMessage, { type: "card.numbered" }> => m.type === "card.numbered" && m.id === "card-2",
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
    await awaitMatching(
      a,
      (m): m is Extract<ServerMessage, { type: "card.numbered" }> => m.type === "card.numbered" && m.id === "card-3",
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
});
