import { ClientMessageSchema, ServerMessageSchema } from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { readCardActivityPage } from "../src/activity";
import { REBALANCE_KEY_LENGTH, runMutation } from "../src/board-mutations";
import { boardDestination, boardSource, run } from "../src/card-transfer";
import { INTERNAL_BOARD_ID_HEADER, INTERNAL_CAN_MANAGE_COLUMNS_HEADER, INTERNAL_USER_ID_HEADER } from "../src/internal-headers";
import { stub } from "./http-kit";

/**
 * Audit 42, board side: no member can make a board unloadable with a position key whose neighbour passes the wire's
 * 64 characters, and a board that already holds one loads again; opening a card reads its assignee changes from an
 * index, once, instead of its whole history twice.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const USER = "a42-user";
const Z64 = "z".repeat(64);
const inBoard = <T>(board: string, read: (sql: SqlStorage) => T) => runInDurableObject(stub(board), (_instance, state) => read(state.storage.sql));
const positions = (board: string, where: string) =>
  inBoard(board, (sql) => sql.exec<{ id: string; position: string }>(`SELECT id, position FROM cards WHERE ${where} ORDER BY position, id`).toArray());

const sockets: WebSocket[] = [];
afterEach(() => {
  while (sockets.length > 0) sockets.pop()!.close(1000, "test finished");
});

/** A board socket that keeps every frame raw, so a frame no client parses fails the assertion instead of the listener. */
async function connect(board: string): Promise<() => Promise<unknown>> {
  const response = await stub(board).fetch("https://board.test/ws", {
    headers: { Upgrade: "websocket", [INTERNAL_BOARD_ID_HEADER]: board, [INTERNAL_USER_ID_HEADER]: USER, [INTERNAL_CAN_MANAGE_COLUMNS_HEADER]: "true" },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const frames: unknown[] = [];
  const waiters: Array<() => void> = [];
  socket.addEventListener("message", (event: MessageEvent) => {
    frames.push(JSON.parse(event.data as string));
    waiters.shift()?.();
  });
  socket.accept();
  sockets.push(socket);
  return async () => {
    while (frames.length === 0) await new Promise<void>((resolve) => waiters.push(resolve));
    return frames.shift();
  };
}

/** The board's first frame, as every client parses it. */
async function snapshot(board: string) {
  const next = await connect(board);
  const parsed = ServerMessageSchema.safeParse(await next());
  expect(parsed.success).toBe(true);
  return parsed.data;
}

async function seedMembers(...boards: string[]): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO users(id, email, name, password_hash, created_at) VALUES (?, ?, ?, 'hash', 1)").bind(USER, `${USER}@audit42.test`, USER),
    ...boards.flatMap((board) => [
      env.DB.prepare("INSERT INTO boards(id, name, owner_id, access_mode, created_at) VALUES (?, ?, ?, 'restricted', 1)").bind(board, board, USER),
      env.DB.prepare("INSERT INTO board_members(board_id, user_id, role) VALUES (?, ?, 'manager')").bind(board, USER),
    ]),
  ]);
}

describe("a position key whose neighbour would pass 64 characters", () => {
  const create = (position: string) =>
    ClientMessageSchema.safeParse({ type: "card.create", mutationId: "m", id: "c", columnId: "todo", title: "Card", position }).success;

  it("is refused from a client, while ordinary and long-but-safe keys pass", () => {
    // The key after "z"×64, and the key before "A" + "0"×62 + "1", are 65 characters.
    expect(create(Z64)).toBe(false);
    expect(create(`A${"0".repeat(62)}1`)).toBe(false);
    for (const key of ["a0", "a0V", "Zz", "z".repeat(63), `${"z".repeat(63)}y`, `a0${"z".repeat(62)}`, `A${"0".repeat(62)}2`]) {
      expect(create(key)).toBe(true);
    }
  });

  it("written by subtask.create, has the subtask's column rewritten like any other card write", () =>
    runInDurableObject(stub("a42-subtask"), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO columns(id, title, position, starting, completed) VALUES ('todo', 'To do', 'a0', 1, 0), ('done', 'Done', 'a1', 0, 1)");
      sql.exec("INSERT INTO cards(id, column_id, title, position, task_number, created_at, updated_at) VALUES ('parent', 'todo', 'Parent', 'a0', 1, 0, 0), ('next', 'todo', 'Next', 'a1', 2, 0, 0)");
      sql.exec("UPDATE meta SET value = 3 WHERE key = 'next_task_number'");
      const message = ClientMessageSchema.parse({
        type: "subtask.create", mutationId: "m", id: "child", parentCardId: "parent", relationId: "link", title: "Child", position: "z".repeat(50),
      });
      const subtask = () => state.storage.transactionSync(() => runMutation(sql, message, { actorId: USER, boardId: null, canManageColumns: true }, 1000));
      const spread = [{ id: "parent", position: "a0" }, { id: "next", position: "a1" }, { id: "child", position: "a2" }];
      expect(subtask().rebalanced).toEqual({ type: "positions.rebalanced", table: "cards", positions: spread });
      const column = sql.exec<{ id: string; position: string }>("SELECT id, position FROM cards WHERE column_id = 'todo' ORDER BY position, id").toArray();
      expect(column).toEqual(spread);
      expect(column.every(({ position }) => position.length <= REBALANCE_KEY_LENGTH)).toBe(true);
      // A replay of the same creation wrote no key, so it rewrites nothing.
      expect(subtask().rebalanced).toBeNull();
    }));

  it("planted before this fix, does not make a transfer into its column store a key no client parses", async () => {
    const ids = { transferId: "a42-transfer", sourceBoardId: "a42-source", cardId: "mover", destinationBoardId: "a42-dest" };
    await seedMembers(ids.sourceBoardId, ids.destinationBoardId);
    for (const board of [ids.sourceBoardId, ids.destinationBoardId]) {
      await inBoard(board, (sql) => sql.exec("INSERT INTO columns(id, title, position) VALUES ('todo', 'To do', 'a0')"));
    }
    await inBoard(ids.sourceBoardId, (sql) =>
      sql.exec("INSERT INTO cards(id, column_id, title, position, task_number, created_at, updated_at) VALUES ('mover', 'todo', 'Mover', 'a0', 1, 1, 1)"),
    );
    // What a member's subtask.create could write before `Position` refused it.
    await inBoard(ids.destinationBoardId, (sql) => {
      sql.exec(
        "INSERT INTO cards(id, column_id, title, position, task_number, created_at, updated_at) VALUES ('first', 'todo', 'First', 'a0', 1, 1, 1), ('planted', 'todo', 'Planted', ?, 2, 1, 1)",
        Z64,
      );
      sql.exec("UPDATE meta SET value = 3 WHERE key = 'next_task_number'");
    });
    const next = await connect(ids.destinationBoardId);
    expect(ServerMessageSchema.safeParse(await next()).success).toBe(true);

    expect(await run(ids, boardSource(env, ids, USER), boardDestination(env, ids, USER), "todo", new Set())).toMatchObject({ kind: "moved" });

    const spread = [{ id: "first", position: "a0" }, { id: "planted", position: "a1" }, { id: "mover", position: "a2" }];
    expect(await positions(ids.destinationBoardId, "column_id = 'todo' AND archived_at IS NULL")).toEqual(spread);
    // The live socket gets the card, then the column's new keys, both parseable.
    const imported = ServerMessageSchema.safeParse(await next());
    expect(imported.success && imported.data.type === "card.imported" && imported.data.card.position).toBe("a2");
    expect(ServerMessageSchema.safeParse(await next()).data).toEqual({ type: "positions.rebalanced", table: "cards", positions: spread });
    const fresh = await snapshot(ids.destinationBoardId);
    expect(fresh?.type === "snapshot" && fresh.cards.map(({ id }) => id).sort()).toEqual(["first", "mover", "planted"]);
  });

  it("already stored past 64 characters, is repaired once so the board loads again", async () => {
    const board = "a42-heal";
    await seedMembers(board);
    await inBoard(board, (sql) => {
      sql.exec("INSERT INTO columns(id, title, position) VALUES ('todo', 'To do', 'a0'), ('other', 'Other', ?)", "z".repeat(50));
      sql.exec(
        `INSERT INTO cards(id, column_id, title, position, task_number, archived_at, archived_column_title, created_at, updated_at) VALUES
           ('first', 'todo', 'First', 'a0', 1, NULL, NULL, 1, 1),
           ('planted', 'todo', 'Planted', ?, 2, NULL, NULL, 1, 1),
           ('imported', 'todo', 'Imported', ?, 3, NULL, NULL, 1, 1),
           ('archived', 'todo', 'Archived', ?, 4, 1, 'To do', 1, 1),
           ('short', 'other', 'Short', 'a5', 5, NULL, NULL, 1, 1)`,
        Z64,
        `${Z64}V`,
        `${Z64}V`,
      );
      // A board from before the repair.
      sql.exec("UPDATE meta SET value = 40 WHERE key = 'schema_version'");
    });
    await expect(runInDurableObject(stub(board), (_instance, state) => state.abort("restart"))).rejects.toThrow();

    expect(await positions(board, "column_id = 'todo' AND archived_at IS NULL")).toEqual([
      { id: "first", position: "a0" }, { id: "planted", position: "a1" }, { id: "imported", position: "a2" },
    ]);
    expect(await positions(board, "id IN ('archived', 'short')")).toEqual([{ id: "archived", position: "a0" }, { id: "short", position: "a5" }]);
    expect(await inBoard(board, (sql) => sql.exec("SELECT id, position FROM columns ORDER BY position, id").toArray())).toEqual([
      { id: "todo", position: "a0" }, { id: "other", position: "a1" },
    ]);
    const healed = await snapshot(board);
    expect(healed?.type === "snapshot" && healed.archivedCards.map(({ id }) => id)).toEqual(["archived"]);
  });
});

describe("opening a card", () => {
  it("reads its assignee changes once, from their own index, not every row of its history", () =>
    runInDurableObject(stub("a42-activity"), (_instance, state) => {
      const sql = state.storage.sql;
      const insert = (detail: object) =>
        sql.exec("INSERT INTO activities(id, card_id, actor_id, detail_json, created_at) VALUES (?, 'card', 'u', ?, 1)", crypto.randomUUID(), JSON.stringify(detail));
      insert({ type: "card.created" });
      insert({ type: "assignee.changed", beforeId: null, afterId: "user-b" });
      for (let i = 0; i < 300; i++) insert({ type: "description.updated" });
      insert({ type: "assignee.changed", beforeId: "user-b", afterId: "user-a" });
      insert({ type: "assignee.changed", beforeId: "user-a", afterId: "user-c" });

      const exec = sql.exec.bind(sql);
      const reads: Array<{ query: string; bindings: unknown[]; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }> = [];
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const cursor = exec(query, ...bindings);
        if (query.includes("'assignee.changed'")) reads.push({ query, bindings, cursor });
        return cursor;
      }) as typeof sql.exec;
      const page = (() => {
        try {
          return readCardActivityPage(sql, "card", null);
        } finally {
          sql.exec = exec;
        }
      })();
      expect(page.assigneeIds).toEqual(["user-b", "user-a", "user-c"]);
      expect(reads).toHaveLength(1);
      const plan = exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${reads[0]!.query}`, ...reads[0]!.bindings).toArray().map((row) => row.detail).join("\n");
      expect(plan).toContain("activities_assignee_changed");
      // Three changes, not the card's 304 rows.
      expect(reads[0]!.cursor.rowsRead).toBeLessThan(10);
    }));
});
