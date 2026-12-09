import { markRolesExplicit } from "../src/board-mutations";
import { parityCard, parityComment, type ParityBoard } from "../../../packages/shared/test/parity-board";

/** Writes a parity table's starting board into a fresh BoardDO's SQLite, for the mutation and history parity suites. */
export function seed(sql: SqlStorage, board: ParityBoard): void {
  for (const column of board.columns) {
    sql.exec(
      "INSERT INTO columns(id, title, position, starting, completed) VALUES (?, ?, ?, ?, ?)",
      column.id,
      column.title,
      column.position,
      Number(column.starting),
      Number(column.completed),
    );
  }
  if (board.workflowRolesExplicit ?? true) markRolesExplicit(sql);
  for (const card of board.cards.map(parityCard)) {
    const archivedColumnTitle = card.archived
      ? board.columns.find((column) => column.id === card.columnId)!.title
      : null;
    sql.exec(
      `INSERT INTO cards(id, column_id, title, description, position, task_number, task_type, priority, assignee_id, due_date, created_at, updated_at, archived_at, archived_column_title)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`,
      card.id,
      card.columnId,
      card.title,
      card.description,
      card.position,
      card.taskNumber,
      card.taskType,
      card.priority,
      card.assigneeId,
      card.dueDate,
      card.archived ? 1 : null,
      archivedColumnTitle,
    );
  }
  for (const relation of board.relations) {
    sql.exec(
      "INSERT INTO card_relations(id, source_card_id, target_card_id, kind) VALUES (?, ?, ?, ?)",
      relation.id,
      relation.sourceCardId,
      relation.targetCardId,
      relation.kind,
    );
  }
  for (const item of board.checklistItems) {
    sql.exec(
      "INSERT INTO checklist_items(id, card_id, text, done, position) VALUES (?, ?, ?, ?, ?)",
      item.id,
      item.cardId,
      item.text,
      Number(item.done),
      item.position,
    );
  }
  for (const comment of board.comments.map(parityComment)) {
    sql.exec(
      "INSERT INTO comments(id, card_id, author_id, parent_comment_id, deleted, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      comment.id,
      comment.cardId,
      comment.authorId,
      comment.parentCommentId,
      Number(comment.deleted),
      comment.body,
      comment.createdAt,
      comment.createdAt,
    );
  }
  for (const label of board.labels)
    sql.exec("INSERT INTO labels(id, name, color) VALUES (?, ?, ?)", label.id, label.name, label.color);
  for (const join of board.cardLabels)
    sql.exec("INSERT INTO card_labels(id, card_id, label_id) VALUES (?, ?, ?)", join.id, join.cardId, join.labelId);
  sql.exec("UPDATE meta SET value = ? WHERE key = 'next_task_number'", board.nextTaskNumber);
}
