import { familyCompletionRows } from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type Client,
  closeOpenClients,
  connect,
  snapshotOf,
  awaitBroadcast,
  awaitError,
  mcpCommand,
} from "./board-do-kit";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(closeOpenClients);

describe("independent workflow", () => {
  /** The roles already sit at the ends; choosing them makes them explicit, like an admin saving the settings. */
  const configuration = {
    type: "workflow.configure",
    mutationId: "configure",
    startingColumnId: "start",
    completedColumnId: "done",
    expectedStartingColumnId: "start",
    expectedCompletedColumnId: "done",
  } as const;
  async function fixture(board: string) {
    const client = await connect(board);
    await snapshotOf(client);
    for (const [id, title, position] of [
      ["start", "Todo", "a0"],
      ["work", "Work", "a1"],
      ["done", "Done", "a2"],
    ]) {
      client.send({ type: "column.create", mutationId: id, id, title, position });
      await awaitBroadcast(client, id!);
    }
    client.send(configuration);
    await awaitBroadcast(client, "configure");
    client.send({
      type: "card.create",
      mutationId: "parent",
      id: "parent",
      columnId: "work",
      title: "Parent",
      position: "a0",
    });
    await awaitBroadcast(client, "parent");
    client.send({
      type: "subtask.create",
      mutationId: "child",
      id: "child",
      parentCardId: "parent",
      relationId: "link",
      title: "Child",
      position: "a1",
    });
    await awaitBroadcast(client, "child");
    client.send({ type: "card.move", mutationId: "child-to-work", id: "child", columnId: "work", position: "a2" });
    await awaitBroadcast(client, "child-to-work");
    return client;
  }
  it("refuses stale or indistinct workflow roles and persists a fresh pair", async () => {
    const board = "independent-configure";
    const a = await fixture(board);
    a.send({ ...configuration, mutationId: "stale", expectedCompletedColumnId: "work" });
    expect((await awaitError(a, "stale")).message).toContain("Workflow changed");
    a.send({
      ...configuration,
      mutationId: "same",
      startingColumnId: "work",
      completedColumnId: "work",
      expectedStartingColumnId: "start",
      expectedCompletedColumnId: "done",
    });
    expect((await awaitError(a, "same")).message).toContain("distinct");
    a.send({
      ...configuration,
      mutationId: "missing",
      startingColumnId: "work",
      completedColumnId: "ghost",
      expectedStartingColumnId: "start",
      expectedCompletedColumnId: "done",
    });
    expect((await awaitError(a, "missing")).message).toContain("distinct existing");
    a.send({
      ...configuration,
      mutationId: "swap",
      startingColumnId: "work",
      completedColumnId: "done",
      expectedStartingColumnId: "start",
      expectedCompletedColumnId: "done",
    });
    await awaitBroadcast(a, "swap");
    const columns = (await snapshotOf(await connect(board))).columns;
    expect(columns.map((c) => [c.id, c.starting, c.completed])).toEqual([
      ["start", false, false],
      ["work", true, false],
      ["done", false, true],
    ]);
    // Changing roles moves no card.
    expect((await snapshotOf(await connect(board))).cards.map((c) => [c.id, c.columnId])).toEqual([
      ["parent", "work"],
      ["child", "work"],
    ]);
  });
  it("persists one-card moves and lifecycle semantics", async () => {
    const board = "independent-lifecycle";
    const a = await fixture(board);
    a.send({ type: "card.move", mutationId: "complete", id: "child", columnId: "done", position: "a0" });
    await awaitBroadcast(a, "complete");
    a.send({ type: "card.move", mutationId: "parent-move", id: "parent", columnId: "start", position: "a0" });
    await awaitBroadcast(a, "parent-move");
    let snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.find((c) => c.id === "child")).toMatchObject({ columnId: "done", subtaskDone: true });
    expect(snapshot.cards.find((c) => c.id === "parent")).toMatchObject({ columnId: "start" });
    a.send({ type: "column.delete", mutationId: "delete-done", id: "done" });
    expect((await awaitError(a, "delete-done")).message).toContain("replacement");
    a.send({ type: "card.delete", mutationId: "archive-parent", id: "parent" });
    await awaitBroadcast(a, "archive-parent");
    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.map((c) => c.id)).toEqual(["child"]);
    a.send({ type: "card.restore", mutationId: "restore-parent", id: "parent", columnId: "work", position: "a0" });
    await awaitBroadcast(a, "restore-parent");
    a.send({ type: "card.delete", mutationId: "archive-child", id: "child" });
    await awaitBroadcast(a, "archive-child");
    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.archivedCards.find((c) => c.id === "child")?.subtaskDone).toBe(true);
    a.send({ type: "card.restore", mutationId: "restore-child", id: "child", columnId: "start", position: "a0" });
    await awaitBroadcast(a, "restore-child");
    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.find((c) => c.id === "child")).toMatchObject({ columnId: "start", subtaskDone: false });
    a.send({ type: "relation.delete", mutationId: "unlink", id: "link" });
    await awaitBroadcast(a, "unlink");
    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.find((c) => c.id === "child")).toMatchObject({ columnId: "start", taskType: "task" });
  });
  it("uses starting/completed columns for new children, checklist conversion and MCP shortcuts", async () => {
    const board = "independent-creation-mcp";
    const a = await fixture(board);
    a.send({
      type: "subtask.create",
      mutationId: "new-child",
      id: "new-child",
      parentCardId: "parent",
      relationId: "new-link",
      title: "New",
      position: "a0",
    });
    await awaitBroadcast(a, "new-child");
    a.send({
      type: "checklist.create",
      mutationId: "item",
      id: "item",
      cardId: "parent",
      text: "Converted",
      position: "a0",
    });
    await awaitBroadcast(a, "item");
    a.send({ type: "checklist.update", mutationId: "item-done", id: "item", done: true });
    await awaitBroadcast(a, "item-done");
    a.send({
      type: "subtask.create",
      mutationId: "convert",
      id: "converted",
      parentCardId: "parent",
      relationId: "convert-link",
      title: "Converted",
      position: "a0",
      checklistItemId: "item",
    });
    await awaitBroadcast(a, "convert");
    let snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.find((c) => c.id === "new-child")).toMatchObject({ columnId: "start", subtaskDone: false });
    expect(snapshot.cards.find((c) => c.id === "converted")).toMatchObject({ columnId: "done", subtaskDone: true });
    expect(snapshot.checklistItems).toHaveLength(0);
    expect((await mcpCommand(board, { operation: "complete_subtask", task: { id: "child" }, done: true })).ok).toBe(
      true,
    );
    expect(
      (
        await mcpCommand(board, {
          operation: "move_task",
          task: { id: "parent" },
          columnId: "done",
          placement: { before: { id: "child" } },
        })
      ).ok,
    ).toBe(true);
    expect((await mcpCommand(board, { operation: "complete_subtask", task: { id: "child" }, done: false })).ok).toBe(
      true,
    );
    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.cards.find((c) => c.id === "child")).toMatchObject({ columnId: "start", subtaskDone: false });
    expect(snapshot.cards.find((c) => c.id === "parent")).toMatchObject({ columnId: "done", subtaskDone: true });
    a.send({ type: "card.move", mutationId: "reopen-converted", id: "converted", columnId: "work", position: "a0" });
    await awaitBroadcast(a, "reopen-converted");
    a.send({ type: "column.delete", mutationId: "archive-work", id: "work" });
    await awaitBroadcast(a, "archive-work");
    snapshot = await snapshotOf(await connect(board));
    expect(snapshot.archivedCards.find((c) => c.id === "converted")).toMatchObject({
      subtaskDone: false,
      archivedColumnTitle: "Work",
    });
  });
  async function finishFixture(board: string) {
    const a = await fixture(board);
    for (const id of ["second", "already-done"]) {
      a.send({
        type: "subtask.create",
        mutationId: id,
        id,
        parentCardId: "parent",
        relationId: `${id}-link`,
        title: id,
        position: id === "second" ? "a3" : "a4",
      });
      await awaitBroadcast(a, id);
    }
    a.send({ type: "card.move", mutationId: "already-finished", id: "already-done", columnId: "done", position: "a0" });
    await awaitBroadcast(a, "already-finished");
    const snapshot = await snapshotOf(await connect(board));
    const command = {
      type: "card.finish" as const,
      mutationId: "finish",
      id: "parent",
      columnId: "done",
      position: "a1",
      scope: "family" as "family" | "parent",
      expectedParentColumnId: "work",
      expectedParentPosition: "a0",
      expectedFamily: familyCompletionRows(snapshot.cards, snapshot.relations, "parent"),
      children: [
        { id: "child", position: "a2" },
        { id: "second", position: "a3" },
      ],
    };
    return { a, command, snapshot };
  }
  it("finishes the cross-column family atomically and reopening affects only parent", async () => {
    const board = "finish-family";
    const { a, command, snapshot: before } = await finishFixture(board);
    a.send(command);
    await awaitBroadcast(a, "finish");
    let after = await snapshotOf(await connect(board));
    expect(after.cards.filter((c) => c.columnId === "done")).toHaveLength(4);
    expect(after.cards.find((c) => c.id === "already-done")).toEqual(before.cards.find((c) => c.id === "already-done"));
    expect(after.activities.length).toBe(before.activities.length + 3);
    a.send({ type: "card.move", mutationId: "reopen", id: "parent", columnId: "start", position: "a0" });
    await awaitBroadcast(a, "reopen");
    after = await snapshotOf(await connect(board));
    expect(after.cards.filter((c) => c.id !== "parent").every((c) => c.columnId === "done")).toBe(true);
  });
  it("explicit parent-only completion leaves every child unchanged", async () => {
    const board = "finish-parent-only";
    const { a, command, snapshot: before } = await finishFixture(board);
    a.send({ ...command, scope: "parent", children: [] });
    await awaitBroadcast(a, "finish");
    const after = await snapshotOf(await connect(board));
    expect(after.cards.find((c) => c.id === "parent")?.columnId).toBe("done");
    expect(after.cards.filter((c) => c.id !== "parent")).toEqual(before.cards.filter((c) => c.id !== "parent"));
  });
  for (const change of ["child", "new-child", "parent", "omission", "scope"] as const) {
    it(`refuses stale or incomplete ${change} intent without partial moves or activities`, async () => {
      const board = `finish-refusal-${change}`;
      const { a, command } = await finishFixture(board);
      if (change === "child" || change === "parent") {
        a.send({ type: "card.move", mutationId: "peer", id: change, columnId: "start", position: "a5" });
        await awaitBroadcast(a, "peer");
      }
      if (change === "new-child") {
        a.send({
          type: "subtask.create",
          mutationId: "peer",
          id: "new",
          parentCardId: "parent",
          relationId: "new-link",
          title: "New",
          position: "a6",
        });
        await awaitBroadcast(a, "peer");
      }
      const before = await snapshotOf(await connect(board));
      a.send({
        ...command,
        ...(change === "omission" ? { children: command.children.slice(0, 1) } : {}),
        ...(change === "scope" ? { scope: "parent" } : {}),
      });
      expect((await awaitError(a, "finish")).message).toMatch(/changed|unfinished/);
      const after = await snapshotOf(await connect(board));
      expect(after.cards).toEqual(before.cards);
      expect(after.activities).toEqual(before.activities);
    });
  }
  it("rolls back earlier family rows when a later SQL write fails", async () => {
    const board = "finish-sql-failure";
    const { a, command, snapshot: before } = await finishFixture(board);
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "CREATE TRIGGER refuse_finish BEFORE UPDATE ON cards WHEN NEW.id = 'second' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END",
      );
    });
    a.send(command);
    expect((await awaitError(a, "finish")).message).toContain("fixture write failure");
    const after = await snapshotOf(await connect(board));
    expect(after.cards).toEqual(before.cards);
    expect(after.activities).toEqual(before.activities);
  });
  it("refuses a transferred child before any family write", async () => {
    const board = "finish-transfer-lock";
    const { a, command, snapshot: before } = await finishFixture(board);
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO card_transfer_locks(card_id,transfer_id,destination_board_id,phase,expires_at) VALUES('second','fixture-transfer','other','prepared',?)",
        Date.now() + 60_000,
      );
    });
    a.send(command);
    expect((await awaitError(a, "finish")).message).toMatch(/transfer/);
    const after = await snapshotOf(await connect(board));
    expect(after.cards).toEqual(before.cards);
    expect(after.activities).toEqual(before.activities);
  });
  it("refuses an archived child before any family write", async () => {
    const board = "finish-archived-child";
    const { a, command } = await finishFixture(board);
    a.send({ type: "card.delete", mutationId: "archive-child", id: "second" });
    await awaitBroadcast(a, "archive-child");
    const before = await snapshotOf(await connect(board));
    a.send(command);
    expect((await awaitError(a, "finish")).message).toBe("archived cards are read-only");
    const after = await snapshotOf(await connect(board));
    expect(after.cards).toEqual(before.cards);
    expect(after.activities).toEqual(before.activities);
  });
  it("denies family completion from a socket whose access generation has expired", async () => {
    const board = "finish-access-changed";
    const { a, command, snapshot: before } = await finishFixture(board);
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE board_access_state SET generation = generation + 1 WHERE id = 1");
    });
    a.send(command);
    expect((await awaitError(a, "finish")).message).toContain("access changed");
    expect((await a.closed).code).toBe(4010);
    const after = await snapshotOf(await connect(board));
    expect(after.cards).toEqual(before.cards);
    expect(after.activities).toEqual(before.activities);
  });
  it("closes incompatible hibernating sockets before accepting a mutation", async () => {
    const board = "independent-oldsocket";
    const a = await fixture(board);
    const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(board));
    await runInDurableObject(stub, (_instance, state) => {
      const socket = state.getWebSockets()[0]!;
      socket.serializeAttachment({ ...socket.deserializeAttachment(), protocolVersion: "7" });
    });
    a.send({ type: "card.delete", mutationId: "old-delete", id: "parent" });
    expect((await a.closed).code).toBe(1012);
    expect((await snapshotOf(await connect(board))).cards).toHaveLength(2);
  });
});

describe("workflow roles follow the board's ends until an admin chooses", () => {
  const roles = (snapshot: Awaited<ReturnType<typeof snapshotOf>>) =>
    [...snapshot.columns]
      .sort((x, y) => (x.position < y.position ? -1 : 1))
      .map((c) => [c.id, c.starting, c.completed]);
  const createColumn = async (client: Client, id: string, position: string) => {
    client.send({ type: "column.create", mutationId: `create-${id}`, id, title: id, position });
    await awaitBroadcast(client, `create-${id}`);
  };

  it("recomputes after every column create, move and delete, and moves no card", async () => {
    const board = "board-auto-roles";
    const a = await connect(board);
    const b = await connect(board);
    await snapshotOf(a);
    await snapshotOf(b);
    await createColumn(a, "col-1", "a1");
    a.send({ type: "card.create", mutationId: "card", id: "card-1", columnId: "col-1", title: "Card", position: "a0" });
    await awaitBroadcast(a, "card");
    let snapshot = await snapshotOf(await connect(board));
    expect(roles(snapshot)).toEqual([["col-1", false, false]]);
    expect(snapshot.workflowRolesExplicit).toBe(false);

    // The second column sorts first: it starts work and the first column finishes it.
    await createColumn(a, "col-2", "a0");
    expect(await awaitBroadcast(b, "create-col-2")).toMatchObject({ type: "column.create", id: "col-2" });
    snapshot = await snapshotOf(await connect(board));
    expect(roles(snapshot)).toEqual([
      ["col-2", true, false],
      ["col-1", false, true],
    ]);
    // Completion is derived, so the card in the completed column is done.
    expect(snapshot.cards.map((card) => [card.id, card.columnId, card.subtaskDone])).toEqual([
      ["card-1", "col-1", true],
    ]);

    // A third column on the right takes over the completed role; the card stays put and is open again.
    await createColumn(a, "col-3", "a2");
    snapshot = await snapshotOf(await connect(board));
    expect(roles(snapshot)).toEqual([
      ["col-2", true, false],
      ["col-1", false, false],
      ["col-3", false, true],
    ]);
    expect(snapshot.cards.map((card) => [card.id, card.columnId, card.subtaskDone])).toEqual([
      ["card-1", "col-1", false],
    ]);

    // Reordering moves the ends.
    a.send({ type: "column.move", mutationId: "move", id: "col-3", position: "Zz" });
    await awaitBroadcast(a, "move");
    snapshot = await snapshotOf(await connect(board));
    expect(roles(snapshot)).toEqual([
      ["col-3", true, false],
      ["col-2", false, false],
      ["col-1", false, true],
    ]);

    // Deleting a role column is allowed while the roles are automatic, and they follow the new ends.
    a.send({ type: "column.delete", mutationId: "delete-1", id: "col-1" });
    await awaitBroadcast(a, "delete-1");
    snapshot = await snapshotOf(await connect(board));
    expect(roles(snapshot)).toEqual([
      ["col-3", true, false],
      ["col-2", false, true],
    ]);
    a.send({ type: "column.delete", mutationId: "delete-3", id: "col-3" });
    await awaitBroadcast(a, "delete-3");
    snapshot = await snapshotOf(await connect(board));
    expect(roles(snapshot)).toEqual([["col-2", false, false]]);
    expect(snapshot.workflowRolesExplicit).toBe(false);
  });

  it("gives a board built To Do, Doing, Done its roles at To Do and Done", async () => {
    const board = "board-auto-roles-three";
    const a = await connect(board);
    await snapshotOf(a);
    for (const [id, position] of [
      ["todo", "a0"],
      ["doing", "a1"],
      ["done", "a2"],
    ] as const)
      await createColumn(a, id, position);
    expect(roles(await snapshotOf(await connect(board)))).toEqual([
      ["todo", true, false],
      ["doing", false, false],
      ["done", false, true],
    ]);
  });

  it("keeps explicit roles still, and the delete guard applies to them", async () => {
    const board = "board-explicit-roles";
    const a = await connect(board);
    await snapshotOf(a);
    for (const [id, position] of [
      ["todo", "a0"],
      ["doing", "a1"],
      ["done", "a2"],
    ] as const)
      await createColumn(a, id, position);
    // An admin picks Doing as the completed column.
    a.send({
      type: "workflow.configure",
      mutationId: "choose",
      startingColumnId: "todo",
      completedColumnId: "doing",
      expectedStartingColumnId: "todo",
      expectedCompletedColumnId: "done",
    });
    await awaitBroadcast(a, "choose");
    let snapshot = await snapshotOf(await connect(board));
    expect(snapshot.workflowRolesExplicit).toBe(true);
    expect(roles(snapshot)).toEqual([
      ["todo", true, false],
      ["doing", false, true],
      ["done", false, false],
    ]);

    // A column on the right, or a reorder, leaves the roles where they are.
    await createColumn(a, "later", "a3");
    a.send({ type: "column.move", mutationId: "move", id: "todo", position: "a4" });
    await awaitBroadcast(a, "move");
    snapshot = await snapshotOf(await connect(board));
    expect(roles(snapshot)).toEqual([
      ["doing", false, true],
      ["done", false, false],
      ["later", false, false],
      ["todo", true, false],
    ]);

    // The guard applies to a role column; any other column can go.
    a.send({ type: "column.delete", mutationId: "delete-role", id: "doing" });
    expect((await awaitError(a, "delete-role")).message).toContain("replacement");
    a.send({ type: "column.delete", mutationId: "delete-other", id: "later" });
    await awaitBroadcast(a, "delete-other");
    snapshot = await snapshotOf(await connect(board));
    expect(roles(snapshot)).toEqual([
      ["doing", false, true],
      ["done", false, false],
      ["todo", true, false],
    ]);
    expect(snapshot.workflowRolesExplicit).toBe(true);
  });
});
