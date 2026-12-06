import { generateKeyBetween } from "fractional-indexing";
import { z } from "zod";

import {
  ATTACHMENT_POLICY,
  attachmentMaxBytes,
  normalizeAttachmentContentType,
} from "./attachment-policy";

/**
 * Board WebSocket protocol. camelCase on the wire (snake_case lives only in SQL).
 *
 * Clients generate entity ids (`crypto.randomUUID()`) and `position` keys
 * (fractional-indexing) themselves; the DO trusts them. Conflicts resolve
 * last-write-wins, which is adequate for two trusted users (ADR 0007).
 */

/**
 * Wire bounds. The DO broadcasts an accepted client frame verbatim, so validation
 * is the only place these strings are ever limited: without bounds one sender
 * could push arbitrarily large payloads into every other socket and into storage.
 */
export const Identifier = z.string().min(1).max(64);
/**
 * An id a client sends: single-byte characters JSON never escapes, so a stored id costs at most its 64 bytes in a
 * snapshot (the board's row budget assumes that). Clients use `crypto.randomUUID()`. Stored rows and the entity
 * schemas keep `Identifier`, so older rows still parse.
 */
export const InboundIdentifier = Identifier.regex(/^[A-Za-z0-9_.:-]+$/, "invalid id");
/**
 * A client-sent fractional-indexing key. The library throws on malformed keys and does not check the characters after the first two ("a0~" would sort after the keys generated beside it), so a bad one stored once would break every later insert next to it.
 * The keys after and before it must fit the 64 characters too: the board appends and prepends on its own (a transfer import, an MCP move), and the one key past "z"×64 (or before "A" + "0"×62 + "1") is 65 characters, which no client parses.
 */
export const Position = Identifier.regex(/^[0-9A-Za-z]+$/, "invalid position key").refine((key) => {
  try {
    return generateKeyBetween(key, null).length <= 64 && generateKeyBetween(null, key).length <= 64;
  } catch {
    return false;
  }
}, "invalid position key");
export const Title = z.string().max(200);
export const DESCRIPTION_MAX_BYTES = 100_000;
/**
 * Advanced whenever an accepted frame or entity changes meaning. Version 4
 * made `subtask` a distinct immutable type and forbade nesting. Version 5 makes
 * parent deletion archive its complete active subtask family, so older clients
 * that remove only the parent cannot remain connected. Version 6 lets
 * `card.create` carry its initial type, priority and assignee. Version 7 adds
 * authorization generations and workspace invalidation frames. Version 8 adds
 * owner-reviewed independent subtasks and explicit starting/completed columns.
 * Version 9 adds guarded atomic family completion. Version 10 removes the
 * inherited subtask mode: `workflow.configure` only sets roles and
 * `subtask.complete` is gone, and the snapshot says whether the workflow roles
 * are explicit. Version 11 drops `activities` from the snapshot (ADR 0073).
 * Version 12 adds the `positions.rebalanced` frame (ADR 0076).
 * Version 13 swaps the snapshot's `comments` for per-card `commentCounts` and
 * makes `comment.update` / `comment.delete` name their card (ADR 0078).
 * Version 14 sends the snapshot's archived cards without their descriptions and
 * adds the `card.restored` frame that brings a restored card's back (ADR 0089).
 * Version 15 adds the `card.imported` frame, sent in place of a snapshot after a transfer import.
 */
export const REALTIME_PROTOCOL_VERSION = "15";
/**
 * Close code of a realtime socket (board or presence) whose session was revoked, by sign-out or by a
 * password change from another session (ADR 0082). A close code, not a frame, so it needs no version bump.
 * The client must not reconnect: it leaves like a sign-out.
 */
export const SESSION_REVOKED_CLOSE = 4011;
export const TRANSFER_TERMINAL_CODE = "transfer_terminal" as const;
export type TransferTerminalCode = typeof TRANSFER_TERMINAL_CODE;

/**
 * Computes the exact UTF-8 byte length of a string without allocations.
 * Invariant: matches TextEncoder.encode(value).byteLength semantics, including
 * UTF-16 surrogate pairs (+4 bytes, consuming both units) and isolated
 * surrogates (+3 bytes replacement character U+FFFD per code unit).
 */
export function descriptionByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}
export const Description = z.string().refine(
  (value) => descriptionByteLength(value) <= DESCRIPTION_MAX_BYTES,
  { message: "Description must be 100,000 bytes or fewer." },
);
/**
 * C0 control characters other than tab, newline and carriage return. JSON escapes each as six bytes (`\u0001`), so
 * text full of them would pass every byte bound the board keeps and still make a snapshot several times larger.
 * Refused in what clients send; stored rows and the entity schemas keep accepting them, so older rows still parse.
 */
const CONTROL_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
/** Whether client-sent text is free of the control characters above; the MCP inputs refuse them too. */
export const withoutControlCharacters = (value: string) => !CONTROL_CHARACTER.test(value);
const CONTROL_CHARACTERS = new RegExp(CONTROL_CHARACTER.source, "g");
/** The text with those control characters removed: what a client sends in place of text that holds them. */
export const stripControlCharacters = (value: string) => value.replace(CONTROL_CHARACTERS, "");
export const CONTROL_CHARACTER_MESSAGE = { message: "Text must not contain control characters." };
/** Client-sent text: a `Title` without control characters. */
const InboundTitle = Title.refine(withoutControlCharacters, CONTROL_CHARACTER_MESSAGE);
export const InboundDescription = Description.refine(withoutControlCharacters, CONTROL_CHARACTER_MESSAGE);
/** A comment must have content; `Description` allows empty. */
export const CommentBody = z.string().min(1).max(10_000).refine(withoutControlCharacters, CONTROL_CHARACTER_MESSAGE);
/** A newly created subtask must carry real text; whitespace-only is refused here. */
const NewSubtaskTitle = InboundTitle.refine((value) => value.trim().length > 0, {
  message: "Title must not be blank.",
});

export const TaskNumber = z.number().int().positive();

export const PrioritySchema = z.enum(["highest", "high", "medium", "low", "lowest"]);

export const TaskTypeSchema = z.enum(["epic", "spike", "task", "bug", "subtask"]);

export const LabelColorSchema = z.enum(["red", "orange", "amber", "green", "teal", "blue", "purple", "pink"]);

export const BoardIconSchema = z.enum([
  "square-kanban",
  "fish",
  "shuffle",
  "briefcase",
  "code",
  "flask",
  "rocket",
  "target",
  "book-open",
  "palette",
  "heart",
  "star",
]);
export type BoardIcon = z.infer<typeof BoardIconSchema>;

export const BoardColorSchema = z.enum([
  "amber",
  "orange",
  "rose",
  "purple",
  "blue",
  "teal",
  "green",
  "slate",
]);
export type BoardColor = z.infer<typeof BoardColorSchema>;

export const ColumnSchema = z.object({
  id: Identifier,
  title: Title,
  position: Identifier,
  completed: z.boolean().optional(),
  starting: z.boolean().optional(),
});

export const CardSchema = z.object({
  id: Identifier,
  columnId: Identifier,
  title: Title,
  description: Description,
  position: Identifier,
  taskNumber: TaskNumber,
  assigneeId: Identifier.nullable(),
  priority: PrioritySchema,
  taskType: TaskTypeSchema,
  dueDate: z.iso.date().nullable(),
  /**
   * Whether this active card sits in the board's completed column; always
   * derived, never set on its own. An archived card carries the value it had
   * when it was archived.
   */
  subtaskDone: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const CARD_ARCHIVE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export const ArchivedCardSchema = CardSchema.extend({
  archivedAt: z.number(),
  archivedColumnTitle: Title,
});

/** One checklist row on a card. `position` orders items within their card. */
export const ChecklistItemSchema = z.object({
  id: Identifier,
  cardId: Identifier,
  text: Title,
  done: z.boolean(),
  position: Identifier,
});

/**
 * One uploaded file on a card. The blob lives in R2 under `boardId/id`; this is
 * only its metadata. Display order is array order (no `position`).
 */
export const AttachmentSchema = z
  .object({
    id: Identifier,
    cardId: Identifier,
    fileName: Title,
    contentType: z.string().max(ATTACHMENT_POLICY.contentTypeMaxLength),
    size: z.number().int().min(0).max(ATTACHMENT_POLICY.fileMaxBytes),
  })
  .refine(
    ({ contentType }) => contentType === normalizeAttachmentContentType(contentType),
    {
      message: "attachment content type is not canonical",
      path: ["contentType"],
    },
  )
  .refine(({ contentType, size }) => size <= attachmentMaxBytes(contentType), {
    message: "attachment exceeds declared-type size limit",
    path: ["size"],
  });

/**
 * Legacy comment attribution remains client-authored for wire compatibility.
 * Immutable activity rows are attributed separately from the authenticated
 * socket identity by the BoardDO.
 */
export const CommentSchema = z
  .object({
    id: Identifier,
    cardId: Identifier,
    authorId: Identifier,
    parentCommentId: Identifier.nullable(),
    deleted: z.boolean(),
    body: z.string().max(10_000),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .superRefine((data, ctx) => {
    if (data.deleted) {
      if (data.body !== "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Deleted comment body must be empty",
          path: ["body"],
        });
      }
    } else if (data.body.length < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "String must contain at least 1 character(s)",
        path: ["body"],
      });
    }
  });

export const RelationKindSchema = z.enum(["relates", "blocks", "subtask"]);

export const ActivityDetailSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("card.created") }),
  z.strictObject({
    type: z.literal("card.renamed"),
    before: Title,
    after: Title,
  }),
  z.strictObject({ type: z.literal("description.updated") }),
  z.strictObject({
    type: z.literal("card.moved"),
    fromColumn: Title,
    toColumn: Title,
  }),
  z.strictObject({
    type: z.literal("card.reordered"),
    column: Title,
  }),
  z.strictObject({
    type: z.literal("assignee.changed"),
    beforeId: Identifier.nullable(),
    afterId: Identifier.nullable(),
  }),
  z.strictObject({
    type: z.literal("priority.changed"),
    before: PrioritySchema,
    after: PrioritySchema,
  }),
  z.strictObject({
    type: z.literal("taskType.changed"),
    before: TaskTypeSchema,
    after: TaskTypeSchema,
  }),
  z.strictObject({
    type: z.literal("dueDate.changed"),
    before: z.iso.date().nullable(),
    after: z.iso.date().nullable(),
  }),
  z.strictObject({ type: z.literal("label.added"), label: Title }),
  z.strictObject({ type: z.literal("label.removed"), label: Title }),
  z.strictObject({ type: z.literal("checklist.added"), item: Title }),
  z.strictObject({
    type: z.literal("checklist.renamed"),
    before: Title,
    after: Title,
  }),
  z.strictObject({ type: z.literal("checklist.completed"), item: Title }),
  z.strictObject({ type: z.literal("checklist.reopened"), item: Title }),
  z.strictObject({ type: z.literal("checklist.deleted"), item: Title }),
  z.strictObject({ type: z.literal("attachment.added"), fileName: Title }),
  z.strictObject({ type: z.literal("attachment.deleted"), fileName: Title }),
  z.strictObject({
    type: z.literal("relation.added"),
    relationKind: RelationKindSchema,
    side: z.enum(["source", "target"]),
    otherCardTitle: Title,
  }),
  z.strictObject({
    type: z.literal("relation.removed"),
    relationKind: RelationKindSchema,
    side: z.enum(["source", "target"]),
    otherCardTitle: Title,
  }),
  z.strictObject({ type: z.literal("comment.edited") }),
  z.strictObject({ type: z.literal("comment.deleted") }),
  z.strictObject({ type: z.literal("subtask.completed") }),
  z.strictObject({ type: z.literal("subtask.reopened") }),
]);

export const ActivitySchema = z.strictObject({
  id: Identifier,
  cardId: Identifier,
  actorId: Identifier,
  sequence: z.number().int().positive(),
  createdAt: z.number(),
  detail: ActivityDetailSchema,
});

/** A link between two cards of the same board. `relates` is symmetric —
 * direction is cosmetic. `blocks` reads as "source blocks target"; the
 * target renders it as "blocked by". `subtask` reads "source is the parent of
 * target"; created only by checklist-item conversion, never by the link
 * composer. Unordered (no `position`). */
export const CardRelationSchema = z.object({
  id: Identifier,
  sourceCardId: Identifier,
  targetCardId: Identifier,
  kind: RelationKindSchema,
});

/** A board-scoped label definition. Cards reference it through CardLabel join rows. */
export const LabelSchema = z.object({ id: Identifier, name: Title, color: LabelColorSchema });

/** One label on one card. Carries its own id so unassign stays `WHERE id = ?`. Unordered. */
export const CardLabelSchema = z.object({ id: Identifier, cardId: Identifier, labelId: Identifier });

/**
 * Client -> server. `mutationId` is a client-generated uuid: the sender sees its
 * own mutation come back in the broadcast and reconciles by that id.
 *
 * Every shape is strict: an accepted frame is rebroadcast byte-for-byte, so
 * unknown keys would otherwise be relayed unvalidated to every other client.
 */
const clientMessages = [
  z.strictObject({
    type: z.literal("card.finish"), mutationId: InboundIdentifier,
    id: InboundIdentifier, columnId: InboundIdentifier, position: Position,
    scope: z.enum(["parent", "family"]),
    expectedParentColumnId: InboundIdentifier, expectedParentPosition: Position,
    expectedFamily: z.array(z.strictObject({ id: InboundIdentifier, parentId: InboundIdentifier, columnId: InboundIdentifier, position: Position })).max(10000),
    children: z.array(z.strictObject({ id: InboundIdentifier, position: Position })).max(10000),
  }),
  z.strictObject({
    type: z.literal("workflow.configure"), mutationId: InboundIdentifier,
    expectedStartingColumnId: InboundIdentifier.nullable(),
    expectedCompletedColumnId: InboundIdentifier.nullable(),
    startingColumnId: InboundIdentifier, completedColumnId: InboundIdentifier,
  }),
  z.strictObject({
    type: z.literal("column.create"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    title: InboundTitle,
    position: Position,
  }),
  z.strictObject({
    type: z.literal("column.rename"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    title: InboundTitle,
  }),
  z.strictObject({
    type: z.literal("column.move"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    position: Position,
  }),
  z.strictObject({
    type: z.literal("column.delete"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
  }),
  /**
   * Creation carries the whole first draft — title, destination and the
   * optional type/priority/assignee — so one accepted frame produces one
   * configured card. Omitted fields keep the defaults every card has always
   * been created with. `subtask` is deliberately not accepted here: a subtask
   * is created by its parent through `subtask.create`.
   */
  z.strictObject({
    type: z.literal("card.create"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    columnId: InboundIdentifier,
    title: InboundTitle,
    position: Position,
    taskType: z.enum(["epic", "spike", "task", "bug"]).optional(),
    priority: PrioritySchema.optional(),
    assigneeId: InboundIdentifier.nullable().optional(),
  }),
  z.strictObject({
    type: z.literal("card.update"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    title: InboundTitle.optional(),
    description: InboundDescription.optional(),
  }),
  z.strictObject({
    type: z.literal("card.move"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    columnId: InboundIdentifier,
    position: Position,
  }),
  z.strictObject({
    type: z.literal("card.delete"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
  }),
  z.strictObject({
    type: z.literal("card.purge"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
  }),
  z.strictObject({
    type: z.literal("card.restore"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    columnId: InboundIdentifier,
    position: Position,
  }),
  // Assignment is its own mutation rather than a `card.update` field: the
  // partial update COALESCEs absent fields, so a null there could not mean
  // "unassign".
  z.strictObject({
    type: z.literal("card.assign"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    assigneeId: InboundIdentifier.nullable(),
  }),
  // Priority follows card.assign, not card.update: it is an instant-send field,
  // not part of the Save-committed title/description draft.
  z.strictObject({
    type: z.literal("card.prioritize"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    priority: PrioritySchema,
  }),
  z.strictObject({
    type: z.literal("card.retype"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    taskType: z.enum(["epic", "spike", "task", "bug"]),
  }),
  // A due date is clearable, so like assignment it cannot ride card.update's
  // COALESCE partial — null must mean "remove the deadline".
  z.strictObject({
    type: z.literal("card.schedule"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    dueDate: z.iso.date().nullable(),
  }),
  /**
   * A subtask is a real card linked to its parent, so its creation writes the
   * child and the parent→child relation in the same transaction: a card the
   * board never linked, or an item deleted without its child, cannot happen.
   * `checklistItemId` makes the same message the checklist conversion, deleting
   * the item; its done value chooses the child's column.
   */
  z.strictObject({
    type: z.literal("subtask.create"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    parentCardId: InboundIdentifier,
    relationId: InboundIdentifier,
    title: NewSubtaskTitle,
    position: Position,
    checklistItemId: InboundIdentifier.optional(),
  }),
  z.strictObject({
    type: z.literal("checklist.create"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    cardId: InboundIdentifier,
    text: InboundTitle,
    position: Position,
  }),
  z.strictObject({
    type: z.literal("checklist.update"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    text: InboundTitle.optional(),
    done: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("checklist.delete"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
  }),
  z
    .strictObject({
      type: z.literal("attachment.create"),
      mutationId: InboundIdentifier,
      id: InboundIdentifier,
      cardId: InboundIdentifier,
      fileName: InboundTitle,
      contentType: z.string().max(ATTACHMENT_POLICY.contentTypeMaxLength),
      size: z.number().int().min(0).max(ATTACHMENT_POLICY.fileMaxBytes),
    })
    .refine(
      ({ contentType }) => contentType === normalizeAttachmentContentType(contentType),
      {
        message: "attachment content type is not canonical",
        path: ["contentType"],
      },
    )
    .refine(({ contentType, size }) => size <= attachmentMaxBytes(contentType), {
      message: "attachment exceeds declared-type size limit",
      path: ["size"],
    }),
  z.strictObject({
    type: z.literal("attachment.delete"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
  }),
  z.strictObject({
    type: z.literal("comment.create"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    cardId: InboundIdentifier,
    authorId: InboundIdentifier,
    parentCommentId: InboundIdentifier.nullable(),
    body: CommentBody,
    /** Whole milliseconds: it is the comments page cursor's first half, which the Worker reads as digits. */
    createdAt: z.number().int(),
  }),
  z.strictObject({
    type: z.literal("comment.update"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    /** Must name the comment's own card: a peer without the card's comments loaded routes the frame by it (ADR 0078). */
    cardId: InboundIdentifier,
    body: CommentBody,
    updatedAt: z.number().int(),
  }),
  z.strictObject({
    type: z.literal("comment.delete"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    /** Must name the comment's own card; peers decrement that card's comment count by it (ADR 0078). */
    cardId: InboundIdentifier,
  }),
  z.strictObject({
    type: z.literal("relation.create"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    sourceCardId: InboundIdentifier,
    targetCardId: InboundIdentifier,
    kind: RelationKindSchema,
  }),
  z.strictObject({
    type: z.literal("relation.delete"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
  }),
  z.strictObject({
    type: z.literal("label.create"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    name: InboundTitle,
    color: LabelColorSchema,
  }),
  z.strictObject({
    type: z.literal("label.update"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    name: InboundTitle.optional(),
    color: LabelColorSchema.optional(),
  }),
  z.strictObject({
    type: z.literal("label.delete"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
  }),
  z.strictObject({
    type: z.literal("label.assign"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
    cardId: InboundIdentifier,
    labelId: InboundIdentifier,
  }),
  z.strictObject({
    type: z.literal("label.unassign"),
    mutationId: InboundIdentifier,
    id: InboundIdentifier,
  }),
] as const;

export const ClientMessageSchema = z.discriminatedUnion("type", clientMessages);

/** Full board state, sent to a socket immediately after accept. Unordered: clients sort by `position`. Card activity and comments are not in it: clients read one card's history (ADR 0073) and comments (ADR 0078) on demand. */
export const SnapshotSchema = z.object({
  type: z.literal("snapshot"),
  /**
   * False while the board's starting and completed columns follow its ends (the
   * leftmost and rightmost column, none below two); true once an admin chose them.
   */
  workflowRolesExplicit: z.boolean(),
  columns: z.array(ColumnSchema),
  cards: z.array(CardSchema),
  /** Archived cards carry an empty `description` here: nothing shows it, and `card.restored` brings it back (ADR 0089). */
  archivedCards: z.array(ArchivedCardSchema),
  checklistItems: z.array(ChecklistItemSchema),
  attachments: z.array(AttachmentSchema),
  /** Active (non-tombstoned) comments per card id; a card with none is absent. */
  commentCounts: z.record(Identifier, z.number().int().positive()),
  relations: z.array(CardRelationSchema),
  labels: z.array(LabelSchema),
  cardLabels: z.array(CardLabelSchema),
});

/** Sender only. `mutationId` is null when the offending message could not be parsed at all. */
export const ErrorSchema = z.object({
  type: z.literal("error"),
  mutationId: z.string().nullable(),
  message: z.string(),
});

export const ActivityRecordedSchema = z.strictObject({
  type: z.literal("activity.recorded"),
  mutationId: Identifier,
  activities: z.array(ActivitySchema).min(1),
});

export const CardsArchivedSchema = z.strictObject({
  type: z.literal("cards.archived"),
  mutationId: Identifier,
  cards: z.array(ArchivedCardSchema).min(1),
});

export const ArchivePurgedSchema = z.strictObject({
  type: z.literal("archive.purged"),
  cardIds: z.array(Identifier).min(1).max(1000),
});
export const CardNumberedSchema = z.strictObject({
  type: z.literal("card.numbered"),
  mutationId: Identifier,
  id: Identifier,
  taskNumber: TaskNumber,
});

/** The most positions one `positions.rebalanced` frame lists; the board skips a rebalance of a longer list rather than send a frame clients reject (ADR 0076). */
export const REBALANCE_MAX_POSITIONS = 10_000;

/**
 * ADR 0076: dropping again and again into one gap lengthens its key until the wire's 64-character bound refuses
 * every further drop there. A mutation that writes a key longer than this has its whole list rewritten with short
 * keys, by the board and by the browser-only demo alike (ADR 0132).
 */
export const REBALANCE_KEY_LENGTH = 40;

/**
 * Server -> client, after the verbatim frame of the mutation that wrote a long key (ADR 0076):
 * the new keys of the cards of one column (`cards`) or of the board's columns (`columns`).
 * Clients set them by id and keep their pending mutations; it is not a snapshot.
 */
export const PositionsRebalancedSchema = z.strictObject({
  type: z.literal("positions.rebalanced"),
  table: z.enum(["cards", "columns"]),
  positions: z.array(z.strictObject({ id: Identifier, position: Position })).min(1).max(REBALANCE_MAX_POSITIONS),
});

/**
 * Server -> client, to every socket after the verbatim `card.restore` frame (ADR 0089): the restored
 * card's description. The snapshot holds archived cards without one, so a client restoring from it
 * cannot rebuild the card on its own.
 */
export const CardRestoredSchema = z.strictObject({
  type: z.literal("card.restored"),
  id: Identifier,
  description: Description,
});

/**
 * Server -> client, to every socket after a card transfer brings a card onto this board: the card, the rows of it
 * the board state holds and the labels its joins name (the import may have created them). In place of a snapshot,
 * which carries the whole board and which a live socket reads as a reconnect. It has no `mutationId`, so it settles nothing.
 */
export const CardImportedSchema = z.strictObject({
  type: z.literal("card.imported"),
  card: CardSchema,
  checklistItems: z.array(ChecklistItemSchema),
  attachments: z.array(AttachmentSchema),
  commentCount: z.number().int().nonnegative(),
  labels: z.array(LabelSchema),
  cardLabels: z.array(CardLabelSchema),
});

const PositiveSafeInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/**
 * A pull request the per-board integration linked to a card by hand. Nothing writes
 * these any more, but a card keeps its row until the Worker adopts it into development info
 * (ADR 0064), so it still travels with the card in a transfer. `revision` is the old link's identity.
 */
export const CardPullRequestAssociationSchema = z.strictObject({
  repositoryId: PositiveSafeInteger,
  number: PositiveSafeInteger,
  revision: z.uuid(),
});

/**
 * Development info (ADR 0064): a pull request a webhook linked to a card. A draft
 * is its own state here; `merged` wins over `closed`. `updatedAt` is GitHub's
 * `updated_at` in epoch milliseconds, the clock that orders writes.
 */
export const DevelopmentPullRequestStateSchema = z.enum(["open", "draft", "merged", "closed"]);

/** Longest PR title or commit message line kept; what GitHub sends past it is cut before it is stored. */
export const DEVELOPMENT_TEXT_MAX = 300;

export const DevelopmentPullRequestSchema = z.strictObject({
  repositoryId: PositiveSafeInteger,
  /** `owner/name` as of the last accepted write. */
  repository: z.string().min(1).max(200),
  number: PositiveSafeInteger,
  title: z.string().max(DEVELOPMENT_TEXT_MAX),
  state: DevelopmentPullRequestStateSchema,
  // Rendered as a link, so only web URLs.
  url: z.url({ protocol: /^https?$/ }).max(2048),
  updatedAt: z.number().int().positive(),
});

/** A branch's latest commit only, no history. `committedAt` is the commit's own time in epoch ms. */
export const DevelopmentBranchSchema = z.strictObject({
  repositoryId: PositiveSafeInteger,
  /** `owner/name` as of the last accepted write. */
  repository: z.string().min(1).max(200),
  name: z.string().min(1).max(255),
  // Rendered as a link, so only web URLs.
  url: z.url({ protocol: /^https?$/ }).max(2048),
  sha: z.string().regex(/^[0-9a-f]{40,64}$/),
  /** The commit message's first line. */
  message: z.string().max(DEVELOPMENT_TEXT_MAX),
  committedAt: z.number().int().nonnegative(),
});

/** What a card's Development section reads. Link changes announce themselves with a card-scope `github.invalidated` hint. */
export const CardDevelopmentSchema = z.strictObject({
  pullRequests: z.array(DevelopmentPullRequestSchema),
  branches: z.array(DevelopmentBranchSchema),
});

/** What the card fronts read: the pull requests of each card that has any, in one answer per board. */
export const BoardDevelopmentSchema = z.strictObject({
  cards: z.array(z.strictObject({ cardId: Identifier, pullRequests: z.array(DevelopmentPullRequestSchema).min(1) })),
});

/**
 * Server -> client: a card's development info changed (ADR 0064). A hint, never data and never
 * client-writable: the client answers it with an authoritative read. `revision` is always null
 * now; it stays so older clients, which parse it, keep working (ADR 0045).
 */
export const GithubInvalidatedSchema = z.strictObject({
  type: z.literal("github.invalidated"),
  scope: z.literal("card"),
  cardId: Identifier,
  revision: Identifier.nullable(),
});

/**
 * Server -> client: the snapshot, errors, and every applied client mutation
 * forwarded verbatim to all sockets (sender included).
 */
export const ServerMessageSchema = z.discriminatedUnion("type", [
  SnapshotSchema,
  ErrorSchema,
  ActivityRecordedSchema,
  CardsArchivedSchema,
  ArchivePurgedSchema,
  CardNumberedSchema,
  CardRestoredSchema,
  CardImportedSchema,
  PositionsRebalancedSchema,
  GithubInvalidatedSchema,
  ...clientMessages,
]);

export type Column = z.infer<typeof ColumnSchema>;
export type Activity = z.infer<typeof ActivitySchema>;
export type ActivityDetail = z.infer<typeof ActivityDetailSchema>;
export type Card = z.infer<typeof CardSchema>;
export type ArchivedCard = z.infer<typeof ArchivedCardSchema>;
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;
export type Attachment = z.infer<typeof AttachmentSchema>;
export type Comment = z.infer<typeof CommentSchema>;
export type CardRelation = z.infer<typeof CardRelationSchema>;
export type Label = z.infer<typeof LabelSchema>;
export type CardLabel = z.infer<typeof CardLabelSchema>;
export type LabelColor = z.infer<typeof LabelColorSchema>;
export type RelationKind = z.infer<typeof RelationKindSchema>;
export type Priority = z.infer<typeof PrioritySchema>;
export type TaskType = z.infer<typeof TaskTypeSchema>;
export type ClientMessage = z.infer<typeof ClientMessageSchema>;
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
export type Snapshot = z.infer<typeof SnapshotSchema>;
export type PositionsRebalanced = z.infer<typeof PositionsRebalancedSchema>;
export type CardRestored = z.infer<typeof CardRestoredSchema>;
export type CardImported = z.infer<typeof CardImportedSchema>;
export type BoardDevelopment = z.infer<typeof BoardDevelopmentSchema>;
export type DevelopmentBranch = z.infer<typeof DevelopmentBranchSchema>;
export type DevelopmentPullRequest = z.infer<typeof DevelopmentPullRequestSchema>;
export type CardDevelopment = z.infer<typeof CardDevelopmentSchema>;
