import { env, runInDurableObject } from "cloudflare:test";
import { ClientMessageSchema } from "@foxban/shared";
import { describe, expect, it } from "vitest";
import { markRolesExplicit, runMutation } from "../src/board-mutations";
import { PARITY_BOARD, PARITY_CASES, PARITY_NOW, PARITY_YOU } from "../../../packages/shared/test/mutation-parity";

/**
 * The shared accept/refuse table the demo's copy of these rules answers too (apps/web/test/mutation-parity.spec.ts,
 * ADR 0132), run through the mutation pipeline on a fresh BoardDO's SQLite. A change here that the demo does not
 * follow fails there.
 */
let boardCount = 0;
function seed(sql: SqlStorage): void {
  for (const column of PARITY_BOARD.columns) {
    sql.exec("INSERT INTO columns(id, title, position, starting, completed) VALUES (?, ?, ?, ?, ?)", column.id, column.title, column.position, Number(column.starting), Number(column.completed));
  }
  if (PARITY_BOARD.workflowRolesExplicit) markRolesExplicit(sql);
  for (const card of PARITY_BOARD.cards) {
    const title = card.archived ? PARITY_BOARD.columns.find((column) => column.id === card.columnId)!.title : null;
    sql.exec(
      "INSERT INTO cards(id, column_id, title, position, task_number, task_type, created_at, updated_at, archived_at, archived_column_title) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)",
      card.id, card.columnId, card.title, card.position, card.taskNumber, card.taskType, card.archived ? 1 : null, title,
    );
  }
  for (const relation of PARITY_BOARD.relations) {
    sql.exec("INSERT INTO card_relations(id, source_card_id, target_card_id, kind) VALUES (?, ?, ?, ?)", relation.id, relation.sourceCardId, relation.targetCardId, relation.kind);
  }
  for (const item of PARITY_BOARD.checklistItems) {
    sql.exec("INSERT INTO checklist_items(id, card_id, text, done, position) VALUES (?, ?, ?, ?, ?)", item.id, item.cardId, item.text, Number(item.done), item.position);
  }
  for (const comment of PARITY_BOARD.comments) {
    sql.exec("INSERT INTO comments(id, card_id, author_id, parent_comment_id, deleted, body, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, 'Hello', 1, 1)", comment.id, comment.cardId, comment.authorId);
  }
  for (const label of PARITY_BOARD.labels) sql.exec("INSERT INTO labels(id, name, color) VALUES (?, ?, ?)", label.id, label.name, label.color);
  sql.exec("UPDATE meta SET value = ? WHERE key = 'next_task_number'", PARITY_BOARD.nextTaskNumber);
}

describe("mutation rules the demo shares", () => {
  for (const { name, message, accepted } of PARITY_CASES) {
    it(`${name}: ${accepted ? "accepted" : "refused"}`, async () => {
      const stub = env.BOARD_DO.get(env.BOARD_DO.idFromName(`mutation-parity-${++boardCount}`));
      await runInDurableObject(stub, (_instance, state) => {
        const sql = state.storage.sql;
        seed(sql);
        // A message the protocol schema rejects never reaches the pipeline: the socket refuses it the same way.
        const run = () => state.storage.transactionSync(() => runMutation(sql, ClientMessageSchema.parse(message), { actorId: PARITY_YOU, boardId: null, canManageColumns: true }, PARITY_NOW));
        if (accepted) expect(run).not.toThrow();
        else expect(run).toThrow();
      });
    });
  }
});
