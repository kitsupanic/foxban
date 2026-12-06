import type { ClientMessage } from "@foxban/shared";
import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { attachmentTransferObjectKey } from "../src/attachment-lifecycle";
import { CARD_TRANSFER_FINALIZE_PATH, CARD_TRANSFER_IMPORT_PATH } from "../src/board-api";
import { runMutation } from "../src/board-mutations";
import { boardClient } from "../src/board-client";
import { boardDestination } from "../src/card-transfer";
import { INTERNAL_BOARD_ID_HEADER, INTERNAL_USER_ID_HEADER } from "../src/internal-headers";
import { BOARD_ROW_LIMITS, MutationRefusal, ROW_LIMIT_REFUSALS, type BoundedRows, type MutationContext } from "../src/mutation-gate";
import { stub } from "./http-kit";

/**
 * An aborted transfer's staged copies stop being served and are collected at once, and the
 * board's description bound reads a running total the `cards` triggers keep instead of summing every description.
 * Two more counts are kept the same way: the snapshot's comment counts and the row bounds' table counts.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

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

/** The snapshot's comment counts beside a fresh count of each card's active comments. */
function commentCounts(instance: unknown, sql: SqlStorage) {
  const snapshot = (instance as { snapshot(): { commentCounts: Record<string, number> } }).snapshot();
  return {
    kept: snapshot.commentCounts,
    counted: Object.fromEntries(
      sql
        .exec<{ cardId: string; count: number }>("SELECT card_id AS cardId, COUNT(*) AS count FROM comments WHERE deleted = 0 GROUP BY card_id")
        .toArray()
        .map(({ cardId, count }) => [cardId, count]),
    ),
  };
}

const commentCreate = (id: string, cardId: string, parentCommentId: string | null = null): ClientMessage => ({
  type: "comment.create", mutationId: `m-${id}`, id, cardId, authorId: context.actorId, parentCommentId, body: "hi", createdAt: Date.now() + (parentCommentId === null ? 0 : 1), // a reply is stamped after its parent (ADR 0133)
});

const internalPost = (path: string, board: string, body: unknown) =>
  new Request(`https://board.internal${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [INTERNAL_BOARD_ID_HEADER]: board, [INTERNAL_USER_ID_HEADER]: context.actorId },
    body: JSON.stringify(body),
  });

describe("the snapshot's comment counts", () => {
  it("stay equal to a count of each card's active comments through create, soft and hard delete, purge and a card arriving and leaving", async () => {
    const board = "a29-comment-counts";
    await seedMember(board, context.actorId);
    const transferId = crypto.randomUUID();
    const result = await runInDurableObject(stub(board), async (instance, state) => {
      const sql = state.storage.sql;
      const seen: ReturnType<typeof commentCounts>[] = [];
      const run = (message: ClientMessage) => {
        runMutation(sql, message, context, Date.now());
        seen.push(commentCounts(instance, sql));
      };
      run({ type: "column.create", mutationId: "m1", id: "c1", title: "One", position: "a0" });
      for (const [id, position] of [["k1", "a0"], ["k2", "a1"], ["k3", "a2"]] as const) {
        run({ type: "card.create", mutationId: `m-${id}`, id, columnId: "c1", title: id, position });
      }
      run(commentCreate("r1", "k1"));
      run(commentCreate("r1a", "k1", "r1"));
      run(commentCreate("r2", "k1"));
      run(commentCreate("r3", "k2"));
      run(commentCreate("r4", "k3"));
      run(commentCreate("r5", "k3"));
      const created = seen.at(-1)!.kept;
      // A root with a reply is only marked deleted, the last reply takes its deleted root along (which was not counted),
      // and a root without replies is removed.
      run({ type: "comment.delete", mutationId: "d1", id: "r1", cardId: "k1" });
      run({ type: "comment.delete", mutationId: "d2", id: "r1a", cardId: "k1" });
      const replyGone = seen.at(-1)!.kept;
      run({ type: "comment.delete", mutationId: "d3", id: "r2", cardId: "k1" });
      // An archived card's comments still count; its purge takes them.
      run({ type: "card.delete", mutationId: "d4", id: "k2" });
      const archived = seen.at(-1)!.kept;
      run({ type: "card.purge", mutationId: "d5", id: "k2" });

      // A card arrives with a deleted root (kept for its reply), the reply and another root.
      const at = 1_700_000_000_000;
      const arriving = { cardId: "k4", authorId: context.actorId, createdAt: at, updatedAt: at };
      const imported = await instance.fetch(internalPost(CARD_TRANSFER_IMPORT_PATH, board, {
        transferId: crypto.randomUUID(), sourceBoardId: "a29-elsewhere", destinationColumnId: "c1", assigneeId: null,
        bundle: {
          card: {
            id: "k4", columnId: "src-col", title: "Moved", description: "", position: "a0", taskNumber: 1,
            assigneeId: null, priority: "medium", taskType: "task", dueDate: null, subtaskDone: false, createdAt: at, updatedAt: at,
          },
          checklistItems: [], attachments: [], activities: [], labels: [],
          comments: [
            { ...arriving, id: "in1", parentCommentId: null, deleted: true, body: "" },
            { ...arriving, id: "in1a", parentCommentId: "in1", deleted: false, body: "reply" },
            { ...arriving, id: "in2", parentCommentId: null, deleted: false, body: "root" },
          ],
          pullRequestAssociation: null, developmentPullRequests: [], developmentBranches: [], developmentUnlinks: [],
        },
      }));
      seen.push(commentCounts(instance, sql));

      // A card leaves: the transfer's finalize deletes it with its comments.
      sql.exec(
        "INSERT INTO card_transfer_locks(card_id, transfer_id, destination_board_id, phase, expires_at) VALUES ('k3', ?, 'a29-dest', 'prepared', ?)",
        transferId,
        Date.now() + 60_000,
      );
      const finalized = await instance.fetch(internalPost(CARD_TRANSFER_FINALIZE_PATH, board, { transferId, cardId: "k3" }));
      seen.push(commentCounts(instance, sql));
      return { seen, created, replyGone, archived, imported: imported.status, finalized: finalized.status };
    });
    expect({ imported: result.imported, finalized: result.finalized }).toEqual({ imported: 200, finalized: 200 });
    expect(result.seen.map(({ kept }) => kept)).toEqual(result.seen.map(({ counted }) => counted));
    expect(result.created).toEqual({ k1: 3, k2: 1, k3: 2 });
    expect(result.replyGone).toEqual({ k1: 1, k2: 1, k3: 2 });
    expect(result.archived).toEqual({ k2: 1, k3: 2 });
    expect(result.seen.at(-1)!.kept).toEqual({ k4: 2 });
  });
});

const ROW_TABLES = Object.keys(BOARD_ROW_LIMITS) as BoundedRows[];

/** Each bounded table's kept row count beside a count of its rows. */
const rowCounts = (sql: SqlStorage) => ({
  kept: Object.fromEntries(
    sql.exec<{ name: string; rows: number }>("SELECT table_name AS name, rows FROM board_row_counts").toArray().map(({ name, rows }) => [name, rows]),
  ),
  counted: Object.fromEntries(ROW_TABLES.map((table) => [table, sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n])),
});

describe("the board's row counts", () => {
  it("stay equal to each bounded table's rows through creates, deletes and a purge's cascade, and hold the bound", async () => {
    const result = await runInDurableObject(stub("a29-row-counts"), (_instance, state) => {
      const sql = state.storage.sql;
      const seen: ReturnType<typeof rowCounts>[] = [];
      const run = (message: ClientMessage) => {
        runMutation(sql, message, context, Date.now());
        seen.push(rowCounts(sql));
      };
      for (const [id, position] of [["c1", "a0"], ["c2", "a1"], ["c3", "a2"]] as const) {
        run({ type: "column.create", mutationId: `m-${id}`, id, title: id, position });
      }
      run({ type: "card.create", mutationId: "m-k1", id: "k1", columnId: "c1", title: "K1", position: "a0" });
      run({ type: "card.create", mutationId: "m-k2", id: "k2", columnId: "c1", title: "K2", position: "a1" });
      run({ type: "card.create", mutationId: "m-k3", id: "k3", columnId: "c2", title: "K3", position: "a0" });
      run({ type: "subtask.create", mutationId: "m-s1", id: "s1", relationId: "rs1", parentCardId: "k1", title: "Child", position: "a2" });
      run({ type: "checklist.create", mutationId: "m-i1", id: "i1", cardId: "k1", text: "One", position: "a0" });
      run({ type: "checklist.create", mutationId: "m-i2", id: "i2", cardId: "k1", text: "Two", position: "a1" });
      run({ type: "checklist.create", mutationId: "m-i3", id: "i3", cardId: "k2", text: "Three", position: "a0" });
      run({ type: "label.create", mutationId: "m-l1", id: "l1", name: "One", color: "red" });
      run({ type: "label.create", mutationId: "m-l2", id: "l2", name: "Two", color: "red" });
      run({ type: "label.assign", mutationId: "m-j1", id: "j1", cardId: "k1", labelId: "l1" });
      run({ type: "label.assign", mutationId: "m-j2", id: "j2", cardId: "k1", labelId: "l2" });
      run({ type: "label.assign", mutationId: "m-j3", id: "j3", cardId: "k2", labelId: "l1" });
      run({ type: "relation.create", mutationId: "m-rel1", id: "rel1", sourceCardId: "k1", targetCardId: "k3", kind: "relates" });
      run({ type: "relation.create", mutationId: "m-rel2", id: "rel2", sourceCardId: "k2", targetCardId: "k3", kind: "relates" });
      // Attachments land through a staged upload; their rows are what the bound counts.
      sql.exec("INSERT INTO attachments(id, card_id, file_name, content_type, size) VALUES ('a1', 'k1', 'f', 'text/plain', 1), ('a2', 'k2', 'f', 'text/plain', 1)");
      seen.push(rowCounts(sql));
      const full = seen.at(-1)!.kept;
      run({ type: "attachment.delete", mutationId: "d-a2", id: "a2" });
      run({ type: "checklist.delete", mutationId: "d-i3", id: "i3" });
      run({ type: "label.unassign", mutationId: "d-j3", id: "j3" });
      run({ type: "relation.delete", mutationId: "d-rel2", id: "rel2" });
      // A label's delete takes its joins.
      run({ type: "label.delete", mutationId: "d-l2", id: "l2" });
      // A purge takes the card's checklist, label joins, links from either end and attachments.
      run({ type: "card.delete", mutationId: "d-k1", id: "k1" });
      run({ type: "card.purge", mutationId: "p-k1", id: "k1" });
      run({ type: "column.delete", mutationId: "d-c3", id: "c3" });

      // Filled to the bound, a create is refused; one delete lets it through again.
      sql.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO labels(id, name, color) SELECT 'fill-' || i, 'f' || i, 'red' FROM n",
        BOARD_ROW_LIMITS.labels - 1,
      );
      seen.push(rowCounts(sql));
      const create = (id: string): ClientMessage => ({ type: "label.create", mutationId: `m-${id}`, id, name: id, color: "red" });
      let refused: string | null = null;
      try {
        runMutation(sql, create("over"), context, Date.now());
      } catch (err) {
        if (!(err instanceof MutationRefusal)) throw err;
        refused = err.message;
      }
      run({ type: "label.delete", mutationId: "d-fill", id: "fill-1" });
      run(create("again"));
      return { seen, full, refused };
    });
    expect(result.seen.map(({ kept }) => kept)).toEqual(result.seen.map(({ counted }) => counted));
    expect(result.full).toEqual({ cards: 4, checklist_items: 3, labels: 2, card_labels: 3, card_relations: 3, attachments: 2, columns: 3 });
    expect(result.seen.at(-2)!.kept.labels).toBe(BOARD_ROW_LIMITS.labels - 1);
    expect(result.refused).toBe(ROW_LIMIT_REFUSALS.labels);
    expect(result.seen.at(-1)!.kept).toEqual({
      cards: 3, checklist_items: 0, labels: BOARD_ROW_LIMITS.labels, card_labels: 0, card_relations: 0, attachments: 0, columns: 2,
    });
  });
});

describe("the comment and row counts of a board that predates them", () => {
  it("are counted once from the rows as they stand, an empty table included, and kept from there", async () => {
    const board = "a29-counts-backfill";
    await runInDurableObject(stub(board), (_instance, state) => {
      const sql = state.storage.sql;
      // The board as schema v35 left it: neither count, nor the triggers that keep them.
      for (const trigger of ["insert", "delete", "update"]) sql.exec(`DROP TRIGGER comments_count_${trigger}`);
      sql.exec("DROP TABLE card_comment_counts");
      for (const table of ROW_TABLES) for (const trigger of ["insert", "delete"]) sql.exec(`DROP TRIGGER ${table}_row_count_${trigger}`);
      sql.exec("DROP TABLE board_row_counts");
      sql.exec("INSERT INTO columns(id, title, position) VALUES ('c1', 'One', 'a0')");
      const card = "INSERT INTO cards(id, column_id, title, description, position, task_number, created_at, updated_at, archived_at) VALUES (?, 'c1', 'Card', '', 'a0', ?, 1, 1, ?)";
      sql.exec(card, "k1", 1, null);
      sql.exec(card, "k2", 2, 5);
      const comment = "INSERT INTO comments(id, card_id, author_id, parent_comment_id, deleted, body, created_at, updated_at) VALUES (?, ?, 'u', ?, ?, ?, 1, 1)";
      sql.exec(comment, "r1", "k1", null, 1, "");
      sql.exec(comment, "r1a", "k1", "r1", 0, "reply");
      sql.exec(comment, "r2", "k1", null, 0, "root");
      sql.exec(comment, "r3", "k2", null, 0, "archived");
      sql.exec("INSERT INTO checklist_items(id, card_id, text, done, position) VALUES ('i1', 'k1', 'One', 0, 'a0')");
      sql.exec("UPDATE meta SET value = 35 WHERE key = 'schema_version'");
    });
    await expect(runInDurableObject(stub(board), (_instance, state) => state.abort("restart"))).rejects.toThrow();

    const after = await runInDurableObject(stub(board), (instance, state) => {
      const sql = state.storage.sql;
      const backfilled = { comments: commentCounts(instance, sql), rows: rowCounts(sql) };
      runMutation(sql, commentCreate("r4", "k1"), context, Date.now());
      runMutation(sql, { type: "checklist.create", mutationId: "m-i2", id: "i2", cardId: "k1", text: "Two", position: "a1" }, context, Date.now());
      return { backfilled, kept: { comments: commentCounts(instance, sql), rows: rowCounts(sql) } };
    });
    expect(after.backfilled.comments).toEqual({ kept: { k1: 2, k2: 1 }, counted: { k1: 2, k2: 1 } });
    expect(after.backfilled.rows.kept).toEqual(after.backfilled.rows.counted);
    expect(after.backfilled.rows.kept).toMatchObject({ cards: 2, checklist_items: 1, columns: 1, labels: 0, attachments: 0 });
    expect(after.kept.comments).toEqual({ kept: { k1: 3, k2: 1 }, counted: { k1: 3, k2: 1 } });
    expect(after.kept.rows.kept).toEqual(after.kept.rows.counted);
    expect(after.kept.rows.kept.checklist_items).toBe(2);
  });
});
