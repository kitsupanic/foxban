import type { ClientMessage } from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { attachmentTransferObjectKey } from "../src/attachment-lifecycle";
import { runMutation } from "../src/board-mutations";
import { boardClient } from "../src/board-client";
import { boardDestination } from "../src/card-transfer";
import type { MutationContext } from "../src/mutation-gate";

/**
 * Audit 24, board side: an aborted transfer's staged copies stop being served and are collected at once, and the
 * board's description bound reads a running total the `cards` triggers keep instead of summing every description.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const stub = (board: string) => env.BOARD_DO.get(env.BOARD_DO.idFromName(board));

/** The D1 rows a member's stage is admitted on: the user, the board, a manager grant and the board's workspace. */
async function seedMember(board: string, userId: string): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,'hash',?)`)
      .bind(userId, `${userId}@audit24.test`, userId, now),
    env.DB.prepare(
      `INSERT OR IGNORE INTO boards(id,name,owner_id,icon,color,access_mode,created_at)
       VALUES(?,?,?,'square-kanban','amber','restricted',?)`,
    ).bind(board, board, userId, now),
    env.DB.prepare(`INSERT OR IGNORE INTO board_members(board_id,user_id,role) VALUES(?,?,'manager')`).bind(board, userId),
    env.DB.prepare(
      `INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,role,created_at,updated_at)
       SELECT workspace_id,?,'member',?,? FROM boards WHERE id=?`,
    ).bind(userId, now, now, board),
  ]);
}

describe("an aborted transfer's staged copies", () => {
  it("are no longer served once the destination records the abort, and are deleted from R2; another transfer's copy keeps its lease", async () => {
    const board = "a24-abort-destination", userId = "a24-user";
    await seedMember(board, userId);
    // `a24-t` is a prefix of `a24-t2`: only the key's own transfer segment may match.
    const aborted = { transferId: "a24-t", sourceBoardId: "a24-source", cardId: "a24-card", destinationBoardId: board };
    const other = { ...aborted, transferId: "a24-t2" };
    const copies = [aborted, other].map((ids) => {
      const id = crypto.randomUUID();
      return { ids, id, key: attachmentTransferObjectKey(board, ids.transferId, id) };
    });
    for (const { ids, id, key } of copies) {
      const staged = await boardDestination(env, ids, userId).stageAttachment({ id, contentType: "text/plain", size: 3, objectKey: key });
      expect(staged.status).toBe(204);
      await env.ATTACHMENTS.put(key, Uint8Array.of(1, 2, 3));
    }
    const [abortedCopy, otherCopy] = copies as [(typeof copies)[number], (typeof copies)[number]];
    const client = boardClient(env, board);
    expect(await client.attachmentKey(abortedCopy.id)).toBe(abortedCopy.key);

    const fenced = await boardDestination(env, aborted).abort();
    expect(fenced).toMatchObject({ status: 200, body: { committed: false, aborted: true, receipt: { taskNumber: -1 } } });

    expect(await client.attachmentKey(abortedCopy.id)).toBe("deleted");
    await expect.poll(async () => (await env.ATTACHMENTS.head(abortedCopy.key)) === null).toBe(true);
    expect(await client.attachmentKey(otherCopy.id)).toBe(otherCopy.key);
    expect(await env.ATTACHMENTS.head(otherCopy.key)).not.toBeNull();
  });
});

const context: MutationContext = { actorId: "a24-user", boardId: "a24-board", canManageColumns: true };

/** The running total beside what summing every active description gives. */
const totals = (sql: SqlStorage) => ({
  kept: sql.exec<{ bytes: number }>("SELECT bytes FROM board_description_total WHERE id = 1").one().bytes,
  summed: sql
    .exec<{ bytes: number }>("SELECT COALESCE(SUM(octet_length(json_quote(description))), 0) AS bytes FROM cards WHERE archived_at IS NULL")
    .one().bytes,
});

describe("the board's description total", () => {
  it("stays equal to the sum of the active descriptions through create, edit, archive, restore, purge and a card leaving", async () => {
    const steps = await runInDurableObject(stub("a24-total"), (_instance, state) => {
      const sql = state.storage.sql;
      const seen: ReturnType<typeof totals>[] = [];
      const run = (message: ClientMessage) => {
        runMutation(sql, message, context, Date.now());
        seen.push(totals(sql));
      };
      run({ type: "column.create", mutationId: "m1", id: "c1", title: "One", position: "a0" });
      run({ type: "column.create", mutationId: "m2", id: "c2", title: "Two", position: "a1" });
      run({ type: "card.create", mutationId: "m3", id: "k1", columnId: "c1", title: "K1", position: "a0" });
      run({ type: "card.create", mutationId: "m4", id: "k2", columnId: "c1", title: "K2", position: "a1" });
      run({ type: "card.create", mutationId: "m5", id: "k3", columnId: "c2", title: "K3", position: "a0" });
      run({ type: "card.update", mutationId: "m6", id: "k1", description: 'say "hi"\n\tand é中🦊 back\\slash' });
      run({ type: "card.update", mutationId: "m7", id: "k2", description: "x".repeat(500) });
      run({ type: "card.update", mutationId: "m8", id: "k1", description: "short" });
      run({ type: "card.update", mutationId: "m9", id: "k1", title: "Title only" });
      run({ type: "card.delete", mutationId: "m10", id: "k2" });
      run({ type: "card.restore", mutationId: "m11", id: "k2", columnId: "c2", position: "a1" });
      run({ type: "card.update", mutationId: "m12", id: "k3", description: "in the column that goes" });
      run({ type: "column.delete", mutationId: "m13", id: "c2" });
      run({ type: "card.purge", mutationId: "m14", id: "k3" });
      // A transfer's finalize deletes an active card outright.
      sql.exec("DELETE FROM cards WHERE id = 'k1'");
      seen.push(totals(sql));
      return seen;
    });
    expect(steps.map(({ kept }) => kept)).toEqual(steps.map(({ summed }) => summed));
    expect(new Set(steps.map(({ summed }) => summed)).size).toBeGreaterThan(5);
    expect(steps.at(-1)).toEqual({ kept: 0, summed: 0 });
  });

  it("is counted once from the rows of a board that predates it, and kept from there", async () => {
    const board = "a24-total-backfill";
    await runInDurableObject(stub(board), (_instance, state) => {
      const sql = state.storage.sql;
      // The board as schema v33 left it: no total, no triggers.
      for (const trigger of ["insert", "delete", "update"]) sql.exec(`DROP TRIGGER cards_description_total_${trigger}`);
      sql.exec("DROP TABLE board_description_total");
      const insert = "INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at, archived_at) VALUES (?, 'c', 'Card', ?, 'a0', ?, 1, 1, ?)";
      sql.exec(insert, "active", 'quotes "and" \\ slashes', 1, null);
      sql.exec(insert, "empty", "", 2, null);
      sql.exec(insert, "archived", "y".repeat(100), 3, 5);
      sql.exec("UPDATE meta SET value = 33 WHERE key = 'schema_version'");
    });
    await expect(runInDurableObject(stub(board), (_instance, state) => state.abort("restart"))).rejects.toThrow();

    const after = await runInDurableObject(stub(board), (_instance, state) => {
      const sql = state.storage.sql;
      const backfilled = totals(sql);
      runMutation(sql, { type: "card.update", mutationId: "m1", id: "active", description: "now longer than it was" }, context, Date.now());
      return { backfilled, edited: totals(sql) };
    });
    expect(after.backfilled.kept).toBe(after.backfilled.summed);
    expect(after.backfilled.summed).toBeGreaterThan(2);
    expect(after.edited.kept).toBe(after.edited.summed);
    expect(after.edited.summed).not.toBe(after.backfilled.summed);
  });
});
