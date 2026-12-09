import { generateNKeysBetween } from "fractional-indexing";
import {
  byPosition,
  familyCompletionRows,
  REBALANCE_KEY_LENGTH,
  REBALANCE_MAX_POSITIONS,
  stripControlCharacters,
  type ArchivedCard,
  type Card,
  type ClientMessage,
  type Column,
  type PositionsRebalanced,
} from "@foxban/shared";
import { SAMPLE_PEOPLE, SAMPLE_YOU } from "@foxban/shared/sample-board";
import type { BoardState } from "../lib/apply-mutation";
import type { DemoBoard } from "./storage";

/** The title a card or its history gives a column that no longer exists, as the BoardDO does. */
export const DELETED_COLUMN_TITLE = "(deleted column)";

/**
 * What the BoardDO's write of one message sends besides its echo (`ApplyResult` in apps/api/src/board-mutations.ts):
 * the demo writes nothing itself, the client's own reducers apply the echo and these frames.
 */
type Accepted = {
  archivedCards?: ArchivedCard[];
  purgedCardIds?: string[];
  numberedCard?: { id: string; taskNumber: number };
  restoredCard?: { id: string; description: string };
  /** An idempotent retry of a creation that already landed: it writes nothing, so no key is rebalanced. */
  replay?: boolean;
};

/** A refusal's message, as the BoardDO words it, or what the accepted message sends. */
type Ruling = { refused: string } | Accepted;

const ACCEPTED: Accepted = {};
const refused = (message: string): Ruling => ({ refused: message });
/** `message` when `condition` holds. Chained with `??`, the first refusal wins, in the order the BoardDO checks them. */
const refuseIf = (condition: boolean, message: string): Ruling | null => (condition ? refused(message) : null);

// The BoardDO's own wording, so the client shows what it would show against an instance.
/** The socket's answer to a create whose id is taken (SQLite's UNIQUE failure on the server). */
const ALREADY_EXISTS = "That item already exists.";
const NOT_A_MEMBER = "Assignee is not a board member.";
const NO_DESTINATION = "destination column does not exist";

/** The demo board's members: You and the two teammates. */
const isMember = (userId: string) => SAMPLE_PEOPLE.some((person) => person.id === userId);
const hasColumn = (state: BoardState, columnId: string) => state.columns.some((column) => column.id === columnId);
/** A card is done exactly when it sits in the completed column. */
const isCompleted = (state: BoardState, columnId: string) =>
  state.columns.some((column) => column.id === columnId && column.completed === true);
const activeCard = (state: BoardState, cardId: string) => state.cards.find((card) => card.id === cardId);
const archivedCard = (state: BoardState, cardId: string) => state.archivedCards.find((card) => card.id === cardId);
/** Active or archived: an id the board has used. */
const anyCard = (state: BoardState, cardId: string) =>
  activeCard(state, cardId) !== undefined || archivedCard(state, cardId) !== undefined;
/** The card a child row belongs to; a missing row belongs to none. */
const ownerOf = (rows: readonly { id: string; cardId: string }[], id: string) =>
  rows.filter((row) => row.id === id).map((row) => row.cardId);

const taken = (rows: readonly { id: string }[], id: string) => rows.some((row) => row.id === id);

/** The gate's fence: a message that changes an archived card's own content is refused (`refuseIfBlocked`). */
function readOnly(state: BoardState, ...cardIds: string[]): Ruling | null {
  return cardIds.some((cardId) => archivedCard(state, cardId)) ? refused("archived cards are read-only") : null;
}

/** A row added to a card: the gate refuses an archived card, the write a missing one (no foreign key refuses an orphan). */
function addsTo(state: BoardState, cardId: string): Ruling | null {
  return readOnly(state, cardId) ?? refuseIf(!activeCard(state, cardId), "card is unavailable");
}

/** The card as archiving leaves it: its completion frozen as its column had it, stamped with the column's title. */
function archive(card: Card, column: Column | undefined, now: number): ArchivedCard {
  return {
    ...card,
    subtaskDone: column?.completed === true,
    archivedAt: now,
    archivedColumnTitle: column?.title ?? DELETED_COLUMN_TITLE,
  };
}

/**
 * The demo's mutation gate and write rules, mirroring apps/api/src/mutation-gate.ts and the `apply` of
 * apps/api/src/board-mutations.ts over the stored board instead of SQL. Exhaustive over the protocol's client
 * messages: a new message type fails the typecheck here until the demo decides what it does.
 */
export function ruleOn(board: DemoBoard, msg: ClientMessage, now: number): Ruling {
  const { state } = board;
  switch (msg.type) {
    // You manage the demo board, so column changes pass the gate's manager check.
    case "workflow.configure":
      return (
        refuseIf(
          (state.columns.find((column) => column.starting)?.id ?? null) !== msg.expectedStartingColumnId ||
            (state.columns.find((column) => column.completed)?.id ?? null) !== msg.expectedCompletedColumnId,
          "Workflow changed. Review the configuration again.",
        ) ??
        refuseIf(
          msg.startingColumnId === msg.completedColumnId ||
            !hasColumn(state, msg.startingColumnId) ||
            !hasColumn(state, msg.completedColumnId),
          "Choose distinct existing starting and completed columns.",
        ) ??
        ACCEPTED
      );
    case "column.create":
      return refuseIf(hasColumn(state, msg.id), ALREADY_EXISTS) ?? ACCEPTED;
    case "column.rename":
    case "column.move":
      // A change to a row that is gone matches nothing: an accepted no-op, here and below.
      return ACCEPTED;
    case "column.delete": {
      const column = state.columns.find((candidate) => candidate.id === msg.id);
      return (
        // Roles an admin chose need replacements first; automatic ones follow the board's ends.
        refuseIf(
          state.workflowRolesExplicit && (column?.starting === true || column?.completed === true),
          "Choose replacement workflow columns before deleting this column.",
        ) ?? {
          archivedCards: state.cards
            .filter((card) => card.columnId === msg.id)
            .map((card) => archive(card, column, now)),
        }
      );
    }
    case "card.finish": {
      // Accepted only against the family the visitor reviewed (`checkFinish`).
      const parent = activeCard(state, msg.id);
      const family = familyCompletionRows(state.cards, state.relations, msg.id);
      const open = family
        .filter((card) => !isCompleted(state, card.columnId))
        .map((card) => card.id)
        .sort();
      const childIds = msg.children.map((child) => child.id).sort();
      return (
        readOnly(state, msg.id, ...childIds) ??
        refuseIf(!isCompleted(state, msg.columnId), "Completed status changed. Review the move again.") ??
        refuseIf(
          parent?.columnId !== msg.expectedParentColumnId || parent.position !== msg.expectedParentPosition,
          "Parent changed. Review the move again.",
        ) ??
        refuseIf(
          JSON.stringify(family) !== JSON.stringify([...msg.expectedFamily].sort((a, b) => a.id.localeCompare(b.id))),
          "Subtasks changed. Review the completion choices again.",
        ) ??
        // Every open subtask goes along, or none does.
        refuseIf(
          new Set(childIds).size !== childIds.length ||
            JSON.stringify(childIds) !== JSON.stringify(msg.scope === "family" ? open : []),
          "Review every unfinished subtask before finishing the family.",
        ) ??
        ACCEPTED
      );
    }
    case "card.create":
      return (
        refuseIf(msg.assigneeId != null && !isMember(msg.assigneeId), NOT_A_MEMBER) ??
        refuseIf(!hasColumn(state, msg.columnId), NO_DESTINATION) ??
        refuseIf(anyCard(state, msg.id), ALREADY_EXISTS) ?? {
          numberedCard: { id: msg.id, taskNumber: board.nextTaskNumber },
        }
      );
    case "card.update":
    case "card.prioritize":
    case "card.schedule":
      return readOnly(state, msg.id) ?? ACCEPTED;
    case "card.move":
      return (
        readOnly(state, msg.id) ??
        refuseIf(activeCard(state, msg.id) !== undefined && !hasColumn(state, msg.columnId), NO_DESTINATION) ??
        ACCEPTED
      );
    case "card.assign":
      return (
        readOnly(state, msg.id) ??
        refuseIf(msg.assigneeId !== null && !isMember(msg.assigneeId), NOT_A_MEMBER) ??
        ACCEPTED
      );
    case "card.retype":
      return (
        readOnly(state, msg.id) ??
        refuseIf(activeCard(state, msg.id)?.taskType === "subtask", "Subtask type cannot be changed.") ??
        ACCEPTED
      );
    case "card.delete": {
      // Archive is per card: a parent's subtasks stay where they are, and the links stay for a restore.
      const card = activeCard(state, msg.id);
      if (!card) return readOnly(state, msg.id) ?? ACCEPTED;
      return {
        archivedCards: [
          archive(
            card,
            state.columns.find((column) => column.id === card.columnId),
            now,
          ),
        ],
      };
    }
    case "card.purge":
      // An active or missing card is never purged: a stale archive view cannot destroy live data.
      return archivedCard(state, msg.id) ? { purgedCardIds: [msg.id] } : ACCEPTED;
    case "card.restore": {
      const card = archivedCard(state, msg.id);
      if (!card || !hasColumn(state, msg.columnId))
        return refused("archived card or destination column no longer exists");
      return { restoredCard: { id: card.id, description: card.description } };
    }
    case "checklist.create":
      return addsTo(state, msg.cardId) ?? refuseIf(taken(state.checklistItems, msg.id), ALREADY_EXISTS) ?? ACCEPTED;
    case "checklist.update":
    case "checklist.delete":
      return readOnly(state, ...ownerOf(state.checklistItems, msg.id)) ?? ACCEPTED;
    // Authorship is the visitor's, never the frame's: nobody posts as, or rewrites, a teammate.
    case "comment.create": {
      const parent =
        msg.parentCommentId === null ? undefined : state.comments.find((comment) => comment.id === msg.parentCommentId);
      return (
        refuseIf(msg.authorId !== SAMPLE_YOU.id, "Comments are posted as yourself.") ??
        addsTo(state, msg.cardId) ??
        // A reply answers a root comment of the same card: threads are one level.
        refuseIf(
          msg.parentCommentId !== null && (parent?.cardId !== msg.cardId || parent.parentCommentId !== null),
          "Reply target is unavailable.",
        ) ??
        // Strictly later, so (createdAt, id) order always puts a reply after its parent.
        refuseIf(
          parent !== undefined && msg.createdAt <= parent.createdAt,
          "Reply must be newer than the comment it answers. Check your device clock.",
        ) ??
        refuseIf(taken(state.comments, msg.id), ALREADY_EXISTS) ??
        ACCEPTED
      );
    }
    case "comment.update":
    case "comment.delete": {
      const comment = state.comments.find((candidate) => candidate.id === msg.id);
      return (
        refuseIf(
          comment !== undefined && comment.authorId !== SAMPLE_YOU.id,
          "Only the author can change this comment.",
        ) ??
        readOnly(state, ...ownerOf(state.comments, msg.id)) ??
        // Peers route the frame by the card it names.
        refuseIf(comment !== undefined && comment.cardId !== msg.cardId, "Comment is not on that card.") ??
        // A delete always takes one active comment away, so peers can count by it.
        refuseIf(
          msg.type === "comment.delete" && (comment === undefined || comment.deleted),
          "Comment is already deleted.",
        ) ??
        ACCEPTED
      );
    }
    case "subtask.create": {
      const parent = activeCard(state, msg.parentCardId);
      if (!parent) return refused("Parent task is unavailable.");
      // Families are one level.
      if (parent.taskType === "subtask") return refused("Subtasks cannot have subtasks.");
      const child = activeCard(state, msg.id) ?? archivedCard(state, msg.id);
      const relation = state.relations.find((candidate) => candidate.id === msg.relationId);
      if (child || relation) {
        // A deliberate retry repeats the whole creation: the same child, title, parent and link, and no other parent.
        const otherParent = state.relations.some(
          (other) => other.kind === "subtask" && other.targetCardId === msg.id && other.id !== msg.relationId,
        );
        const sameCreation =
          child?.title === msg.title &&
          relation?.kind === "subtask" &&
          relation.sourceCardId === msg.parentCardId &&
          relation.targetCardId === msg.id &&
          !otherParent;
        if (!child || !sameCreation) return refused("Subtask identity is already in use.");
        return { numberedCard: { id: msg.id, taskNumber: child.taskNumber }, replay: true };
      }
      if (msg.checklistItemId !== undefined) {
        const item = state.checklistItems.find((candidate) => candidate.id === msg.checklistItemId);
        if (item?.cardId !== msg.parentCardId) return refused("Checklist item is unavailable.");
        // The client strips control characters from what it sends, so a stored item holding one still converts.
        if (stripControlCharacters(item.text) !== msg.title)
          return refused("Checklist item changed. Try converting it again.");
      }
      return { numberedCard: { id: msg.id, taskNumber: board.nextTaskNumber } };
    }
    case "relation.create": {
      const subtaskLinks = state.relations.filter((relation) => relation.kind === "subtask");
      const ends = [msg.sourceCardId, msg.targetCardId];
      return (
        readOnly(state, ...ends) ??
        // A subtask link joins two live cards, from a parent that is no subtask to a card that has no parent and no children.
        refuseIf(
          msg.kind === "subtask" &&
            (!activeCard(state, msg.sourceCardId) ||
              !activeCard(state, msg.targetCardId) ||
              activeCard(state, msg.sourceCardId)?.taskType === "subtask" ||
              msg.sourceCardId === msg.targetCardId ||
              subtaskLinks.some(
                (relation) => relation.sourceCardId === msg.targetCardId || relation.targetCardId === msg.targetCardId,
              )),
          "Invalid subtask hierarchy.",
        ) ??
        refuseIf(msg.sourceCardId === msg.targetCardId, "a card cannot be linked to itself") ??
        refuseIf(!ends.every((cardId) => activeCard(state, cardId)), "card is unavailable") ??
        // The same kind between the same two cards, either way round.
        refuseIf(
          state.relations.some(
            (relation) =>
              relation.kind === msg.kind &&
              ((relation.sourceCardId === msg.sourceCardId && relation.targetCardId === msg.targetCardId) ||
                (relation.sourceCardId === msg.targetCardId && relation.targetCardId === msg.sourceCardId)),
          ),
          "These cards are already linked.",
        ) ??
        refuseIf(taken(state.relations, msg.id), ALREADY_EXISTS) ??
        ACCEPTED
      );
    }
    case "relation.delete":
      // An archived end is not edited by the unlink, so it does not hold the link in place.
      return ACCEPTED;
    case "label.create":
      return refuseIf(taken(state.labels, msg.id), ALREADY_EXISTS) ?? ACCEPTED;
    case "label.update":
    case "label.delete":
      return ACCEPTED;
    case "label.assign":
      return (
        addsTo(state, msg.cardId) ??
        // A label deleted while this was in flight must not leave a join to nothing.
        refuseIf(!taken(state.labels, msg.labelId), "label is unavailable") ??
        refuseIf(taken(state.cardLabels, msg.id), ALREADY_EXISTS) ??
        ACCEPTED
      );
    case "label.unassign":
      return readOnly(state, ...ownerOf(state.cardLabels, msg.id)) ?? ACCEPTED;
    case "attachment.create":
    case "attachment.delete":
      return refused("Attachments are not available in the demo.");
    default:
      return unhandled(msg);
  }
}

/** The rows of the list a message's position keys landed in, the keys it wrote there and the row it wrote; null when it wrote none. */
function keyedList(
  state: BoardState,
  msg: ClientMessage,
): { table: "cards" | "columns"; rows: Positioned[]; written: string[]; id: string } | null {
  const cardsIn = (columnId: string | undefined) => state.cards.filter((card) => card.columnId === columnId);
  switch (msg.type) {
    case "card.create":
    case "card.move":
    case "card.restore":
      return { table: "cards", rows: cardsIn(msg.columnId), written: [msg.position], id: msg.id };
    case "card.finish":
      return {
        table: "cards",
        rows: cardsIn(msg.columnId),
        written: [msg.position, ...msg.children.map((child) => child.position)],
        id: msg.id,
      };
    case "subtask.create":
      // The board chose the column, so the list is the one the new card landed in.
      return {
        table: "cards",
        rows: cardsIn(activeCard(state, msg.id)?.columnId),
        written: [msg.position],
        id: msg.id,
      };
    case "column.create":
    case "column.move":
      return { table: "columns", rows: state.columns, written: [msg.position], id: msg.id };
    default:
      return null;
  }
}

type Positioned = { id: string; position: string };

/**
 * Over the board as `msg` left it (`rebalanceLongKeys` on the server): the new keys of the active cards of the column,
 * or of the columns, that a long key was just written into, evenly spaced in the order they already have. Null when
 * the message wrote no long key. Archived cards keep theirs: a restore brings its own.
 */
export function rebalanceLongKeys(state: BoardState, msg: ClientMessage): PositionsRebalanced | null {
  const list = keyedList(state, msg);
  if (!list?.written.some((key) => key.length > REBALANCE_KEY_LENGTH)) return null;
  const rows = [...list.rows].sort(byPosition);
  // A stale move of a card or column that is gone wrote nothing.
  if (!rows.some((row) => row.id === list.id)) return null;
  // The frame's schema caps its list: one that clients reject is worse than long keys.
  if (rows.length > REBALANCE_MAX_POSITIONS) return null;
  const keys = generateNKeysBetween(null, null, rows.length);
  return {
    type: "positions.rebalanced",
    table: list.table,
    positions: rows.map((row, index) => ({ id: row.id, position: keys[index]! })),
  };
}

/** Reached only when a switch over client message types misses one: `msg` is then not `never`, and the call fails the typecheck. */
export function unhandled(msg: never): never {
  throw new Error(`The demo does not handle ${(msg as ClientMessage).type}.`);
}
