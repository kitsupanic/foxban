import type { z } from "zod";
import {
  ClientMessageSchema,
  type Activity,
  type Card,
  type CardLabel,
  type ChecklistItem,
  type ClientMessage,
  type Label,
  type LabelColor,
  type PositionsRebalanced,
} from "@foxban/shared";
import { generateKeyBetween } from "fractional-indexing";
import { COMMENT_COLUMNS, runMutation } from "./board-mutations";
import { MutationRefusal, checkCardWritable, type MutationContext } from "./mutation-gate";
import { cardFamily, completionFor, isCompleted } from "./subtask-family";
import {
  AddCommentOutputSchema,
  AssignLabelOutputSchema,
  LabelMutationOutputSchema,
  McpBoardReadRequestSchema,
  McpTaskListRequestSchema,
  McpTaskReadRequestSchema,
  TaskRecordSchema,
  TaskSummarySchema,
  TaskMutationOutputSchema,
  UnassignLabelOutputSchema,
  McpToolResultSchema,
  decodeCursor,
  encodeCursor,
  type McpBoardIdentity,
  type McpCommand,
  type McpToolResult,
  type TaskRecord,
} from "./mcp-contract";

/*
 * The board's MCP reads and commands (docs/mcp.md), as plain functions over the board's
 * storage. The BoardDO admits each request and calls in here; a command's accepted mutation
 * comes back for the DO to fan out to its sockets.
 */

type McpMutationRequest = {
  command: McpCommand;
  credentialId: string;
  inputHash: string;
  board: McpBoardIdentity;
  assigneeAllowed: boolean;
};

/** A command's committed mutation, broadcast like a socket mutation; null on a replay or a no-op. */
type AcceptedMcpMutation = {
  message: ClientMessage;
  activities: Activity[];
  numberedCard: { id: string; taskNumber: number } | undefined;
  rebalanced: PositionsRebalanced | null;
};

// The same rows as the BoardDO's own checklist read.
const CHECKLIST_SELECT = "SELECT id, card_id AS cardId, text, done, position FROM checklist_items";
// `done` is an INTEGER column; the wire type is a boolean.
const withDone = (row: Omit<ChecklistItem, "done"> & { done: number }): ChecklistItem => ({
  ...row,
  done: row.done === 1,
});

/** The first rows, at most `limit`, whose JSON array (rows comma-separated, brackets counted) fits in `maxBytes`. */
function takeWithinBytes<T>(rows: T[], limit: number, maxBytes: number): T[] {
  const taken: T[] = [];
  let total = 2;
  for (const row of rows) {
    if (taken.length >= limit) break;
    const bytes = new TextEncoder().encode(JSON.stringify(row)).byteLength + (taken.length ? 1 : 0);
    if (total + bytes > maxBytes) break;
    taken.push(row);
    total += bytes;
  }
  return taken;
}

function resolveMcpTaskId(
  sql: SqlStorage,
  task: { id: string } | { key: string },
  board: McpBoardIdentity,
): string | null {
  if ("id" in task) return task.id;
  const separator = task.key.lastIndexOf("-");
  const prefix = task.key.slice(0, separator);
  if (prefix !== board.key) throw new MutationRefusal("invalid_task_key", "Task key does not belong to this board.");
  const taskNumber = Number(task.key.slice(separator + 1));
  if (!Number.isSafeInteger(taskNumber) || taskNumber < 1) {
    throw new MutationRefusal("invalid_task_key", "Task key is invalid.");
  }
  return sql.exec<{ id: string }>("SELECT id FROM cards WHERE task_number = ?", taskNumber).toArray()[0]?.id ?? null;
}

/**
 * One task's row as the summary schema's fields, its key and link built here. The description
 * is read only when asked for, so listing tasks never loads it.
 */
function readTaskRow(
  sql: SqlStorage,
  cardId: string,
  board: McpBoardIdentity,
  withDescription: boolean,
): { fields: z.infer<typeof TaskSummarySchema>; description: string; columnId: string } | null {
  const row = sql
    .exec<{
      id: string;
      columnId: string;
      title: string;
      description: string;
      position: string;
      taskNumber: number;
      subtaskDone: number;
      assigneeId: string | null;
      priority: Card["priority"];
      taskType: Card["taskType"];
      dueDate: string | null;
      createdAt: number;
      updatedAt: number;
      archivedAt: number | null;
      archivedColumnTitle: string | null;
    }>(
      `SELECT id, column_id AS columnId, title, ${withDescription ? "description" : "''"} AS description, position,
              task_number AS taskNumber, subtask_done AS subtaskDone,
              assignee_id AS assigneeId, priority, task_type AS taskType, due_date AS dueDate,
              created_at AS createdAt, updated_at AS updatedAt,
              archived_at AS archivedAt, archived_column_title AS archivedColumnTitle
         FROM cards WHERE id = ?`,
      cardId,
    )
    .toArray()[0];
  if (!row) return null;
  const key = `${board.key}-${row.taskNumber}`;
  const url = new URL(`/board/${encodeURIComponent(board.key)}`, board.appOrigin);
  url.searchParams.set("card", key);
  return {
    fields: {
      id: row.id,
      boardId: board.id,
      taskNumber: row.taskNumber,
      key,
      url: url.toString(),
      title: row.title,
      priority: row.priority,
      taskType: row.taskType,
      assigneeId: row.assigneeId,
      dueDate: row.dueDate,
      subtaskDone: row.archivedAt === null ? isCompleted(sql, row.columnId) : row.subtaskDone === 1,
      position: row.position,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      storedColumnId: row.columnId,
      effectiveColumnId: row.columnId,
      archivedAt: row.archivedAt,
      archivedColumnTitle: row.archivedColumnTitle,
    },
    description: row.description,
    columnId: row.columnId,
  };
}

function taskRecord(sql: SqlStorage, cardId: string, board: McpBoardIdentity): TaskRecord | null {
  const read = readTaskRow(sql, cardId, board, true);
  if (!read) return null;
  const column =
    sql.exec<{ id: string; title: string }>("SELECT id, title FROM columns WHERE id = ?", read.columnId).toArray()[0] ??
    null;
  return TaskRecordSchema.parse({ ...read.fields, description: read.description, column });
}

function taskSummary(
  sql: SqlStorage,
  cardId: string,
  board: McpBoardIdentity,
): z.infer<typeof TaskSummarySchema> | null {
  const read = readTaskRow(sql, cardId, board, false);
  return read && TaskSummarySchema.parse(read.fields);
}

/** The tools that answer with the whole task record, description included. */
const TASK_RECORD_OPERATIONS: ReadonlySet<McpCommand["operation"]> = new Set([
  "create_task",
  "update_task",
  "move_task",
  "complete_subtask",
]);

/** The longest description a task receipt keeps (in UTF-16 units, at most about 6 KB stored). */
const RECEIPT_DESCRIPTION_LIMIT = 2_000;

/**
 * A stored result as a retry gets it. A task tool's receipt keeps a description up to RECEIPT_DESCRIPTION_LIMIT and
 * answers verbatim. A longer one is left out (`taskResult` in `executeMcpCommand`) and read back from the card as it
 * is now; the rest is the committed record.
 */
function replayResult(sql: SqlStorage, operation: McpCommand["operation"], stored: McpToolResult): McpToolResult {
  if (!stored.ok || !TASK_RECORD_OPERATIONS.has(operation)) return stored;
  const data = stored.data as {
    operationKey: string;
    task: Omit<TaskRecord, "description"> & { description?: string };
  };
  if (data.task.description !== undefined) return stored;
  const card = sql
    .exec<{ description: string }>("SELECT description FROM cards WHERE id = ?", data.task.id)
    .toArray()[0];
  // Deleted for good, or transferred to another board, since the operation committed. Its own code, not
  // `task_not_found`: the write did happen, and a caller must not take it as a failed create and make another.
  if (!card)
    throw new MutationRefusal(
      "task_gone_after_commit",
      "The operation committed, but its task is no longer on this board.",
    );
  return TaskMutationOutputSchema.parse({
    ok: true,
    data: { ...data, task: { ...data.task, description: card.description } },
  });
}

export function mcpFailure(error: MutationRefusal): McpToolResult {
  return { ok: false, error: { code: error.code, message: error.message, retryable: false } };
}

export function readMcpBoard(sql: SqlStorage, input: z.infer<typeof McpBoardReadRequestSchema>): McpToolResult {
  const limit = input.columns?.limit ?? 50;
  let after: { position: string; id: string } | null = null;
  if (input.columns?.cursor) {
    const cursor = decodeCursor(input.columns.cursor);
    if (
      cursor?.kind !== "columns" ||
      cursor.boardId !== input.board.id ||
      cursor.taskId !== undefined ||
      cursor.filters !== undefined ||
      typeof cursor.after !== "object" ||
      cursor.after === null ||
      Object.keys(cursor.after).length !== 2 ||
      !("position" in cursor.after) ||
      typeof cursor.after.position !== "string" ||
      !("id" in cursor.after) ||
      typeof cursor.after.id !== "string"
    )
      throw new MutationRefusal("invalid_cursor", "Column cursor is invalid.");
    after = { position: cursor.after.position, id: cursor.after.id };
  }
  // Label definitions are a board-wide list like columns, so its cursor is bound
  // to this board and to nothing else.
  const labelLimit = input.labels?.limit ?? 50;
  let labelAfter = "";
  if (input.labels?.cursor) {
    const cursor = decodeCursor(input.labels.cursor);
    if (
      cursor?.kind !== "labels" ||
      cursor.boardId !== input.board.id ||
      cursor.taskId !== undefined ||
      cursor.filters !== undefined ||
      typeof cursor.after !== "string"
    )
      throw new MutationRefusal("invalid_cursor", "Label cursor is invalid.");
    labelAfter = cursor.after;
  }
  const rows = sql
    .exec<{ id: string; title: string; position: string; starting: number; completed: number }>(
      `SELECT id, title, position, starting, completed FROM columns
        WHERE (? IS NULL OR position > ? OR (position = ? AND id > ?))
        ORDER BY position, id LIMIT ?`,
      after?.position ?? null,
      after?.position ?? "",
      after?.position ?? "",
      after?.id ?? "",
      limit + 1,
    )
    .toArray();
  const items = rows.slice(0, limit).map((c) => ({ ...c, starting: c.starting === 1, completed: c.completed === 1 }));
  const last = items.at(-1);
  const labelRows = sql
    .exec<Label>("SELECT id, name, color FROM labels WHERE id > ? ORDER BY id LIMIT ?", labelAfter, labelLimit + 1)
    .toArray();
  const labels = labelRows.slice(0, labelLimit);
  const lastLabel = labels.at(-1);
  return {
    ok: true,
    data: {
      id: input.board.id,
      key: input.board.key,
      name: input.board.name,
      url: new URL(`/board/${encodeURIComponent(input.board.key)}`, input.board.appOrigin).toString(),
      columns: {
        items,
        nextCursor:
          rows.length > limit && last
            ? encodeCursor({
                v: 1,
                kind: "columns",
                boardId: input.board.id,
                after: { position: last.position, id: last.id },
              })
            : null,
      },
      labels: {
        items: labels,
        nextCursor:
          labelRows.length > labelLimit && lastLabel
            ? encodeCursor({ v: 1, kind: "labels", boardId: input.board.id, after: lastLabel.id })
            : null,
      },
    },
  };
}

export function readMcpTasks(sql: SqlStorage, input: z.infer<typeof McpTaskListRequestSchema>): McpToolResult {
  let after = 0;
  const normalizedFilters = {
    query: input.query.trim().toLowerCase(),
    columnId: input.columnId ?? null,
    assignee: input.assigneeId === undefined ? "omitted" : input.assigneeId,
    state: input.state,
  };
  if (input.cursor) {
    const cursor = decodeCursor(input.cursor);
    if (
      cursor?.kind !== "tasks" ||
      cursor.boardId !== input.board.id ||
      cursor.taskId !== undefined ||
      JSON.stringify(cursor.filters) !== JSON.stringify(normalizedFilters) ||
      typeof cursor.after !== "number" ||
      !Number.isSafeInteger(cursor.after) ||
      cursor.after < 1
    )
      throw new MutationRefusal("invalid_cursor", "Task cursor is invalid.");
    after = cursor.after;
  }
  // state, column and assignee filter exactly in SQL (effectiveColumnId is column_id). The
  // title query stays in JS: SQLite lower() is ASCII-only, so it would differ from toLowerCase.
  // The cursor is lazy, so breaking at limit + 1 reads no further rows.
  const where = ["task_number > ?"];
  const args: Array<string | number | null> = [after];
  if (input.state === "active") where.push("archived_at IS NULL");
  if (input.state === "archived") where.push("archived_at IS NOT NULL");
  if (input.columnId !== undefined) {
    where.push("column_id = ?");
    args.push(input.columnId);
  }
  if (input.assigneeId !== undefined) {
    where.push("assignee_id IS ?");
    args.push(input.assigneeId);
  }
  const candidates = sql.exec<{ id: string; title: string }>(
    `SELECT id, title FROM cards WHERE ${where.join(" AND ")} ORDER BY task_number`,
    ...args,
  );
  const items: Array<z.infer<typeof TaskSummarySchema>> = [];
  for (const candidate of candidates) {
    if (normalizedFilters.query && !candidate.title.toLowerCase().includes(normalizedFilters.query)) continue;
    const record = taskSummary(sql, candidate.id, input.board);
    if (!record) continue;
    items.push(record);
    if (items.length > input.limit) break;
  }
  const page = items.slice(0, input.limit);
  const last = page.at(-1);
  return {
    ok: true,
    data: {
      items: page,
      nextCursor:
        items.length > input.limit && last
          ? encodeCursor({
              v: 1,
              kind: "tasks",
              boardId: input.board.id,
              filters: normalizedFilters,
              after: last.taskNumber,
            })
          : null,
    },
  };
}

export function readMcpTask(sql: SqlStorage, input: z.infer<typeof McpTaskReadRequestSchema>): McpToolResult {
  const cardId = resolveMcpTaskId(sql, input.task, input.board);
  if (cardId === null) throw new MutationRefusal("task_not_found", "Task not found.");
  const task = taskRecord(sql, cardId, input.board);
  if (task === null) throw new MutationRefusal("task_not_found", "Task not found.");
  const family = cardFamily(sql, cardId, "retained");
  const parentId = family.parentId;
  const parentSummary = parentId ? taskSummary(sql, parentId, input.board) : null;
  const commentsLimit = input.comments?.limit ?? 10;
  const checklistLimit = input.checklist?.limit ?? 50;
  const subtasksLimit = input.subtasks?.limit ?? 20;
  const cursorAfter = (cursorValue: string | undefined, kind: string): { first: unknown; id: string } | null => {
    if (!cursorValue) return null;
    const cursor = decodeCursor(cursorValue);
    if (
      cursor?.kind !== kind ||
      cursor.boardId !== input.board.id ||
      cursor.taskId !== cardId ||
      cursor.filters !== undefined ||
      typeof cursor.after !== "object" ||
      cursor.after === null ||
      Object.keys(cursor.after).length !== 2 ||
      !("first" in cursor.after) ||
      !("id" in cursor.after) ||
      typeof cursor.after.id !== "string"
    )
      throw new MutationRefusal("invalid_cursor", `${kind} cursor is invalid.`);
    return { first: cursor.after.first, id: cursor.after.id };
  };
  const commentsAfterRaw = cursorAfter(input.comments?.cursor, "comments");
  const checklistAfterRaw = cursorAfter(input.checklist?.cursor, "checklist");
  const subtasksAfterRaw = cursorAfter(input.subtasks?.cursor, "subtasks");
  if (commentsAfterRaw !== null && typeof commentsAfterRaw.first !== "number") {
    throw new MutationRefusal("invalid_cursor", "comments cursor is invalid.");
  }
  if (checklistAfterRaw !== null && typeof checklistAfterRaw.first !== "string") {
    throw new MutationRefusal("invalid_cursor", "checklist cursor is invalid.");
  }
  if (subtasksAfterRaw !== null && typeof subtasksAfterRaw.first !== "string") {
    throw new MutationRefusal("invalid_cursor", "subtasks cursor is invalid.");
  }
  const commentsAfter =
    commentsAfterRaw === null ? null : { first: Number(commentsAfterRaw.first), id: commentsAfterRaw.id };
  const checklistAfter =
    checklistAfterRaw === null ? null : { first: String(checklistAfterRaw.first), id: checklistAfterRaw.id };
  const subtasksAfter =
    subtasksAfterRaw === null ? null : { first: String(subtasksAfterRaw.first), id: subtasksAfterRaw.id };
  const commentsRows = sql
    .exec<{
      id: string;
      cardId: string;
      authorId: string;
      parentCommentId: string | null;
      deleted: number;
      body: string;
      createdAt: number;
      updatedAt: number;
    }>(
      `SELECT ${COMMENT_COLUMNS} FROM comments
      WHERE card_id = ? AND (? IS NULL OR created_at > ? OR (created_at = ? AND id > ?))
      ORDER BY created_at, id LIMIT ?`,
      cardId,
      commentsAfter?.first ?? null,
      commentsAfter?.first ?? 0,
      commentsAfter?.first ?? 0,
      commentsAfter?.id ?? "",
      commentsLimit + 1,
    )
    .toArray()
    .map((row) => ({ ...row, deleted: row.deleted === 1 }));
  const comments = takeWithinBytes(commentsRows, commentsLimit, 131_072);
  const checklistRows = sql
    .exec<Omit<ChecklistItem, "done"> & { done: number }>(
      `${CHECKLIST_SELECT}
      WHERE card_id = ? AND (? IS NULL OR position > ? OR (position = ? AND id > ?))
      ORDER BY position, id LIMIT ?`,
      cardId,
      checklistAfter?.first ?? null,
      checklistAfter?.first ?? "",
      checklistAfter?.first ?? "",
      checklistAfter?.id ?? "",
      checklistLimit + 1,
    )
    .toArray()
    .map(withDone);
  const checklist = takeWithinBytes(checklistRows, checklistLimit, 65_536);
  // `childIds` is already in (position, id) order, so the cursor cuts it before any summary is built, and only
  // one more summary than the page holds is built: that one says whether there is a next page.
  const childPositions = new Map(
    sql
      .exec<{ id: string; position: string }>(
        "SELECT id, position FROM cards WHERE id IN (SELECT value FROM json_each(?))",
        JSON.stringify(family.childIds),
      )
      .toArray()
      .map((row) => [row.id, row.position]),
  );
  const childRecords: z.infer<typeof TaskSummarySchema>[] = [];
  for (const id of family.childIds) {
    if (childRecords.length > subtasksLimit) break;
    const position = childPositions.get(id);
    if (
      position === undefined ||
      (subtasksAfter !== null &&
        (position < subtasksAfter.first || (position === subtasksAfter.first && id <= subtasksAfter.id)))
    )
      continue;
    const record = taskSummary(sql, id, input.board);
    if (record !== null) childRecords.push(record);
  }
  const summaries = takeWithinBytes(childRecords, subtasksLimit, 65_536);
  const lastComment = comments.at(-1);
  const lastChecklist = checklist.at(-1);
  const lastSubtask = summaries.at(-1);
  // One page per task, ordered by the join row's own id: the association is what
  // gets removed, so the id the reader sees is the id the writer names. A join
  // whose definition is gone describes nothing usable and is left out.
  const labelsLimit = input.labels?.limit ?? 50;
  let labelsAfter = "";
  if (input.labels?.cursor) {
    const cursor = decodeCursor(input.labels.cursor);
    if (
      cursor?.kind !== "task_labels" ||
      cursor.boardId !== input.board.id ||
      cursor.taskId !== cardId ||
      cursor.filters !== undefined ||
      typeof cursor.after !== "string"
    )
      throw new MutationRefusal("invalid_cursor", "Task label cursor is invalid.");
    labelsAfter = cursor.after;
  }
  const labelRows = sql
    .exec<{
      id: string;
      cardId: string;
      labelId: string;
      name: string;
      color: LabelColor;
    }>(
      `SELECT card_labels.id AS id, card_labels.card_id AS cardId,
            card_labels.label_id AS labelId, labels.name AS name, labels.color AS color
       FROM card_labels
       JOIN labels ON labels.id = card_labels.label_id
      WHERE card_labels.card_id = ? AND card_labels.id > ?
      ORDER BY card_labels.id LIMIT ?`,
      cardId,
      labelsAfter,
      labelsLimit + 1,
    )
    .toArray();
  const labels = labelRows.slice(0, labelsLimit);
  const lastLabel = labels.at(-1);
  return {
    ok: true,
    data: {
      task,
      parent: parentSummary,
      comments: {
        items: comments,
        nextCursor:
          comments.length < commentsRows.length && lastComment
            ? encodeCursor({
                v: 1,
                kind: "comments",
                boardId: input.board.id,
                taskId: cardId,
                after: { first: lastComment.createdAt, id: lastComment.id },
              })
            : null,
      },
      checklist: {
        items: checklist,
        nextCursor:
          checklist.length < checklistRows.length && lastChecklist
            ? encodeCursor({
                v: 1,
                kind: "checklist",
                boardId: input.board.id,
                taskId: cardId,
                after: { first: lastChecklist.position, id: lastChecklist.id },
              })
            : null,
      },
      subtasks: {
        items: summaries,
        nextCursor:
          summaries.length < childRecords.length && lastSubtask
            ? encodeCursor({
                v: 1,
                kind: "subtasks",
                boardId: input.board.id,
                taskId: cardId,
                after: { first: lastSubtask.position, id: lastSubtask.id },
              })
            : null,
      },
      labels: {
        items: labels,
        nextCursor:
          labelRows.length > labelsLimit && lastLabel
            ? encodeCursor({ v: 1, kind: "task_labels", boardId: input.board.id, taskId: cardId, after: lastLabel.id })
            : null,
      },
    },
  };
}

function positionForMcpMove(
  sql: SqlStorage,
  cardId: string | null,
  columnId: string,
  placement: { before: { id: string } | { key: string } } | { after: { id: string } | { key: string } } | undefined,
  board: McpBoardIdentity,
): string {
  if (!sql.exec<{ id: string }>("SELECT id FROM columns WHERE id = ?", columnId).toArray()[0]) {
    throw new MutationRefusal("column_not_found", "Destination column not found.");
  }
  const siblings = sql
    .exec<{ id: string; position: string }>(
      "SELECT id, position FROM cards WHERE archived_at IS NULL AND column_id = ? ORDER BY position, id",
      columnId,
    )
    .toArray()
    .filter((row) => row.id !== cardId);
  let before: string | null = siblings.at(-1)?.position ?? null;
  let after: string | null = null;
  if (placement !== undefined) {
    const reference = "before" in placement ? placement.before : placement.after;
    const anchorId = resolveMcpTaskId(sql, reference, board);
    const anchorIndex = anchorId === null ? -1 : siblings.findIndex((row) => row.id === anchorId);
    if (anchorIndex < 0) throw new MutationRefusal("invalid_placement", "Placement anchor is unavailable.");
    if ("before" in placement) {
      before = anchorIndex === 0 ? null : siblings[anchorIndex - 1]!.position;
      after = siblings[anchorIndex]!.position;
    } else {
      before = siblings[anchorIndex]!.position;
      after = anchorIndex + 1 < siblings.length ? siblings[anchorIndex + 1]!.position : null;
    }
  }
  // Equal neighbour keys (concurrent writers tie, ADR 0010) make the library throw for good, so step off the tie to the next distinct sibling key,
  // on the side the placement asks for: `before` stays ahead of the tied pair, `after` goes past it.
  if (before !== null && before === after) {
    const tied = before;
    if (placement !== undefined && "before" in placement)
      before = siblings.filter((row) => row.position < tied).at(-1)?.position ?? null;
    else after = siblings.find((row) => row.position > tied)?.position ?? null;
  }
  try {
    const position = generateKeyBetween(before, after);
    if (position.length > 64) throw new Error("position too long");
    // A key outside its neighbours would report success while misplacing the card.
    if ((before !== null && position <= before) || (after !== null && position >= after)) {
      throw new Error("position out of bounds");
    }
    return position;
  } catch {
    throw new MutationRefusal("position_conflict", "No valid position is available.");
  }
}

export function executeMcpCommand(
  storage: DurableObjectStorage,
  request: McpMutationRequest,
  context: MutationContext,
): { result: McpToolResult; accepted: AcceptedMcpMutation | null } {
  const now = Date.now();
  let replayed = false;
  let message: ClientMessage | null = null;
  let activities: Activity[] = [];
  let numberedCard: { id: string; taskNumber: number } | undefined;
  let rebalanced: PositionsRebalanced | null = null;
  const result = storage.transactionSync((): McpToolResult => {
    const sql = storage.sql;
    const receipt = sql
      .exec<{
        actorId: string;
        operation: string;
        inputHash: string;
        resultJson: string;
      }>(
        `SELECT actor_id AS actorId, operation, input_hash AS inputHash, result_json AS resultJson
         FROM mcp_operation_receipts WHERE credential_id = ? AND operation_key = ?`,
        request.credentialId,
        request.command.operationKey,
      )
      .toArray()[0];
    if (receipt) {
      if (
        receipt.actorId !== context.actorId ||
        receipt.operation !== request.command.operation ||
        receipt.inputHash !== request.inputHash
      )
        throw new MutationRefusal("idempotency_conflict", "Operation key was already used for different input.");
      replayed = true;
      return replayResult(
        sql,
        request.command.operation,
        McpToolResultSchema.parse(JSON.parse(receipt.resultJson)) as McpToolResult,
      );
    }

    // Every accepted call owns a receipt, including the ones whose desired state
    // already holds: a retry must see the same answer, never a second write.
    // `stored` is what the receipt keeps, when that is less than the answer.
    const commit = (committed: McpToolResult, stored: McpToolResult = committed): McpToolResult => {
      if (new TextEncoder().encode(JSON.stringify(committed)).byteLength > 1_048_576) {
        throw new MutationRefusal("result_too_large", "Committed result exceeds the response limit.");
      }
      sql.exec(
        `INSERT INTO mcp_operation_receipts(
           credential_id, operation_key, actor_id, operation, input_hash, result_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        request.credentialId,
        request.command.operationKey,
        context.actorId,
        request.command.operation,
        request.inputHash,
        JSON.stringify(stored),
        now,
      );
      return committed;
    };
    // The commands that carry a `task` all resolved a live card above; the two
    // that manage a definition alone never name one.
    const taskIdentity = (cardId: string) => {
      const record = taskRecord(sql, cardId, request.board);
      if (!record) throw new MutationRefusal("task_not_found", "Task not found.");
      const { id, boardId, taskNumber, key, url } = record;
      return { id, boardId, taskNumber, key, url };
    };

    // The receipt keeps the whole record when its description is short, so a replay answers verbatim. A longer one is
    // left out and read back by a replay (`replayResult`): receipts are kept a day, and a copy of up to 100,000 bytes
    // in each would let a loop of moves fill the board's storage.
    const taskResult = (cardId: string) => {
      const record = taskRecord(sql, cardId, request.board);
      if (!record) throw new MutationRefusal("internal_error", "Committed result is unavailable.");
      const { operationKey } = request.command;
      const answer = TaskMutationOutputSchema.parse({ ok: true, data: { operationKey, task: record } });
      if (record.description.length <= RECEIPT_DESCRIPTION_LIMIT) return commit(answer);
      const { description: _description, ...withoutDescription } = record;
      return commit(answer, { ok: true, data: { operationKey, task: withoutDescription } });
    };

    let targetId: string | null = null;
    if ("task" in request.command) {
      targetId = resolveMcpTaskId(sql, request.command.task, request.board);
      if (targetId === null || readTaskRow(sql, targetId, request.board, false) === null) {
        throw new MutationRefusal("task_not_found", "Task not found.");
      }
    }
    const mutationId = crypto.randomUUID();
    switch (request.command.operation) {
      case "create_task": {
        if (request.command.assigneeId !== null && !request.assigneeAllowed) {
          throw new MutationRefusal("assignee_not_member", "Assignee is not a board member.");
        }
        message = ClientMessageSchema.parse({
          type: "card.create",
          mutationId,
          id: crypto.randomUUID(),
          columnId: request.command.columnId,
          title: request.command.title,
          position: positionForMcpMove(sql, null, request.command.columnId, undefined, request.board),
          taskType: request.command.taskType,
          priority: request.command.priority,
          assigneeId: request.command.assigneeId,
        });
        break;
      }
      case "update_task":
        message = ClientMessageSchema.parse({
          type: "card.update",
          mutationId,
          id: targetId,
          ...(request.command.title !== undefined ? { title: request.command.title } : {}),
          ...(request.command.description !== undefined ? { description: request.command.description } : {}),
        });
        break;
      case "move_task":
        if (targetId === null) throw new MutationRefusal("task_not_found", "Task not found.");
        // Already last in that column: a tail move changes no order, so it logs and announces nothing (as `complete_subtask`).
        if (request.command.placement === undefined) {
          checkCardWritable(sql, targetId);
          const tail = sql
            .exec<{ id: string }>(
              "SELECT id FROM cards WHERE archived_at IS NULL AND column_id = ? ORDER BY position DESC, id DESC LIMIT 1",
              request.command.columnId,
            )
            .toArray()[0];
          if (tail?.id === targetId) return taskResult(targetId);
        } else {
          // Already right after (or before) the anchor in that column: the same, in the order the board reads (position, then id).
          const placement = request.command.placement;
          const after = "after" in placement;
          const neighbour = sql
            .exec<{ id: string }>(
              `SELECT neighbour.id FROM cards AS target, cards AS neighbour
              WHERE target.id = ? AND target.archived_at IS NULL AND target.column_id = ?
                AND neighbour.archived_at IS NULL AND neighbour.column_id = target.column_id
                AND ${
                  after
                    ? "(neighbour.position, neighbour.id) < (target.position, target.id) ORDER BY neighbour.position DESC, neighbour.id DESC"
                    : "(neighbour.position, neighbour.id) > (target.position, target.id) ORDER BY neighbour.position, neighbour.id"
                }
              LIMIT 1`,
              targetId,
              request.command.columnId,
            )
            .toArray()[0];
          if (
            neighbour &&
            neighbour.id === resolveMcpTaskId(sql, after ? placement.after : placement.before, request.board)
          ) {
            checkCardWritable(sql, targetId);
            return taskResult(targetId);
          }
        }
        message = ClientMessageSchema.parse({
          type: "card.move",
          mutationId,
          id: targetId,
          columnId: request.command.columnId,
          position: positionForMcpMove(
            sql,
            targetId,
            request.command.columnId,
            request.command.placement,
            request.board,
          ),
        });
        break;
      case "add_comment":
        message = ClientMessageSchema.parse({
          type: "comment.create",
          mutationId,
          id: crypto.randomUUID(),
          cardId: targetId,
          authorId: context.actorId,
          parentCommentId: null,
          body: request.command.body,
          createdAt: now,
        });
        break;
      case "complete_subtask": {
        checkCardWritable(sql, targetId!);
        const destination = completionFor(sql, targetId!, request.command.done);
        // Already there: a move would reorder it to the column tail and log a move for nothing, so the receipt takes the current task and nothing is sent.
        if (sql.exec("SELECT 1 FROM cards WHERE id = ? AND column_id = ?", targetId, destination).toArray()[0]) {
          return taskResult(targetId!);
        }
        message = ClientMessageSchema.parse({
          type: "card.move",
          mutationId,
          id: targetId,
          columnId: destination,
          position: positionForMcpMove(sql, targetId, destination, undefined, request.board),
        });
        break;
      }
      case "create_label":
        // Names are not unique, so the id the board generates is the identity;
        // nothing here ever matches a definition by name.
        message = ClientMessageSchema.parse({
          type: "label.create",
          mutationId,
          id: crypto.randomUUID(),
          name: request.command.name,
          color: request.command.color,
        });
        break;
      case "update_label": {
        const label = sql
          .exec<{ id: string }>("SELECT id FROM labels WHERE id = ?", request.command.labelId)
          .toArray()[0];
        if (!label) throw new MutationRefusal("label_not_found", "Label not found.");
        message = ClientMessageSchema.parse({
          type: "label.update",
          mutationId,
          id: label.id,
          ...(request.command.name !== undefined ? { name: request.command.name } : {}),
          ...(request.command.color !== undefined ? { color: request.command.color } : {}),
        });
        break;
      }
      case "assign_label": {
        // A no-op branch sends no message, so the gate's fences are read here,
        // whether or not the pair is already joined.
        checkCardWritable(sql, targetId!);
        const label = sql
          .exec<{ id: string }>("SELECT id FROM labels WHERE id = ?", request.command.labelId)
          .toArray()[0];
        if (!label) throw new MutationRefusal("label_not_found", "Label not found.");
        // Storage permits repeated pairs, but a caller never needs a second
        // identical association: the first row answers, with its own receipt, and
        // nothing is inserted, recorded or broadcast.
        const existing = sql
          .exec<CardLabel>(
            `SELECT id, card_id AS cardId, label_id AS labelId FROM card_labels
            WHERE card_id = ? AND label_id = ? ORDER BY id LIMIT 1`,
            targetId,
            request.command.labelId,
          )
          .toArray()[0];
        if (existing) {
          return commit(
            AssignLabelOutputSchema.parse({
              ok: true,
              data: {
                operationKey: request.command.operationKey,
                task: taskIdentity(targetId!),
                cardLabel: existing,
              },
            }),
          );
        }
        message = ClientMessageSchema.parse({
          type: "label.assign",
          mutationId,
          id: crypto.randomUUID(),
          cardId: targetId,
          labelId: request.command.labelId,
        });
        break;
      }
      case "unassign_label": {
        // The join id may be absent or foreign, so the gate fences the named task.
        checkCardWritable(sql, targetId!);
        const assignment = sql
          .exec<{ cardId: string }>(
            "SELECT card_id AS cardId FROM card_labels WHERE id = ?",
            request.command.cardLabelId,
          )
          .toArray()[0];
        // A join id names one row on the whole board. The task in the input is what
        // entitles this caller to it, so a stranger's row is refused and never
        // identified as somebody else's.
        if (assignment !== undefined && assignment.cardId !== targetId) {
          throw new MutationRefusal("label_assignment_not_found", "Label assignment not found.");
        }
        if (assignment === undefined) {
          return commit(
            UnassignLabelOutputSchema.parse({
              ok: true,
              data: {
                operationKey: request.command.operationKey,
                task: taskIdentity(targetId!),
                cardLabelId: request.command.cardLabelId,
              },
            }),
          );
        }
        message = ClientMessageSchema.parse({
          type: "label.unassign",
          mutationId,
          id: request.command.cardLabelId,
        });
        break;
      }
    }
    // Never true at runtime (every branch above parses a fixed type); it narrows `message` to the variants with an `id`.
    if (message.type === "workflow.configure") throw new MutationRefusal("internal_error", "Unsupported MCP mutation.");
    const ran = runMutation(sql, message, context, now);
    numberedCard = ran.numberedCard;
    activities = ran.activities;
    rebalanced = ran.rebalanced;
    // Each operation answers with its own concrete shape: a label-only call has no
    // task result to give, and a task call never borrows the comment shape.
    switch (request.command.operation) {
      case "create_task":
      case "update_task":
      case "move_task":
      case "complete_subtask":
        return taskResult(request.command.operation === "create_task" ? message.id : targetId!);
      case "add_comment": {
        const comment = sql
          .exec<{
            id: string;
            cardId: string;
            authorId: string;
            parentCommentId: null;
            deleted: number;
            body: string;
            createdAt: number;
            updatedAt: number;
          }>(`SELECT ${COMMENT_COLUMNS} FROM comments WHERE id = ?`, message.id)
          .toArray()
          .map((row) => ({ ...row, deleted: row.deleted === 1 }))[0];
        if (!comment) throw new MutationRefusal("internal_error", "Committed result is unavailable.");
        return commit(
          AddCommentOutputSchema.parse({
            ok: true,
            data: {
              operationKey: request.command.operationKey,
              task: taskIdentity(targetId!),
              comment,
            },
          }),
        );
      }
      case "create_label":
      case "update_label": {
        const label = sql.exec<Label>("SELECT id, name, color FROM labels WHERE id = ?", message.id).toArray()[0];
        if (!label) throw new MutationRefusal("internal_error", "Committed result is unavailable.");
        return commit(
          LabelMutationOutputSchema.parse({
            ok: true,
            data: { operationKey: request.command.operationKey, label },
          }),
        );
      }
      case "assign_label": {
        const cardLabel = sql
          .exec<CardLabel>(
            "SELECT id, card_id AS cardId, label_id AS labelId FROM card_labels WHERE id = ?",
            message.id,
          )
          .toArray()[0];
        if (!cardLabel) throw new MutationRefusal("internal_error", "Committed result is unavailable.");
        return commit(
          AssignLabelOutputSchema.parse({
            ok: true,
            data: {
              operationKey: request.command.operationKey,
              task: taskIdentity(targetId!),
              cardLabel,
            },
          }),
        );
      }
      case "unassign_label":
        return commit(
          UnassignLabelOutputSchema.parse({
            ok: true,
            data: {
              operationKey: request.command.operationKey,
              task: taskIdentity(targetId!),
              cardLabelId: request.command.cardLabelId,
            },
          }),
        );
    }
  });
  // The receipt's expiry alarm was scheduled before this command ran (the `mcpCommand` route).
  return {
    result,
    accepted: !replayed && message !== null ? { message, activities, numberedCard, rebalanced } : null,
  };
}
