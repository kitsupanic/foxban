import type { Activity, ActivityDetail, ClientMessage } from "@foxban/shared";
import { SAMPLE_YOU } from "@foxban/shared/sample-board";
import type { BoardState } from "../lib/apply-mutation";
import { DELETED_COLUMN_TITLE, unhandled } from "./board-mutations";

/**
 * How many history entries the demo keeps per card: the oldest go first (ADR 0132), except the few its creator and
 * assignees are read from. One page of the activity route.
 */
export const HISTORY_PER_CARD = 100;

type Draft = { cardId: string; detail: ActivityDetail };

const DELETED_CARD_TITLE = "(deleted card)";

/**
 * Which client messages record each activity kind, as `activityDrafts` in apps/api/src/activity.ts records them.
 * Typed over every shared kind, so a new kind fails the typecheck here until the demo decides what records it.
 * The demo refuses attachments, and no message records a subtask's completion, so those kinds never appear in it.
 */
export const RECORDED_BY = {
  "card.created": ["card.create", "subtask.create"],
  "card.renamed": ["card.update"],
  "description.updated": ["card.update"],
  "card.moved": ["card.move", "card.finish"],
  "card.reordered": ["card.move", "card.finish"],
  "assignee.changed": ["card.assign"],
  "priority.changed": ["card.prioritize"],
  "taskType.changed": ["card.retype"],
  "dueDate.changed": ["card.schedule"],
  "label.added": ["label.assign"],
  "label.removed": ["label.unassign", "label.delete"],
  "checklist.added": ["checklist.create"],
  "checklist.renamed": ["checklist.update"],
  "checklist.completed": ["checklist.update"],
  "checklist.reopened": ["checklist.update"],
  "checklist.deleted": ["checklist.delete", "subtask.create"],
  "attachment.added": ["attachment.create"],
  "attachment.deleted": ["attachment.delete"],
  "relation.added": ["relation.create", "subtask.create"],
  "relation.removed": ["relation.delete"],
  "comment.edited": ["comment.update"],
  "comment.deleted": ["comment.delete"],
  "subtask.completed": [],
  "subtask.reopened": [],
} satisfies { [Kind in ActivityDetail["type"]]: readonly ClientMessage["type"][] };

/** A card row as the server's `cards` table holds it: active or archived. */
const cardRow = (state: BoardState, cardId: string) => state.cards.find((card) => card.id === cardId) ?? state.archivedCards.find((card) => card.id === cardId);
const columnTitle = (state: BoardState, columnId: string) => state.columns.find((column) => column.id === columnId)?.title ?? DELETED_COLUMN_TITLE;

/**
 * The history `msg` records, derived from the board before it (`state`) as the BoardDO derives it. Exhaustive over the
 * protocol's client messages: a new message type fails the typecheck here until the demo decides what it records.
 */
export function historyDrafts(state: BoardState, msg: ClientMessage): Draft[] {
  switch (msg.type) {
    case "card.finish":
      return [{ id: msg.id, position: msg.position }, ...msg.children].flatMap((move) =>
        historyDrafts(state, { type: "card.move", mutationId: msg.mutationId, id: move.id, columnId: msg.columnId, position: move.position }),
      );
    case "workflow.configure":
    case "column.create":
    case "column.rename":
    case "column.move":
    case "column.delete":
    case "card.delete":
    case "card.purge":
    case "card.restore":
    case "comment.create":
    case "label.create":
    case "label.update":
      return [];
    case "card.create":
      return [{ cardId: msg.id, detail: { type: "card.created" } }];
    case "card.update": {
      const card = cardRow(state, msg.id);
      if (!card) return [];
      const drafts: Draft[] = [];
      if (msg.title !== undefined && msg.title !== card.title) drafts.push({ cardId: msg.id, detail: { type: "card.renamed", before: card.title, after: msg.title } });
      if (msg.description !== undefined && msg.description !== card.description) drafts.push({ cardId: msg.id, detail: { type: "description.updated" } });
      return drafts;
    }
    case "card.move": {
      const card = cardRow(state, msg.id);
      if (!card) return [];
      if (msg.columnId !== card.columnId) {
        return [{ cardId: msg.id, detail: { type: "card.moved", fromColumn: columnTitle(state, card.columnId), toColumn: columnTitle(state, msg.columnId) } }];
      }
      if (msg.position !== card.position) return [{ cardId: msg.id, detail: { type: "card.reordered", column: columnTitle(state, card.columnId) } }];
      return [];
    }
    case "card.assign": {
      const card = cardRow(state, msg.id);
      if (!card || card.assigneeId === msg.assigneeId) return [];
      return [{ cardId: msg.id, detail: { type: "assignee.changed", beforeId: card.assigneeId, afterId: msg.assigneeId } }];
    }
    case "card.prioritize": {
      const card = cardRow(state, msg.id);
      if (!card || card.priority === msg.priority) return [];
      return [{ cardId: msg.id, detail: { type: "priority.changed", before: card.priority, after: msg.priority } }];
    }
    case "card.retype": {
      const card = cardRow(state, msg.id);
      if (!card || card.taskType === msg.taskType) return [];
      return [{ cardId: msg.id, detail: { type: "taskType.changed", before: card.taskType, after: msg.taskType } }];
    }
    case "card.schedule": {
      const card = cardRow(state, msg.id);
      if (!card || card.dueDate === msg.dueDate) return [];
      return [{ cardId: msg.id, detail: { type: "dueDate.changed", before: card.dueDate, after: msg.dueDate } }];
    }
    case "checklist.create":
      return [{ cardId: msg.cardId, detail: { type: "checklist.added", item: msg.text } }];
    case "checklist.update": {
      const item = state.checklistItems.find((candidate) => candidate.id === msg.id);
      if (!item) return [];
      const drafts: Draft[] = [];
      if (msg.text !== undefined && msg.text !== item.text) drafts.push({ cardId: item.cardId, detail: { type: "checklist.renamed", before: item.text, after: msg.text } });
      if (msg.done !== undefined && msg.done !== item.done) {
        // The item as this message leaves it: a rename and a tick in one message name the item by its new text.
        drafts.push({ cardId: item.cardId, detail: { type: msg.done ? "checklist.completed" : "checklist.reopened", item: msg.text ?? item.text } });
      }
      return drafts;
    }
    case "checklist.delete": {
      const item = state.checklistItems.find((candidate) => candidate.id === msg.id);
      return item ? [{ cardId: item.cardId, detail: { type: "checklist.deleted", item: item.text } }] : [];
    }
    case "attachment.create":
      return [{ cardId: msg.cardId, detail: { type: "attachment.added", fileName: msg.fileName } }];
    case "attachment.delete": {
      const attachment = state.attachments.find((candidate) => candidate.id === msg.id);
      return attachment ? [{ cardId: attachment.cardId, detail: { type: "attachment.deleted", fileName: attachment.fileName } }] : [];
    }
    case "label.assign": {
      const label = state.labels.find((candidate) => candidate.id === msg.labelId);
      // A second join of the same label to the same card adds nothing a reader sees.
      if (!label || state.cardLabels.some((join) => join.cardId === msg.cardId && join.labelId === msg.labelId)) return [];
      return [{ cardId: msg.cardId, detail: { type: "label.added", label: label.name } }];
    }
    case "label.unassign": {
      const join = state.cardLabels.find((candidate) => candidate.id === msg.id);
      const label = join && state.labels.find((candidate) => candidate.id === join.labelId);
      if (!join || !label || !cardRow(state, join.cardId)) return [];
      // Taking off one of two joins of the same label leaves the label on the card.
      if (state.cardLabels.filter((other) => other.cardId === join.cardId && other.labelId === join.labelId).length !== 1) return [];
      return [{ cardId: join.cardId, detail: { type: "label.removed", label: label.name } }];
    }
    case "label.delete": {
      const label = state.labels.find((candidate) => candidate.id === msg.id);
      if (!label) return [];
      const cardIds = new Set(state.cardLabels.filter((join) => join.labelId === msg.id && cardRow(state, join.cardId)).map((join) => join.cardId));
      return [...cardIds].sort().map((cardId) => ({ cardId, detail: { type: "label.removed", label: label.name } }));
    }
    case "subtask.create": {
      const parent = cardRow(state, msg.parentCardId);
      if (!parent) return [];
      const drafts: Draft[] = [{ cardId: msg.id, detail: { type: "card.created" } }];
      // Conversion keeps its own history on the parent: the item it absorbed.
      const item = msg.checklistItemId === undefined ? undefined : state.checklistItems.find((candidate) => candidate.id === msg.checklistItemId);
      if (item) drafts.push({ cardId: msg.parentCardId, detail: { type: "checklist.deleted", item: item.text } });
      drafts.push({ cardId: msg.parentCardId, detail: { type: "relation.added", relationKind: "subtask", side: "source", otherCardTitle: msg.title } });
      drafts.push({ cardId: msg.id, detail: { type: "relation.added", relationKind: "subtask", side: "target", otherCardTitle: parent.title } });
      return drafts;
    }
    case "relation.create": {
      const source = cardRow(state, msg.sourceCardId);
      const target = cardRow(state, msg.targetCardId);
      if (!source || !target) return [];
      return [
        { cardId: msg.sourceCardId, detail: { type: "relation.added", relationKind: msg.kind, side: "source", otherCardTitle: target.title } },
        { cardId: msg.targetCardId, detail: { type: "relation.added", relationKind: msg.kind, side: "target", otherCardTitle: source.title } },
      ];
    }
    case "relation.delete": {
      const relation = state.relations.find((candidate) => candidate.id === msg.id);
      if (!relation) return [];
      const source = cardRow(state, relation.sourceCardId);
      const target = cardRow(state, relation.targetCardId);
      const removed = (side: "source" | "target", otherCardTitle: string): Draft => ({
        cardId: side === "source" ? relation.sourceCardId : relation.targetCardId,
        detail: { type: "relation.removed", relationKind: relation.kind, side, otherCardTitle },
      });
      return [...(source ? [removed("source", target?.title ?? DELETED_CARD_TITLE)] : []), ...(target ? [removed("target", source?.title ?? DELETED_CARD_TITLE)] : [])];
    }
    case "comment.update":
    case "comment.delete": {
      // A deleted comment is a tombstone: an edit or a second delete that lost to the first changes nothing.
      const comment = state.comments.find((candidate) => candidate.id === msg.id && !candidate.deleted);
      if (!comment) return [];
      // An edit that keeps the body (an unverified save's retry) changes nothing.
      if (msg.type === "comment.update" && msg.body === comment.body) return [];
      return [{ cardId: comment.cardId, detail: { type: msg.type === "comment.update" ? "comment.edited" : "comment.deleted" } }];
    }
    default:
      return unhandled(msg);
  }
}

/**
 * `history` with `drafts` recorded as You at `now`, numbered after its last entry, keeping each card's newest
 * `HISTORY_PER_CARD` and the entries its creator and assignees are read from; and the recorded entries, for the
 * `activity.recorded` frame.
 */
export function recordHistory(history: readonly Activity[], drafts: readonly Draft[], now: number): { history: Activity[]; recorded: Activity[] } {
  let sequence = history.at(-1)?.sequence ?? 0;
  const recorded = drafts.map((draft): Activity => ({ id: crypto.randomUUID(), cardId: draft.cardId, actorId: SAMPLE_YOU.id, sequence: ++sequence, createdAt: now, detail: draft.detail }));
  const all = [...history, ...recorded];
  const contributors = contributorEntries(all);
  // Newest first, each card keeps the entries it has room for.
  const kept = new Map<string, number>();
  const capped = all.reverse().filter((activity) => {
    const count = (kept.get(activity.cardId) ?? 0) + 1;
    kept.set(activity.cardId, count);
    return count <= HISTORY_PER_CARD || contributors.has(activity);
  });
  return { history: capped.reverse(), recorded };
}

/**
 * The entries a card's creator and assignees are read from, which the cap never drops: its first `card.created`,
 * and the first entry to name each assignee. A few per card, however long its history grows.
 */
function contributorEntries(history: readonly Activity[]): Set<Activity> {
  const entries = new Set<Activity>();
  const named = new Map<string, Set<string>>();
  for (const activity of history) {
    const { detail } = activity;
    const names =
      detail.type === "card.created" ? ["creator"]
      : detail.type === "assignee.changed" ? [detail.beforeId, detail.afterId].flatMap((id) => (id === null ? [] : [`assignee ${id}`]))
      : [];
    const seen = named.get(activity.cardId) ?? new Set<string>();
    named.set(activity.cardId, seen);
    if (names.every((name) => seen.has(name))) continue;
    entries.add(activity);
    for (const name of names) seen.add(name);
  }
  return entries;
}

/**
 * The activity route's first page (`readCardActivityPage`): the card's newest `HISTORY_PER_CARD` entries in sequence
 * order, the only page there is, with the creator and assignees its whole history names. A card with no
 * `card.created` was on the sample board, which You were given: You made it, as `pnpm seed` makes its cards.
 */
export function cardHistoryPage(history: readonly Activity[], cardId: string) {
  const all = history.filter((activity) => activity.cardId === cardId);
  const creatorId = all.find((activity) => activity.detail.type === "card.created")?.actorId ?? SAMPLE_YOU.id;
  const assigneeIds = new Set<string>();
  for (const { detail } of all) {
    if (detail.type !== "assignee.changed") continue;
    if (detail.beforeId !== null) assigneeIds.add(detail.beforeId);
    if (detail.afterId !== null) assigneeIds.add(detail.afterId);
  }
  return { activities: all.slice(-HISTORY_PER_CARD), nextBefore: null, creatorId, assigneeIds: [...assigneeIds] };
}
