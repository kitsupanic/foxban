import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { boardDestination, boardSource, run } from "../src/card-transfer";
import { runMutation } from "../src/board-mutations";
import { stub } from "./http-kit";

/**
 * A link to an archived card does not hold a transfer back and goes with the card; one alarm
 * prunes an hour's worth of MCP receipts; and the archive purge reads only the cards that are due.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const USER = "a33-user";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const inBoard = <T>(board: string, read: (sql: SqlStorage) => T) =>
  runInDurableObject(stub(board), (_instance, state) => read(state.storage.sql));

describe("transferring a card linked to an archived one", () => {
  type Seed = { id: string; taskType?: string; archived?: boolean };

  /** A source board with these cards and one relation, an empty destination, and the transfer of `card` between them. */
  async function scene(
    name: string,
    cards: Seed[],
    relation: { source: string; target: string; kind: string },
    card: string,
  ) {
    const ids = {
      transferId: `${name}-transfer`,
      sourceBoardId: `${name}-source`,
      cardId: card,
      destinationBoardId: `${name}-dest`,
    };
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR IGNORE INTO users(id, email, name, password_hash, created_at) VALUES (?, ?, ?, 'hash', 1)",
      ).bind(USER, `${USER}@case33.test`, USER),
      ...[ids.sourceBoardId, ids.destinationBoardId].flatMap((board) => [
        env.DB.prepare(
          "INSERT INTO boards(id, name, owner_id, workspace_id, access_mode, created_at) VALUES (?1, ?2, ?3, 'personal_' || ?3, 'restricted', 1)",
        ).bind(board, board, USER),
        env.DB.prepare("INSERT INTO board_members(board_id, user_id, role) VALUES (?, ?, 'manager')").bind(board, USER),
      ]),
    ]);
    for (const board of [ids.sourceBoardId, ids.destinationBoardId]) {
      await inBoard(board, (sql) =>
        sql.exec("INSERT INTO columns(id, title, position) VALUES ('todo', 'To do', 'a0')"),
      );
    }
    await inBoard(ids.sourceBoardId, (sql) => {
      cards.forEach(({ id, taskType = "task", archived }, i) =>
        sql.exec(
          "INSERT INTO cards(id, column_id, title, position, task_number, task_type, archived_at, created_at, updated_at) VALUES (?, 'todo', ?, ?, ?, ?, ?, 1, 1)",
          id,
          id,
          `a${i}`,
          i + 1,
          taskType,
          archived ? Date.now() : null,
        ),
      );
      sql.exec(
        "INSERT INTO card_relations(id, source_card_id, target_card_id, kind) VALUES ('link', ?, ?, ?)",
        relation.source,
        relation.target,
        relation.kind,
      );
    });
    const source = boardSource(env, ids, USER);
    return { ids, source, transfer: () => run(ids, source, boardDestination(env, ids, USER), "todo", new Set()) };
  }
  const relations = (board: string) =>
    inBoard(board, (sql) => sql.exec("SELECT id FROM card_relations").toArray().length);
  const taskType = (board: string, id: string) =>
    inBoard(
      board,
      (sql) => sql.exec<{ t: string }>("SELECT task_type AS t FROM cards WHERE id = ?", id).toArray()[0]?.t,
    );
  const restore = (board: string, id: string) =>
    runInDurableObject(stub(board), (_instance, state) =>
      state.storage.transactionSync(() =>
        runMutation(
          state.storage.sql,
          { type: "card.restore", mutationId: "m", id, columnId: "todo", position: "a9" },
          { actorId: USER, boardId: board, canManageColumns: true },
          Date.now(),
        ),
      ),
    );

  it("moves a parent whose subtask is archived, drops the link, and leaves the subtask a plain card to restore", async () => {
    const { ids, transfer } = await scene(
      "a33-parent",
      [{ id: "parent" }, { id: "child", taskType: "subtask", archived: true }],
      { source: "parent", target: "child", kind: "subtask" },
      "parent",
    );
    expect(await transfer()).toMatchObject({ kind: "moved" });
    expect(await relations(ids.sourceBoardId)).toBe(0);
    expect(await taskType(ids.destinationBoardId, "parent")).toBe("task");
    await restore(ids.sourceBoardId, "child");
    expect(await taskType(ids.sourceBoardId, "child")).toBe("task");
  });

  it("moves a subtask whose parent is archived, as a plain card", async () => {
    const { ids, transfer } = await scene(
      "a33-child",
      [
        { id: "parent", archived: true },
        { id: "child", taskType: "subtask" },
      ],
      { source: "parent", target: "child", kind: "subtask" },
      "child",
    );
    expect(await transfer()).toMatchObject({ kind: "moved" });
    expect(await relations(ids.sourceBoardId)).toBe(0);
    expect(await taskType(ids.destinationBoardId, "child")).toBe("task");
  });

  it("still finishes when the archived card is restored between two tries of the same transfer", async () => {
    const { ids, source, transfer } = await scene(
      "a33-restored",
      [{ id: "card" }, { id: "other", archived: true }],
      { source: "card", target: "other", kind: "blocks" },
      "card",
    );
    expect((await source.prepare()).status).toBe(200);
    await restore(ids.sourceBoardId, "other");
    expect(await transfer()).toMatchObject({ kind: "moved" });
    expect(await relations(ids.sourceBoardId)).toBe(0);
    expect(await taskType(ids.sourceBoardId, "other")).toBe("task");
  });

  it("is still refused while the linked card is active", async () => {
    const { ids, transfer } = await scene(
      "a33-active",
      [{ id: "card" }, { id: "other" }],
      { source: "other", target: "card", kind: "blocks" },
      "card",
    );
    expect(await transfer()).toMatchObject({
      kind: "refused",
      status: 409,
      error: "remove card links before transferring",
    });
    expect(await relations(ids.sourceBoardId)).toBe(1);
  });
});

describe("the board's alarm", () => {
  it("comes once for MCP receipts written within an hour", async () => {
    const oldest = Date.now() - 23 * HOUR;
    const alarm = await runInDurableObject(stub("a33-receipts"), async (instance, state) => {
      for (let i = 0; i <= 6; i++) {
        state.storage.sql.exec(
          `INSERT INTO mcp_operation_receipts(credential_id, operation_key, actor_id, operation, input_hash, result_json, created_at)
           VALUES ('cred', ?, 'u', 'create_task', 'h', '{}', ?)`,
          `key-${i}`,
          oldest + (i * HOUR) / 6,
        );
      }
      await state.storage.deleteAlarm();
      await instance.alarm();
      return state.storage.getAlarm();
    });
    // By then the newest of them is past its day too.
    expect(alarm).toBe(oldest + HOUR + DAY);
  });

  it("reads only the archived cards that are due", async () => {
    const rowsRead = await runInDurableObject(stub("a33-archive"), async (instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
         INSERT INTO cards(id, column_id, title, position, task_number, archived_at, created_at, updated_at)
         SELECT 'card-' || i, 'todo', 'Card', 'a0', i, CASE i WHEN 1 THEN 1 ELSE ? END, 1, 1 FROM n`,
        Date.now(),
      );
      const exec = sql.exec.bind(sql);
      const due: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const cursor = exec(query, ...bindings);
        if (query.includes("ORDER BY archived_at")) due.push(cursor);
        return cursor;
      }) as typeof sql.exec;
      try {
        await instance.alarm();
      } finally {
        sql.exec = exec;
      }
      expect(exec("SELECT COUNT(*) AS n FROM cards").one().n).toBe(199);
      expect(due).toHaveLength(1);
      return due[0]!.rowsRead;
    });
    expect(rowsRead).toBeLessThan(10);
  });
});
