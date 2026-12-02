/**
 * The mutation gate: decides whether a ClientMessage is refused before `apply`
 * runs. One exhaustive map says which cards a message touches; the gate then
 * applies the archived and transfer-lock fences to them, so a new message type
 * cannot ship without saying what it touches (the switch stops compiling).
 *
 * Plain functions over `SqlStorage`: no Durable Object state, no I/O but reads.
 */
import { descriptionByteLength, type ClientMessage } from "@foxban/shared";
import type { McpError } from "./mcp-contract";

export class MutationRefusal extends Error {
  constructor(
    readonly code: McpError["code"],
    message: string,
    readonly closeCode?: number,
  ) {
    super(message);
  }
}

/** How far a live comment's own timestamp may sit from the board's clock (ADR 0077): frames are rebroadcast verbatim, so a stale or future time is refused, never corrected. */
export const COMMENT_TIME_TOLERANCE_MS = 10 * 60 * 1000;

export type MutationContext = {
  actorId: string;
  boardId: string | null;
  canManageColumns: unknown;
  /** An instance Admin, who may delete any comment (not edit one). */
  isAdmin?: boolean;
};

function isCardArchived(sql: SqlStorage, cardId: string): boolean {
  return sql
    .exec<{ id: string }>("SELECT id FROM cards WHERE id = ? AND archived_at IS NOT NULL", cardId)
    .toArray().length > 0;
}

/** Whether the card is on this board and not archived; a missing card (one a transfer finalized away) is not. */
export function isCardActive(sql: SqlStorage, cardId: string): boolean {
  return sql.exec("SELECT 1 FROM cards WHERE id = ? AND archived_at IS NULL", cardId).toArray().length > 0;
}

export function isCardLocked(sql: SqlStorage, cardId: string): boolean {
  return sql
    .exec<{ card_id: string }>("SELECT card_id FROM card_transfer_locks WHERE card_id = ?", cardId)
    .toArray().length > 0;
}

type Touched = {
  /** Cards whose own content the mutation changes: refused when archived or locked. */
  written: string[];
  /** Cards changed only as a side effect: refused when locked. "board" is every card. */
  swept: string[] | "board";
};

const NONE: Touched = { written: [], swept: [] };
const writes = (...ids: string[]): Touched => ({ written: ids, swept: [] });

/** The card a child row belongs to; a missing row touches nothing. */
function ownerOf(sql: SqlStorage, table: "checklist_items" | "attachments" | "comments" | "card_labels", id: string): string[] {
  return sql
    .exec<{ cardId: string }>(`SELECT card_id AS cardId FROM ${table} WHERE id = ?`, id)
    .toArray().map((row) => row.cardId);
}

function touchedCards(sql: SqlStorage, message: ClientMessage): Touched {
  switch (message.type) {
    case "column.create":
    case "column.rename":
    case "column.move":
    case "card.create":
    case "card.restore":
    case "card.purge":
    case "label.create":
      return NONE;

    case "workflow.configure":
      return { written: [], swept: "board" };

    case "column.delete":
      // Every active card in this column leaves with it, and only a locked one refuses: one query finds one,
      // not a lock read per card of a big column.
      return {
        written: [],
        swept: sql
          .exec<{ id: string }>(
            `SELECT cards.id AS id FROM cards
               JOIN card_transfer_locks ON card_transfer_locks.card_id = cards.id
              WHERE cards.column_id = ? AND cards.archived_at IS NULL
              LIMIT 1`,
            message.id,
          )
          .toArray().map((row) => row.id),
      };

    case "label.update":
    case "label.delete":
      // Every active card carrying the label changes with it, and only a locked one refuses: one query finds one.
      return {
        written: [],
        swept: sql
          .exec<{ id: string }>(
            `SELECT cards.id AS id FROM card_labels
               JOIN cards ON cards.id = card_labels.card_id
               JOIN card_transfer_locks ON card_transfer_locks.card_id = card_labels.card_id
              WHERE card_labels.label_id = ? AND cards.archived_at IS NULL
              LIMIT 1`,
            message.id,
          )
          .toArray().map((row) => row.id),
      };

    case "card.update":
    case "card.move":
    case "card.delete":
    case "card.assign":
    case "card.prioritize":
    case "card.retype":
    case "card.schedule":
      return writes(message.id);

    case "card.finish":
      return writes(message.id, ...message.children.map((child) => child.id));

    // Creation owns its archived refusal: it names exactly what is unavailable
    // ("Parent task is unavailable."), which the generic read-only answer would
    // only blur. It still refuses the write — `apply` validates the live parent —
    // and the transfer fence still covers it.
    case "subtask.create":
      return { written: [], swept: [message.parentCardId] };

    case "checklist.create":
    case "attachment.create":
    case "comment.create":
    case "label.assign":
      return writes(message.cardId);

    case "checklist.update":
    case "checklist.delete":
      return writes(...ownerOf(sql, "checklist_items", message.id));
    case "attachment.delete":
      return writes(...ownerOf(sql, "attachments", message.id));
    case "comment.update":
    case "comment.delete":
      return writes(...ownerOf(sql, "comments", message.id));
    case "label.unassign":
      return writes(...ownerOf(sql, "card_labels", message.id));

    case "relation.create":
      return writes(message.sourceCardId, message.targetCardId);
    case "relation.delete": {
      // An archived endpoint is not edited by the unlink, so it must not pin the active one to the link.
      const ends = sql
        .exec<{ a: string; b: string }>(
          "SELECT source_card_id AS a, target_card_id AS b FROM card_relations WHERE id = ?",
          message.id,
        )
        .toArray().flatMap((row) => [row.a, row.b]);
      return {
        written: ends.filter((id) => !isCardArchived(sql, id)),
        swept: ends.filter((id) => isCardArchived(sql, id)),
      };
    }
  }
}

function refuseIfBlocked(sql: SqlStorage, touched: Touched): void {
  if (touched.written.some((id) => isCardArchived(sql, id))) {
    throw new MutationRefusal("task_archived", "archived cards are read-only");
  }
  const locked =
    touched.swept === "board"
      ? sql.exec("SELECT card_id FROM card_transfer_locks LIMIT 1").toArray().length > 0
      : [...touched.written, ...touched.swept].some((id) => isCardLocked(sql, id));
  if (locked) throw new MutationRefusal("transfer_conflict", "card transfer in progress");
}

/**
 * The card-level fences for a command that may turn out to be a no-op (and so
 * sends no message), checked against the one card it names.
 */
export function checkCardWritable(sql: SqlStorage, cardId: string): void {
  refuseIfBlocked(sql, writes(cardId));
}

function checkCommentTime(at: number, now: number): void {
  if (Math.abs(at - now) > COMMENT_TIME_TOLERANCE_MS) {
    throw new MutationRefusal("forbidden", "Comment time is out of range. Check your device clock.");
  }
}

/**
 * The most description bytes a board's active cards may hold together. Each description is capped on its own,
 * but the snapshot carries them all in one WebSocket message, so the board needs a bound as well. A description
 * counts as the JSON it becomes there, quotes and escapes included: a quote or backslash is two bytes, a control character six.
 */
export const BOARD_DESCRIPTION_MAX_BYTES = 8 * 1024 * 1024;

/**
 * A stored description's size in the snapshot, as SQL over the column `description` names (`NEW.description` in a
 * trigger). The board's running total (`board_description_total`, schema v34) is kept by triggers built from it, so
 * changing it needs a schema step that rebuilds them and re-counts the total.
 */
export const descriptionBytesSql = (description = "description") => `octet_length(json_quote(${description}))`;

const BLOB_BYTES = descriptionBytesSql();

/** A description's size in the snapshot: its JSON string, as `BLOB_BYTES` measures a stored one. */
export function descriptionWireBytes(description: string): number {
  return descriptionByteLength(JSON.stringify(description));
}

/**
 * Whether `added` more description bytes on the active cards would take the board past its bound; shrinking always
 * passes. The gate asks it for an edit or a restore, a transfer import for the card it brings in.
 */
export function exceedsBoardDescriptionBound(sql: SqlStorage, added: number): boolean {
  if (added <= 0) return false;
  // The triggers on `cards` keep the active cards' total in one row, so a save near the bound reads it instead of every description.
  const total = sql
    .exec<{ bytes: number }>("SELECT bytes FROM board_description_total WHERE id = 1")
    .toArray()[0]?.bytes ?? 0;
  return total + added > BOARD_DESCRIPTION_MAX_BYTES;
}

/** Refuses an edit or restore that would grow the active cards' descriptions past the board bound. */
function checkBoardDescriptionBytes(sql: SqlStorage, message: ClientMessage): void {
  let added: number;
  if (message.type === "card.update" && message.description !== undefined) {
    const current = sql
      .exec<{ bytes: number }>(`SELECT ${BLOB_BYTES} AS bytes FROM cards WHERE id = ? AND archived_at IS NULL`, message.id)
      .toArray()[0]?.bytes ?? 0;
    added = descriptionWireBytes(message.description) - current;
  } else if (message.type === "card.restore") {
    added = sql
      .exec<{ bytes: number }>(`SELECT ${BLOB_BYTES} AS bytes FROM cards WHERE id = ? AND archived_at IS NOT NULL`, message.id)
      .toArray()[0]?.bytes ?? 0;
  } else {
    return;
  }
  if (exceedsBoardDescriptionBound(sql, added)) {
    throw new MutationRefusal(
      "forbidden",
      "This board's task descriptions are at their size limit. Shorten or archive other tasks first.",
    );
  }
}

/**
 * The most rows of each kind a board may hold. The snapshot carries every one of them, archived cards included,
 * in the same WebSocket message as the descriptions, and a frame past 32 MiB closes every connect. Inbound text
 * holds no control characters, so a text character is at most three bytes of JSON (a BMP character past U+07FF; a
 * quote or backslash is two). Inbound ids and positions are ASCII with nothing to escape (`InboundIdentifier`, `Position`), so with 64-byte ids and positions and 200 such characters in every title, an
 * archived card is at most 1.77 KB of JSON plus 85 B of comment count, a checklist item 0.85 KB, an attachment
 * 0.91 KB, a column 0.8 KB, a label 0.7 KB, a relation 0.26 KB and a label join 0.23 KB, so these limits keep the
 * rows under 23.9 MB; with the 8 MiB of descriptions that is 32.3 MB, under the frame's 32 MiB (33.55 MB). A subtask's link is a
 * relation too, so relations leave room for one per card and a thousand more. Each table's rows are counted in
 * `board_row_counts` by triggers (schema v37), so a table added here needs a schema step that adds its triggers and its row.
 */
export const BOARD_ROW_LIMITS = {
  cards: 5_000,
  checklist_items: 10_000,
  labels: 500,
  card_labels: 10_000,
  card_relations: 6_000,
  attachments: 2_000,
  columns: 200,
} as const;
export type BoundedRows = keyof typeof BOARD_ROW_LIMITS;

export const ROW_LIMIT_REFUSALS: Record<BoundedRows, string> = {
  cards: "This board holds the most tasks it can (5,000, archived ones included). Delete archived tasks first.",
  checklist_items: "This board holds the most checklist items it can (10,000). Delete some first.",
  labels: "This board holds the most labels it can (500). Delete one first.",
  card_labels: "This board's tasks hold the most labels they can (10,000 in all). Remove some first.",
  card_relations: "This board's tasks hold the most links and subtasks they can (6,000 in all). Remove some first.",
  attachments: "This board holds the most attachments it can (2,000). Delete some first.",
  columns: "This board holds the most columns it can (200). Delete one first.",
};

/** Whether `added` more rows of `table` would take the board past its bound; adding none always passes. */
export function exceedsBoardRowBound(sql: SqlStorage, table: BoundedRows, added = 1): boolean {
  if (added <= 0) return false;
  // The table's triggers keep its count in one row, so a create reads that instead of counting the table.
  const count = sql.exec<{ rows: number }>("SELECT rows FROM board_row_counts WHERE table_name = ?", table).one().rows;
  return count + added > BOARD_ROW_LIMITS[table];
}

/** The bounded tables a message adds a row to (a subtask adds its card and its link; a converted checklist item still does). */
function addedRows(message: ClientMessage): BoundedRows[] {
  switch (message.type) {
    case "column.create":
      return ["columns"];
    case "card.create":
      return ["cards"];
    case "subtask.create":
      return ["cards", "card_relations"];
    case "checklist.create":
      return ["checklist_items"];
    case "label.create":
      return ["labels"];
    case "label.assign":
      return ["card_labels"];
    case "relation.create":
      return ["card_relations"];
    case "attachment.create":
      return ["attachments"];
    default:
      return [];
  }
}

function checkBoardRowBounds(sql: SqlStorage, message: ClientMessage): void {
  const tables = addedRows(message);
  if (tables.length === 0 || !("id" in message)) return;
  // A retry of a create that landed adds nothing, so no bound refuses it: `apply` then fails on the taken id (the
  // socket answers "That item already exists."), or for `subtask.create` answers it. The message's id is its first table's row.
  if (sql.exec(`SELECT 1 FROM ${tables[0]} WHERE id = ?`, message.id).toArray().length > 0) return;
  const full = tables.find((table) => exceedsBoardRowBound(sql, table));
  if (full) throw new MutationRefusal("forbidden", ROW_LIMIT_REFUSALS[full]);
}

/**
 * The most comment rows one card may hold, a deleted root kept for its replies included. A card's comments load a
 * page at a time, but an agent commenting on every run would otherwise grow one card without end.
 */
export const CARD_COMMENT_LIMIT = 1_000;

function checkCardCommentBound(sql: SqlStorage, message: Extract<ClientMessage, { type: "comment.create" }>): void {
  // A retry of a comment that landed adds nothing, so the bound does not refuse it: `apply` fails on the taken id.
  if (sql.exec("SELECT 1 FROM comments WHERE id = ?", message.id).toArray().length > 0) return;
  const count = sql
    .exec<{ count: number }>("SELECT COUNT(*) AS count FROM comments WHERE card_id = ?", message.cardId)
    .toArray()[0]?.count ?? 0;
  if (count >= CARD_COMMENT_LIMIT) {
    throw new MutationRefusal("forbidden", "This task holds the most comments it can (1,000). Delete some first.");
  }
}

/**
 * Throws MutationRefusal when `message` must not reach `apply`. `bounds: false` leaves out the size and row bounds
 * (the board's descriptions and rows, a card's comments), which scan rows: the socket's early pass skips them because
 * `runMutation` checks them again in the transaction, and their refusals carry no close code, so the socket answers
 * with the same error frame either way.
 */
export function checkMutation(
  sql: SqlStorage,
  message: ClientMessage,
  context: MutationContext,
  now = Date.now(),
  { bounds = true }: { bounds?: boolean } = {},
): void {
  switch (message.type) {
    case "workflow.configure":
    case "column.create":
    case "column.rename":
    case "column.move":
    case "column.delete":
      if (context.canManageColumns !== true) {
        const legacy = typeof context.canManageColumns !== "boolean";
        throw new MutationRefusal(
          "forbidden",
          legacy ? "Reconnect to change board columns." : "Only the board owner or an admin can change columns.",
          legacy ? 1012 : undefined,
        );
      }
      break;
    // Authorship is the socket's identity, never the frame's: nobody posts as, or rewrites, someone else.
    case "comment.create":
      if (message.authorId !== context.actorId) throw new MutationRefusal("forbidden", "Comments are posted as yourself.");
      checkCommentTime(message.createdAt, now);
      break;
    case "comment.update":
    case "comment.delete": {
      const author = sql
        .exec<{ authorId: string }>("SELECT author_id AS authorId FROM comments WHERE id = ?", message.id)
        .toArray()[0]?.authorId;
      const adminDelete = message.type === "comment.delete" && context.isAdmin === true;
      if (author !== undefined && author !== context.actorId && !adminDelete) {
        throw new MutationRefusal("forbidden", "Only the author can change this comment.");
      }
      if (message.type === "comment.update") checkCommentTime(message.updatedAt, now);
      break;
    }
  }
  refuseIfBlocked(sql, touchedCards(sql, message));
  if (bounds) {
    checkBoardDescriptionBytes(sql, message);
    checkBoardRowBounds(sql, message);
    if (message.type === "comment.create") checkCardCommentBound(sql, message);
  }
  if (
    message.type === "attachment.delete" &&
    context.boardId === null &&
    sql.exec<{ id: string }>(
      `SELECT cards.id FROM attachments
         JOIN cards ON cards.id = attachments.card_id
        WHERE attachments.id = ? AND cards.archived_at IS NULL`,
      message.id,
    ).toArray().length > 0
  ) {
    throw new MutationRefusal("forbidden", "Reconnect to delete attachments.", 1012);
  }
}
