import { REBALANCE_KEY_LENGTH, type ServerMessage } from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { generateKeyBetween } from "fractional-indexing";
import {
  closeOpenClients,
  connect,
  snapshotOf,
  awaitMatching,
  awaitBroadcast,
  mcpCommand,
  rootPositions,
} from "./board-do-kit";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(closeOpenClients);

describe("BoardDO fractional ordering", () => {
  it("places an MCP move before an a0 anchor strictly below it", async () => {
    const board = "board-mcp-order-before";
    const a = await connect(board);
    await snapshotOf(a);
    a.send({ type: "column.create", mutationId: "ord-col", id: "col-1", title: "Todo", position: "a0" });
    a.send({
      type: "card.create",
      mutationId: "ord-a",
      id: "card-a",
      columnId: "col-1",
      title: "Anchor",
      position: "a0",
    });
    a.send({
      type: "card.create",
      mutationId: "ord-b",
      id: "card-b",
      columnId: "col-1",
      title: "Mover",
      position: "a1",
    });
    await awaitBroadcast(a, "ord-b");

    const moved = await mcpCommand(board, {
      operation: "move_task",
      task: { id: "card-b" },
      columnId: "col-1",
      placement: { before: { id: "card-a" } },
    });
    expect(moved.ok).toBe(true);

    const rows = await rootPositions(board);
    expect(rows.find((row) => row.id === "card-b")!.position < "a0").toBe(true);
    expect(rows.map((row) => row.id)).toEqual(["card-b", "card-a"]);
  });

  // Two writers that raced leave card-a and card-b on one key: the library cannot place between them.
  async function tiedBoard(board: string) {
    const a = await connect(board);
    await snapshotOf(a);
    a.send({ type: "column.create", mutationId: "eq-col", id: "col-1", title: "Todo", position: "a0" });
    for (const [id, position] of [
      ["card-a", "a0"],
      ["card-b", "a1"],
      ["card-c", "a2"],
      ["card-m", "a3"],
    ] as const) {
      a.send({ type: "card.create", mutationId: `eq-${id}`, id, columnId: "col-1", title: id, position });
    }
    await awaitBroadcast(a, "eq-card-m");
    await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) => {
      state.storage.sql.exec("UPDATE cards SET position = 'a0' WHERE id = 'card-b'");
    });
  }

  it("places a `before` move ahead of equal neighbour keys instead of refusing it for good", async () => {
    const board = "board-mcp-order-equal-before";
    await tiedBoard(board);

    const moved = await mcpCommand(board, {
      operation: "move_task",
      task: { id: "card-m" },
      columnId: "col-1",
      placement: { before: { id: "card-b" } },
    });
    expect(moved.ok).toBe(true);

    // It stays in front of the tied pair, so it is before card-b.
    const rows = await rootPositions(board);
    expect(rows.map((row) => row.id)).toEqual(["card-m", "card-a", "card-b", "card-c"]);
    expect(rows.find((row) => row.id === "card-m")!.position < "a0").toBe(true);
  });

  it("places an `after` move past equal neighbour keys, below the next distinct key", async () => {
    const board = "board-mcp-order-equal-after";
    await tiedBoard(board);

    const moved = await mcpCommand(board, {
      operation: "move_task",
      task: { id: "card-m" },
      columnId: "col-1",
      placement: { after: { id: "card-a" } },
    });
    expect(moved.ok).toBe(true);

    const rows = await rootPositions(board);
    expect(rows.map((row) => row.id)).toEqual(["card-a", "card-b", "card-m", "card-c"]);
    const position = rows.find((row) => row.id === "card-m")!.position;
    expect(position > "a0" && position < "a2").toBe(true);
  });

  it("appends after a Zz tail with a key that still admits a midpoint", async () => {
    const board = "board-mcp-order-tail";
    const a = await connect(board);
    await snapshotOf(a);
    a.send({ type: "column.create", mutationId: "tail-col", id: "col-1", title: "Todo", position: "a0" });
    a.send({
      type: "card.create",
      mutationId: "tail-z",
      id: "card-z",
      columnId: "col-1",
      title: "Tail",
      position: "Zz",
    });
    await awaitBroadcast(a, "tail-z");

    const created = await mcpCommand(board, {
      operation: "create_task",
      columnId: "col-1",
      title: "Appended",
      taskType: "task",
      priority: "medium",
      assigneeId: null,
    });
    expect(created.ok).toBe(true);

    const rows = await rootPositions(board);
    expect(rows[0]!.id).toBe("card-z");
    const tail = rows[1]!.position;
    expect(tail > "Zz").toBe(true);
    const midpoint = generateKeyBetween("Zz", tail);
    expect(midpoint > "Zz" && midpoint < tail).toBe(true);
    expect(generateKeyBetween(tail, "a1") < "a1").toBe(true);
  });

  const rebalancedFrame = (
    message: ServerMessage,
  ): message is Extract<ServerMessage, { type: "positions.rebalanced" }> => message.type === "positions.rebalanced";

  it("keeps room in a gap that every drop lands in, by rewriting the column's keys and telling everyone", async () => {
    const board = "board-rebalance-gap";
    const a = await connect(board);
    const watcher = await connect(board, "watcher");
    await snapshotOf(a);
    await snapshotOf(watcher);
    a.send({ type: "column.create", mutationId: "gap-col", id: "col-1", title: "Todo", position: "a0" });
    a.send({ type: "card.create", mutationId: "gap-top", id: "top", columnId: "col-1", title: "top", position: "a0" });
    a.send({
      type: "card.create",
      mutationId: "gap-bottom",
      id: "bottom",
      columnId: "col-1",
      title: "bottom",
      position: "a1",
    });
    await awaitBroadcast(a, "gap-bottom");

    // Always just below the top card: unrepaired, the key passes the wire's 64 characters after 373 drops and every later one is refused.
    let top = "a0";
    let below = "a1";
    let rewrites = 0;
    for (let i = 0; i < 480; i++) {
      const id = `gap-${i}`;
      const position = generateKeyBetween(top, below);
      a.send({ type: "card.create", mutationId: id, id, columnId: "col-1", title: id, position });
      const answer = await awaitMatching(
        a,
        (m): m is ServerMessage =>
          "mutationId" in m && m.mutationId === id && m.type !== "card.numbered" && m.type !== "activity.recorded",
      );
      expect(answer.type, `drop ${i}`).toBe("card.create");
      if (position.length <= REBALANCE_KEY_LENGTH) {
        below = position;
        continue;
      }
      // The long key was stored, then replaced; the sender and the watcher both learn the new keys from one rebalance frame.
      rewrites++;
      const { table, positions } = await awaitMatching(a, rebalancedFrame);
      expect(table).toBe("cards");
      const keyOf = new Map(positions.map((entry) => [entry.id, entry.position]));
      top = keyOf.get("top")!;
      below = keyOf.get(id)!;
    }
    expect(rewrites).toBeGreaterThan(1);
    // The watcher, who sent nothing, got one frame per rewrite, each listing the column in the order the drops asked for, with strictly rising short keys.
    for (let i = 0; i < rewrites; i++) {
      const { positions } = await awaitMatching(watcher, rebalancedFrame);
      const dropped = positions.length - 2;
      expect(positions.map((entry) => entry.id)).toEqual([
        "top",
        ...Array.from({ length: dropped }, (_, n) => `gap-${dropped - 1 - n}`),
        "bottom",
      ]);
      expect(
        positions.every(
          (entry, n) =>
            entry.position.length <= REBALANCE_KEY_LENGTH && (n === 0 || positions[n - 1]!.position < entry.position),
        ),
      ).toBe(true);
    }

    const rows = await rootPositions(board);
    // Newest first below the top card, the first insert last above the bottom one: the order the drops asked for.
    expect(rows.map((row) => row.id)).toEqual([
      "top",
      ...Array.from({ length: 480 }, (_, i) => `gap-${479 - i}`),
      "bottom",
    ]);
    expect(Math.max(...rows.map((row) => row.position.length))).toBeLessThanOrEqual(REBALANCE_KEY_LENGTH);
  });

  it("rewrites a column's keys when an MCP placement finds no room, and broadcasts them as a rebalance frame", async () => {
    const board = "board-rebalance-mcp";
    const a = await connect(board);
    await snapshotOf(a);
    a.send({ type: "column.create", mutationId: "rb-col", id: "col-1", title: "Todo", position: "a0" });
    for (const [id, position] of [
      ["card-a", "a0"],
      ["card-b", "a1"],
      ["card-m", "a5"],
    ] as const) {
      a.send({ type: "card.create", mutationId: `rb-${id}`, id, columnId: "col-1", title: id, position });
    }
    await awaitBroadcast(a, "rb-card-m");
    // The longest key that still fits under the threshold, so a placement between it and card-a must go past it.
    let tight = "a1";
    while (generateKeyBetween("a0", tight).length <= REBALANCE_KEY_LENGTH) tight = generateKeyBetween("a0", tight);
    await runInDurableObject(env.BOARD_DO.get(env.BOARD_DO.idFromName(board)), (_instance, state) => {
      state.storage.sql.exec("UPDATE cards SET position = ? WHERE id = 'card-b'", tight);
    });

    const moved = await mcpCommand(board, {
      operation: "move_task",
      task: { id: "card-m" },
      columnId: "col-1",
      placement: { after: { id: "card-a" } },
    });
    expect(moved.ok).toBe(true);

    const rows = await rootPositions(board);
    expect(rows.map((row) => row.id)).toEqual(["card-a", "card-m", "card-b"]);
    expect(rows.map((row) => row.position)).toEqual(["a0", "a1", "a2"]);
    const { table, positions } = await awaitMatching(a, rebalancedFrame);
    expect(table).toBe("cards");
    expect(positions).toEqual([
      { id: "card-a", position: "a0" },
      { id: "card-m", position: "a1" },
      { id: "card-b", position: "a2" },
    ]);
  });

  it("leaves a card the MCP moves to its own column's tail where it is, when it is already last", async () => {
    const board = "board-mcp-move-in-place";
    const a = await connect(board);
    await snapshotOf(a);
    a.send({ type: "column.create", mutationId: "mi-col", id: "col-1", title: "Todo", position: "a0" });
    // A drag drop's key, which a fresh tail key would not reproduce.
    for (const [id, position] of [
      ["card-a", "a0"],
      ["card-z", "a0V"],
    ] as const) {
      a.send({ type: "card.create", mutationId: `mi-${id}`, id, columnId: "col-1", title: id, position });
    }
    await awaitBroadcast(a, "mi-card-z");
    const activities = () =>
      runInDurableObject(
        env.BOARD_DO.get(env.BOARD_DO.idFromName(board)),
        (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM activities").one().n,
      );
    const before = await activities();

    expect((await mcpCommand(board, { operation: "move_task", task: { id: "card-z" }, columnId: "col-1" })).ok).toBe(
      true,
    );

    expect((await rootPositions(board)).map((row) => row.position)).toEqual(["a0", "a0V"]);
    expect(await activities()).toBe(before);
  });

  it("rewrites the columns' own keys when a column lands on a long one", async () => {
    const board = "board-rebalance-columns";
    const a = await connect(board);
    await snapshotOf(a);
    for (const [id, position] of [
      ["col-1", "a0"],
      ["col-2", "a1"],
      ["col-3", "a2"],
    ] as const) {
      a.send({ type: "column.create", mutationId: `rc-${id}`, id, title: id, position });
    }
    let long = "a1";
    while (long.length <= REBALANCE_KEY_LENGTH) long = generateKeyBetween("a0", long);
    a.send({ type: "column.move", mutationId: "rc-move", id: "col-3", position: long });
    await awaitBroadcast(a, "rc-move");

    const { table, positions } = await awaitMatching(a, rebalancedFrame);
    expect(table).toBe("columns");
    expect(positions).toEqual([
      { id: "col-1", position: "a0" },
      { id: "col-3", position: "a1" },
      { id: "col-2", position: "a2" },
    ]);
  });
});
