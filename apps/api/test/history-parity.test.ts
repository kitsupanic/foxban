import { env, runInDurableObject } from "cloudflare:test";
import { ClientMessageSchema } from "@foxban/shared";
import { describe, expect, it } from "vitest";
import { markRolesExplicit, runMutation } from "../src/board-mutations";
import { HISTORY_BOARD, HISTORY_CASES, HISTORY_NOW, HISTORY_YOU } from "../../../packages/shared/test/history-parity";

/**
 * The shared card-history table the demo's port of `activityDrafts` records too (apps/web/test/history-parity.spec.ts,
 * ADR 0132), run through the mutation pipeline on a fresh BoardDO's SQLite. A change here that the demo does not follow
 * fails there.
 */
let boardCount = 0;
function seed(sql: SqlStorage): void {
  for (const column of HISTORY_BOARD.columns) {
    sql.exec("INSERT INTO columns(id, title, position, starting, completed) VALUES (?, ?, ?, ?, ?)", column.id, column.title, column.position, Number(column.starting), Number(column.completed));
  }
  markRolesExplicit(sql);
  for (const card of HISTORY_BOARD.cards) {
    const archivedColumnTitle = card.archived ? HISTORY_BOARD.columns.find((column) => column.id === card.columnId)!.title : null;
    sql.exec(
      `INSERT INTO cards(id, column_id, title, description, position, task_number, task_type, priority, assignee_id, due_date, created_at, updated_at, archived_at, archived_column_title)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`,
      card.id, card.columnId, card.title, card.description, card.position, card.taskNumber, card.taskType, card.priority, card.assigneeId, card.dueDate, card.archived ? 1 : null, archivedColumnTitle,
    );
  }
  for (const relation of HISTORY_BOARD.relations) {
    sql.exec("INSERT INTO card_relations(id, source_card_id, target_card_id, kind) VALUES (?, ?, ?, ?)", relation.id, relation.sourceCardId, relation.targetCardId, relation.kind);
  }
  for (const item of HISTORY_BOARD.checklistItems) {
    sql.exec("INSERT INTO checklist_items(id, card_id, text, done, position) VALUES (?, ?, ?, ?, ?)", item.id, item.cardId, item.text, Number(item.done), item.position);
  }
  for (const comment of HISTORY_BOARD.comments) {
    sql.exec("INSERT INTO comments(id, card_id, author_id, parent_comment_id, deleted, body, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, 1, 1)", comment.id, comment.cardId, comment.authorId, comment.body);
  }
  for (const label of HISTORY_BOARD.labels) sql.exec("INSERT INTO labels(id, name, color) VALUES (?, ?, ?)", label.id, label.name, label.color);
  for (const join of HISTORY_BOARD.cardLabels) sql.exec("INSERT INTO card_labels(id, card_id, label_id) VALUES (?, ?, ?)", join.id, join.cardId, join.labelId);
  sql.exec("UPDATE meta SET value = ? WHERE key = 'next_task_number'", HISTORY_BOARD.nextTaskNumber);
}

describe("card history the demo records alike", () => {
  for (const { name, message, records } of HISTORY_CASES) {
    it(name, async () => {
      const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(`history-parity-${++boardCount}`));
      await runInDurableObject(stub, (_instance, state) => {
        const sql = state.storage.sql;
        seed(sql);
        const { activities } = state.storage.transactionSync(() =>
          runMutation(sql, ClientMessageSchema.parse(message), { actorId: HISTORY_YOU, boardId: null, canManageColumns: true }, HISTORY_NOW),
        );
        expect(activities.map((activity) => [activity.cardId, activity.detail])).toEqual(records);
      });
    });
  }
});
