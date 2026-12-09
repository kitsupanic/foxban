/**
 * Accept/refuse cases that the BoardDO (apps/api/src/mutation-gate.ts and board-mutations.ts) and the demo's copy of
 * its rules (apps/web/src/demo/board-mutations.ts, ADR 0021) must answer alike. Each suite builds `PARITY_BOARD` its
 * own way, sends one case's message as `PARITY_YOU` at `PARITY_NOW`, and checks accepted or refused, the refusal's
 * wording when a case names it, and for an accepted case the rows it names after the change:
 * apps/api/test/mutation-parity.test.ts and apps/web/test/mutation-parity.spec.ts. Every client message type has a
 * case but those `UNCOVERED_MESSAGE_TYPES` names, which apps/web/test/mutation-parity.spec.ts checks.
 *
 * Rules the demo does not keep are not here: the comment clock, the size and row bounds past the protocol
 * schema, transfer locks and the column-manager check. Nor is an assignee's board membership, which the BoardDO checks
 * outside the mutation pipeline.
 */

import type { ParityBoard } from "./parity-board";

/** The sender: the demo's "You". */
export const PARITY_YOU = "sample-you";
/** A teammate, who wrote one comment. */
export const PARITY_PEER = "sample-mira";
export const PARITY_NOW = Date.UTC(2026, 11, 5, 9, 0, 0);

/**
 * The starting board: three columns whose workflow roles an admin chose, a live card, an archived one, a parent with
 * one subtask and one checklist item, a card in the middle column with a done checklist item, comments on two cards
 * (a reply and a deleted one among them), one label on a live and on the archived card, a link to the archived card
 * and one between two live cards.
 */
export const PARITY_BOARD = {
  columns: [
    { id: "col-todo", title: "To do", position: "a0", starting: true, completed: false },
    { id: "col-doing", title: "Doing", position: "a1", starting: false, completed: false },
    { id: "col-done", title: "Done", position: "a2", starting: false, completed: true },
  ],
  /**
   * The roles stay where the admin put them: a role's column is not deleted until another column takes the role.
   * A case may override it (`ParityCase.workflowRolesExplicit`).
   */
  workflowRolesExplicit: true,
  /** `archived` cards were archived from their `columnId`. */
  cards: [
    {
      id: "card-live",
      columnId: "col-todo",
      title: "Live",
      position: "a0",
      taskNumber: 1,
      taskType: "task",
      archived: false,
    },
    {
      id: "card-archived",
      columnId: "col-todo",
      title: "Archived",
      position: "a1",
      taskNumber: 2,
      taskType: "task",
      archived: true,
    },
    {
      id: "card-parent",
      columnId: "col-todo",
      title: "Parent",
      position: "a2",
      taskNumber: 3,
      taskType: "task",
      archived: false,
    },
    {
      id: "card-child",
      columnId: "col-todo",
      title: "Child",
      position: "a3",
      taskNumber: 4,
      taskType: "subtask",
      archived: false,
    },
    {
      id: "card-doing",
      columnId: "col-doing",
      title: "Doing",
      position: "a0",
      taskNumber: 5,
      taskType: "task",
      archived: false,
    },
  ],
  relations: [
    { id: "relation-child", sourceCardId: "card-parent", targetCardId: "card-child", kind: "subtask" },
    { id: "relation-archived", sourceCardId: "card-live", targetCardId: "card-archived", kind: "relates" },
    { id: "relation-related", sourceCardId: "card-doing", targetCardId: "card-parent", kind: "relates" },
  ],
  checklistItems: [
    { id: "item-1", cardId: "card-parent", text: "Step one", done: false, position: "a0" },
    { id: "item-done", cardId: "card-doing", text: "Done step", done: true, position: "a0" },
    { id: "item-archived", cardId: "card-archived", text: "Old step", done: false, position: "a0" },
  ],
  comments: [
    { id: "comment-mine", cardId: "card-live", authorId: PARITY_YOU, parentCommentId: null, deleted: false },
    /** Written at the sender's now, so a reply to it must be stamped later. */
    {
      id: "comment-peer",
      cardId: "card-live",
      authorId: PARITY_PEER,
      parentCommentId: null,
      deleted: false,
      createdAt: PARITY_NOW,
    },
    { id: "comment-reply", cardId: "card-live", authorId: PARITY_YOU, parentCommentId: "comment-mine", deleted: false },
    /** A deleted root kept for its reply. */
    { id: "comment-deleted", cardId: "card-doing", authorId: PARITY_YOU, parentCommentId: null, deleted: true },
    {
      id: "comment-kept-reply",
      cardId: "card-doing",
      authorId: PARITY_YOU,
      parentCommentId: "comment-deleted",
      deleted: false,
    },
    { id: "comment-archived", cardId: "card-archived", authorId: PARITY_YOU, parentCommentId: null, deleted: false },
  ],
  labels: [{ id: "label-1", name: "Bug", color: "red" }],
  cardLabels: [
    { id: "card-label-live", cardId: "card-live", labelId: "label-1" },
    { id: "card-label-archived", cardId: "card-archived", labelId: "label-1" },
  ],
  nextTaskNumber: 6,
} as const satisfies ParityBoard;

/** One card as a case expects it after the change. */
export type ParityCard = { columnId?: string; taskType?: string; archived?: boolean };

/**
 * Row facts an accepted case expects after the change. Each runner reads its own board after the change into
 * `ParityRows` and compares `parityFacts(rows, after)` with `after`, so only the facts a case names are checked.
 */
export type ParityAfter = {
  /** Per card id: the fields named, or null for a card that is gone. */
  cards?: Record<string, ParityCard | null>;
  /** Every archived card's id, sorted. */
  archivedCardIds?: string[];
  /** Every column's id, sorted. */
  columnIds?: string[];
  /** Every link's id, sorted. */
  relationIds?: string[];
  startingColumnId?: string | null;
  completedColumnId?: string | null;
};

/** What a runner reads from its board after the change. */
export type ParityRows = {
  cards: { id: string; columnId: string; taskType: string; archived: boolean }[];
  columns: { id: string; starting: boolean; completed: boolean }[];
  relationIds: string[];
};

/** `rows` cut down to the facts `after` names, in its shape. */
export function parityFacts(rows: ParityRows, after: ParityAfter): ParityAfter {
  const facts: ParityAfter = {};
  if (after.cards) {
    facts.cards = Object.fromEntries(
      Object.entries(after.cards).map(([id, expected]) => {
        const card = rows.cards.find((row) => row.id === id);
        if (!card) return [id, null];
        const fields: ParityCard = { columnId: card.columnId, taskType: card.taskType, archived: card.archived };
        // A card that should be gone shows all it has; one that is there shows only what the case names.
        return [
          id,
          expected
            ? Object.fromEntries(Object.keys(expected).map((key) => [key, fields[key as keyof ParityCard]]))
            : fields,
        ];
      }),
    );
  }
  if (after.archivedCardIds)
    facts.archivedCardIds = rows.cards
      .filter((card) => card.archived)
      .map((card) => card.id)
      .sort();
  if (after.columnIds) facts.columnIds = rows.columns.map((column) => column.id).sort();
  if (after.relationIds) facts.relationIds = [...rows.relationIds].sort();
  if (after.startingColumnId !== undefined)
    facts.startingColumnId = rows.columns.find((column) => column.starting)?.id ?? null;
  if (after.completedColumnId !== undefined)
    facts.completedColumnId = rows.columns.find((column) => column.completed)?.id ?? null;
  return facts;
}

export type ParityCase = {
  name: string;
  message: Record<string, unknown>;
  /** The BoardDO's answer: the rule. */
  accepted: boolean;
  /** The refusal's exact wording, as the BoardDO's socket sends it. Checked when given. */
  refusal?: string;
  /** For an accepted case: rows as the change leaves them. */
  after?: ParityAfter;
  /** Overrides `PARITY_BOARD.workflowRolesExplicit`: false is the sample board's, whose roles follow its end columns. */
  workflowRolesExplicit?: boolean;
  /**
   * Set while the demo is known to answer the other way, saying why. The demo suite then asserts that wrong answer,
   * so fixing the demo fails it until this note goes.
   */
  knownMismatch?: string;
};

/** Client message types with no case, each with why. */
export const UNCOVERED_MESSAGE_TYPES: Readonly<Record<string, string>> = {
  "attachment.create":
    "it needs an upload the BoardDO staged first, which neither suite seeds; the demo refuses every attachment",
};

/** The BoardDO socket's answer to a create whose id is taken (SQLite's UNIQUE failure). */
const ALREADY_EXISTS = "That item already exists.";
const READ_ONLY = "archived cards are read-only";
const REPLY_TOO_OLD = "Reply must be newer than the comment it answers. Check your device clock.";
const REVIEW_SUBTASKS = "Review every unfinished subtask before finishing the family.";
const ALL_ARCHIVED = ["card-archived"];

const m = (type: string, fields: Record<string, unknown>) => ({ type, mutationId: `m-${type}`, ...fields });
/** Finishing card-parent as reviewed: its one subtask open in the starting column. */
const finish = (fields: Record<string, unknown>) =>
  m("card.finish", {
    id: "card-parent",
    columnId: "col-done",
    position: "a0",
    scope: "parent",
    expectedParentColumnId: "col-todo",
    expectedParentPosition: "a2",
    expectedFamily: [{ id: "card-child", parentId: "card-parent", columnId: "col-todo", position: "a3" }],
    children: [],
    ...fields,
  });
const subtask = (fields: Record<string, unknown>) =>
  m("subtask.create", {
    id: "card-sub-new",
    parentCardId: "card-parent",
    relationId: "relation-new",
    title: "New",
    position: "a9",
    ...fields,
  });
const link = (sourceCardId: string, targetCardId: string, kind = "subtask") =>
  m("relation.create", { id: "relation-new", sourceCardId, targetCardId, kind });
const workflow = (fields: Record<string, unknown>) =>
  m("workflow.configure", {
    expectedStartingColumnId: "col-todo",
    expectedCompletedColumnId: "col-done",
    startingColumnId: "col-doing",
    completedColumnId: "col-done",
    ...fields,
  });
const comment = (fields: Record<string, unknown>) =>
  m("comment.create", {
    id: "comment-new",
    cardId: "card-live",
    authorId: PARITY_YOU,
    parentCommentId: null,
    body: "Hi",
    createdAt: PARITY_NOW,
    ...fields,
  });
const assignLabel = (fields: Record<string, unknown>) =>
  m("label.assign", { id: "card-label-new", cardId: "card-doing", labelId: "label-1", ...fields });

export const PARITY_CASES: readonly ParityCase[] = [
  // Columns
  {
    name: "a column is created",
    message: m("column.create", { id: "col-new", title: "New", position: "a3" }),
    accepted: true,
    after: { columnIds: ["col-doing", "col-done", "col-new", "col-todo"] },
  },
  {
    name: "a column cannot take an id in use",
    message: m("column.create", { id: "col-doing", title: "New", position: "a3" }),
    accepted: false,
    refusal: ALREADY_EXISTS,
  },
  { name: "a column is renamed", message: m("column.rename", { id: "col-doing", title: "Busy" }), accepted: true },
  {
    name: "renaming a missing column is a no-op",
    message: m("column.rename", { id: "col-gone", title: "Busy" }),
    accepted: true,
  },
  { name: "a column moves", message: m("column.move", { id: "col-doing", position: "a3" }), accepted: true },
  {
    name: "moving a missing column is a no-op",
    message: m("column.move", { id: "col-gone", position: "a3" }),
    accepted: true,
  },

  // Cards
  {
    name: "a card moves to another column",
    message: m("card.move", { id: "card-live", columnId: "col-done", position: "a2" }),
    accepted: true,
    after: { cards: { "card-live": { columnId: "col-done", archived: false } } },
  },
  {
    name: "a card cannot move to a missing column",
    message: m("card.move", { id: "card-live", columnId: "col-gone", position: "a2" }),
    accepted: false,
    refusal: "destination column does not exist",
  },
  {
    name: "a stale move of a missing card is a no-op",
    message: m("card.move", { id: "card-gone", columnId: "col-done", position: "a2" }),
    accepted: true,
    after: { cards: { "card-gone": null } },
  },
  {
    name: "an archived card cannot move",
    message: m("card.move", { id: "card-archived", columnId: "col-done", position: "a2" }),
    accepted: false,
    refusal: READ_ONLY,
  },
  {
    name: "a card is created in a column",
    message: m("card.create", { id: "card-new", columnId: "col-doing", title: "New", position: "a2" }),
    accepted: true,
    after: { cards: { "card-new": { columnId: "col-doing", taskType: "task", archived: false } } },
  },
  {
    name: "a card cannot be created in a missing column",
    message: m("card.create", { id: "card-new", columnId: "col-gone", title: "New", position: "a2" }),
    accepted: false,
    refusal: "destination column does not exist",
  },
  {
    name: "a card cannot be created under an archived card's id",
    message: m("card.create", { id: "card-archived", columnId: "col-todo", title: "New", position: "a2" }),
    accepted: false,
    refusal: ALREADY_EXISTS,
  },
  {
    name: "a card cannot be created under a live card's id",
    message: m("card.create", { id: "card-live", columnId: "col-todo", title: "New", position: "a2" }),
    accepted: false,
    refusal: ALREADY_EXISTS,
  },
  {
    name: "an archived card is read-only",
    message: m("card.update", { id: "card-archived", title: "Edited" }),
    accepted: false,
    refusal: READ_ONLY,
  },
  {
    name: "a card is assigned",
    message: m("card.assign", { id: "card-live", assigneeId: PARITY_PEER }),
    accepted: true,
  },
  { name: "a card is unassigned", message: m("card.assign", { id: "card-live", assigneeId: null }), accepted: true },
  {
    name: "an archived card cannot be assigned",
    message: m("card.assign", { id: "card-archived", assigneeId: PARITY_YOU }),
    accepted: false,
    refusal: READ_ONLY,
  },
  {
    name: "a card is prioritized",
    message: m("card.prioritize", { id: "card-live", priority: "high" }),
    accepted: true,
  },
  {
    name: "an archived card cannot be prioritized",
    message: m("card.prioritize", { id: "card-archived", priority: "high" }),
    accepted: false,
    refusal: READ_ONLY,
  },
  {
    name: "a card is retyped",
    message: m("card.retype", { id: "card-live", taskType: "bug" }),
    accepted: true,
    after: { cards: { "card-live": { taskType: "bug" } } },
  },
  {
    name: "a subtask cannot be retyped",
    message: m("card.retype", { id: "card-child", taskType: "bug" }),
    accepted: false,
    refusal: "Subtask type cannot be changed.",
  },
  {
    name: "an archived card cannot be retyped",
    message: m("card.retype", { id: "card-archived", taskType: "bug" }),
    accepted: false,
    refusal: READ_ONLY,
  },
  {
    name: "a card is scheduled",
    message: m("card.schedule", { id: "card-live", dueDate: "2026-12-31" }),
    accepted: true,
  },
  {
    name: "a card's due date is cleared",
    message: m("card.schedule", { id: "card-live", dueDate: null }),
    accepted: true,
  },
  {
    name: "an archived card cannot be scheduled",
    message: m("card.schedule", { id: "card-archived", dueDate: "2026-12-31" }),
    accepted: false,
    refusal: READ_ONLY,
  },

  // Checklists
  {
    name: "a checklist item is added",
    message: m("checklist.create", { id: "item-new", cardId: "card-live", text: "Step", position: "a0" }),
    accepted: true,
  },
  {
    name: "a checklist item cannot be added to a missing card",
    message: m("checklist.create", { id: "item-new", cardId: "card-gone", text: "Step", position: "a0" }),
    accepted: false,
    refusal: "card is unavailable",
  },
  {
    name: "a checklist item cannot be added to an archived card",
    message: m("checklist.create", { id: "item-new", cardId: "card-archived", text: "Step", position: "a0" }),
    accepted: false,
    refusal: READ_ONLY,
  },
  {
    name: "a checklist item cannot take an id in use",
    message: m("checklist.create", { id: "item-1", cardId: "card-live", text: "Step", position: "a0" }),
    accepted: false,
    refusal: ALREADY_EXISTS,
  },
  {
    name: "a checklist item is checked off",
    message: m("checklist.update", { id: "item-1", done: true }),
    accepted: true,
  },
  {
    name: "updating a missing checklist item is a no-op",
    message: m("checklist.update", { id: "item-gone", done: true }),
    accepted: true,
  },
  {
    name: "an archived card's checklist item cannot be updated",
    message: m("checklist.update", { id: "item-archived", text: "Edited" }),
    accepted: false,
    refusal: READ_ONLY,
  },
  { name: "a checklist item is deleted", message: m("checklist.delete", { id: "item-1" }), accepted: true },
  {
    name: "deleting a missing checklist item is a no-op",
    message: m("checklist.delete", { id: "item-gone" }),
    accepted: true,
  },
  {
    name: "an archived card's checklist item cannot be deleted",
    message: m("checklist.delete", { id: "item-archived" }),
    accepted: false,
    refusal: READ_ONLY,
  },

  // Labels
  {
    name: "a label is created",
    message: m("label.create", { id: "label-new", name: "Idea", color: "blue" }),
    accepted: true,
  },
  {
    name: "a label cannot take an id in use",
    message: m("label.create", { id: "label-1", name: "Idea", color: "blue" }),
    accepted: false,
    refusal: ALREADY_EXISTS,
  },
  { name: "a label is renamed", message: m("label.update", { id: "label-1", name: "Defect" }), accepted: true },
  {
    name: "updating a missing label is a no-op",
    message: m("label.update", { id: "label-gone", color: "blue" }),
    accepted: true,
  },
  // Its join to the archived card goes with it: the archived card's own content is not what the delete changes.
  { name: "a label on an archived card is deleted", message: m("label.delete", { id: "label-1" }), accepted: true },
  { name: "a label is assigned", message: assignLabel({}), accepted: true },
  {
    name: "a missing label cannot be assigned",
    message: assignLabel({ labelId: "label-gone" }),
    accepted: false,
    refusal: "label is unavailable",
  },
  {
    name: "a label cannot be assigned to a missing card",
    message: assignLabel({ cardId: "card-gone" }),
    accepted: false,
    refusal: "card is unavailable",
  },
  {
    name: "a label cannot be assigned to an archived card",
    message: assignLabel({ cardId: "card-archived" }),
    accepted: false,
    refusal: READ_ONLY,
  },
  {
    name: "a label assignment cannot take an id in use",
    message: assignLabel({ id: "card-label-live" }),
    accepted: false,
    refusal: ALREADY_EXISTS,
  },
  { name: "a label is unassigned", message: m("label.unassign", { id: "card-label-live" }), accepted: true },
  {
    name: "unassigning a missing label join is a no-op",
    message: m("label.unassign", { id: "card-label-gone" }),
    accepted: true,
  },
  {
    name: "an archived card's label cannot be unassigned",
    message: m("label.unassign", { id: "card-label-archived" }),
    accepted: false,
    refusal: READ_ONLY,
  },

  // Finishing a parent: accepted only against the family the sender reviewed
  {
    name: "a parent finishes alone, leaving its open subtask",
    message: finish({}),
    accepted: true,
    after: { cards: { "card-parent": { columnId: "col-done" }, "card-child": { columnId: "col-todo" } } },
  },
  {
    name: "a parent finishes with its open subtask",
    message: finish({ scope: "family", children: [{ id: "card-child", position: "a1" }] }),
    accepted: true,
    after: {
      cards: { "card-parent": { columnId: "col-done" }, "card-child": { columnId: "col-done", taskType: "subtask" } },
    },
  },
  {
    name: "finishing the family takes every open subtask",
    message: finish({ scope: "family" }),
    accepted: false,
    refusal: REVIEW_SUBTASKS,
  },
  {
    name: "finishing the parent alone takes no subtask",
    message: finish({ children: [{ id: "card-child", position: "a1" }] }),
    accepted: false,
    refusal: REVIEW_SUBTASKS,
  },
  {
    name: "finishing the family takes each subtask once",
    message: finish({
      scope: "family",
      children: [
        { id: "card-child", position: "a1" },
        { id: "card-child", position: "a2" },
      ],
    }),
    accepted: false,
    refusal: REVIEW_SUBTASKS,
  },
  {
    name: "a finish against a stale family is refused",
    message: finish({ expectedFamily: [] }),
    accepted: false,
    refusal: "Subtasks changed. Review the completion choices again.",
  },
  {
    name: "a finish against a stale parent placement is refused",
    message: finish({ expectedParentPosition: "a5" }),
    accepted: false,
    refusal: "Parent changed. Review the move again.",
  },
  {
    name: "a finish lands in the completed column",
    message: finish({ columnId: "col-doing" }),
    accepted: false,
    refusal: "Completed status changed. Review the move again.",
  },
  {
    name: "an archived card cannot be finished",
    message: finish({ id: "card-archived", expectedParentPosition: "a1", expectedFamily: [] }),
    accepted: false,
    refusal: READ_ONLY,
  },

  // Subtasks: a new one lands in the starting column, a converted done item in the completed one
  {
    name: "a subtask is created under a parent",
    message: subtask({}),
    accepted: true,
    after: {
      cards: { "card-sub-new": { columnId: "col-todo", taskType: "subtask", archived: false } },
      relationIds: ["relation-archived", "relation-child", "relation-new", "relation-related"],
    },
  },
  {
    name: "a subtask lands in the starting column, not its parent's",
    message: subtask({ parentCardId: "card-doing" }),
    accepted: true,
    after: { cards: { "card-sub-new": { columnId: "col-todo", taskType: "subtask" } } },
  },
  {
    name: "a done checklist item becomes a subtask in the completed column",
    message: subtask({ parentCardId: "card-doing", checklistItemId: "item-done", title: "Done step" }),
    accepted: true,
    after: { cards: { "card-sub-new": { columnId: "col-done", taskType: "subtask" } } },
  },
  {
    name: "a retried subtask creation is answered again",
    message: subtask({ id: "card-child", relationId: "relation-child", title: "Child" }),
    accepted: true,
    after: { cards: { "card-child": { columnId: "col-todo" } } },
  },
  {
    name: "a retry with another title is not the same creation",
    message: subtask({ id: "card-child", relationId: "relation-child", title: "Other" }),
    accepted: false,
    refusal: "Subtask identity is already in use.",
  },
  {
    name: "a new subtask cannot take a link id in use",
    message: subtask({ relationId: "relation-child" }),
    accepted: false,
    refusal: "Subtask identity is already in use.",
  },
  {
    name: "a new subtask cannot take an archived card's id",
    message: subtask({ id: "card-archived" }),
    accepted: false,
    refusal: "Subtask identity is already in use.",
  },
  {
    name: "a subtask cannot have subtasks",
    message: subtask({ parentCardId: "card-child" }),
    accepted: false,
    refusal: "Subtasks cannot have subtasks.",
  },
  {
    name: "an archived card cannot get a subtask",
    message: subtask({ parentCardId: "card-archived" }),
    accepted: false,
    refusal: "Parent task is unavailable.",
  },
  {
    name: "a missing card cannot get a subtask",
    message: subtask({ parentCardId: "card-gone" }),
    accepted: false,
    refusal: "Parent task is unavailable.",
  },
  {
    name: "a checklist item becomes a subtask",
    message: subtask({ checklistItemId: "item-1", title: "Step one" }),
    accepted: true,
    after: { cards: { "card-sub-new": { columnId: "col-todo" } } },
  },
  {
    name: "a checklist item that changed is not converted",
    message: subtask({ checklistItemId: "item-1", title: "Step two" }),
    accepted: false,
    refusal: "Checklist item changed. Try converting it again.",
  },
  {
    name: "another card's checklist item is not converted",
    message: subtask({ parentCardId: "card-live", checklistItemId: "item-1", title: "Step one" }),
    accepted: false,
    refusal: "Checklist item is unavailable.",
  },

  // Links
  { name: "two cards are linked", message: link("card-live", "card-doing", "relates"), accepted: true },
  {
    name: "a card becomes another's subtask",
    message: link("card-parent", "card-live"),
    accepted: true,
    after: { cards: { "card-live": { taskType: "subtask" } } },
  },
  {
    name: "a card cannot be linked to itself",
    message: link("card-live", "card-live", "relates"),
    accepted: false,
    refusal: "a card cannot be linked to itself",
  },
  {
    name: "a card cannot be linked to a missing card",
    message: link("card-live", "card-gone", "relates"),
    accepted: false,
    refusal: "card is unavailable",
  },
  {
    name: "two cards are not linked twice",
    message: link("card-doing", "card-parent", "relates"),
    accepted: false,
    refusal: "These cards are already linked.",
  },
  {
    name: "two cards are not linked twice the other way round",
    message: link("card-parent", "card-doing", "relates"),
    accepted: false,
    refusal: "These cards are already linked.",
  },
  {
    name: "a link cannot take an id in use",
    message: { ...link("card-live", "card-doing", "blocks"), id: "relation-child" },
    accepted: false,
    refusal: ALREADY_EXISTS,
  },
  {
    name: "a subtask cannot be a parent",
    message: link("card-child", "card-live"),
    accepted: false,
    refusal: "Invalid subtask hierarchy.",
  },
  {
    name: "a subtask cannot take a second parent",
    message: link("card-live", "card-child"),
    accepted: false,
    refusal: "Invalid subtask hierarchy.",
  },
  {
    name: "a parent cannot become a subtask",
    message: link("card-live", "card-parent"),
    accepted: false,
    refusal: "Invalid subtask hierarchy.",
  },
  {
    name: "an archived card cannot become a subtask",
    message: link("card-live", "card-archived"),
    accepted: false,
    refusal: READ_ONLY,
  },
  {
    name: "a subtask link is removed, making the child a task",
    message: m("relation.delete", { id: "relation-child" }),
    accepted: true,
    after: { cards: { "card-child": { taskType: "task" } }, relationIds: ["relation-archived", "relation-related"] },
  },
  {
    name: "a link to an archived card is removed",
    message: m("relation.delete", { id: "relation-archived" }),
    accepted: true,
    after: { relationIds: ["relation-child", "relation-related"] },
  },
  {
    name: "removing a missing link is a no-op",
    message: m("relation.delete", { id: "relation-gone" }),
    accepted: true,
  },

  // Workflow roles
  {
    name: "an admin moves the starting role",
    message: workflow({}),
    accepted: true,
    after: { startingColumnId: "col-doing", completedColumnId: "col-done" },
  },
  {
    name: "an admin chooses roles the board's ends held",
    message: workflow({}),
    workflowRolesExplicit: false,
    accepted: true,
    after: { startingColumnId: "col-doing", completedColumnId: "col-done" },
  },
  {
    name: "a workflow change against stale roles is refused",
    message: workflow({ expectedStartingColumnId: "col-doing" }),
    accepted: false,
    refusal: "Workflow changed. Review the configuration again.",
  },
  {
    name: "a workflow change that saw no roles is refused",
    message: workflow({ expectedStartingColumnId: null, expectedCompletedColumnId: null }),
    accepted: false,
    refusal: "Workflow changed. Review the configuration again.",
  },
  {
    name: "the two roles need two columns",
    message: workflow({ startingColumnId: "col-done" }),
    accepted: false,
    refusal: "Choose distinct existing starting and completed columns.",
  },
  {
    name: "a role needs an existing column",
    message: workflow({ completedColumnId: "col-gone" }),
    accepted: false,
    refusal: "Choose distinct existing starting and completed columns.",
  },
  {
    name: "a column without a role is deleted, archiving its cards",
    message: m("column.delete", { id: "col-doing" }),
    accepted: true,
    after: {
      columnIds: ["col-done", "col-todo"],
      archivedCardIds: ["card-archived", "card-doing"],
      cards: { "card-doing": { columnId: "col-doing", archived: true } },
    },
  },
  {
    name: "deleting a missing column is a no-op",
    message: m("column.delete", { id: "col-gone" }),
    accepted: true,
    after: { columnIds: ["col-doing", "col-done", "col-todo"], archivedCardIds: ALL_ARCHIVED },
  },
  {
    name: "the starting column cannot be deleted while it holds the role",
    message: m("column.delete", { id: "col-todo" }),
    accepted: false,
    refusal: "Choose replacement workflow columns before deleting this column.",
  },
  {
    name: "the completed column cannot be deleted while it holds the role",
    message: m("column.delete", { id: "col-done" }),
    accepted: false,
    refusal: "Choose replacement workflow columns before deleting this column.",
  },
  {
    name: "the starting column is deleted while the roles follow the board's ends",
    message: m("column.delete", { id: "col-todo" }),
    workflowRolesExplicit: false,
    accepted: true,
    after: {
      columnIds: ["col-doing", "col-done"],
      archivedCardIds: ["card-archived", "card-child", "card-live", "card-parent"],
      startingColumnId: "col-doing",
      completedColumnId: "col-done",
    },
  },

  // Comments
  { name: "a comment is posted as yourself", message: comment({}), accepted: true },
  {
    name: "a comment cannot be posted as someone else",
    message: comment({ authorId: PARITY_PEER }),
    accepted: false,
    refusal: "Comments are posted as yourself.",
  },
  {
    name: "a comment cannot be posted on an archived card",
    message: comment({ cardId: "card-archived" }),
    accepted: false,
    refusal: READ_ONLY,
  },
  {
    name: "a comment cannot be posted on a missing card",
    message: comment({ cardId: "card-gone" }),
    accepted: false,
    refusal: "card is unavailable",
  },
  {
    name: "a comment cannot take an id in use",
    message: comment({ id: "comment-mine" }),
    accepted: false,
    refusal: ALREADY_EXISTS,
  },
  { name: "a reply answers a root comment", message: comment({ parentCommentId: "comment-mine" }), accepted: true },
  {
    name: "a reply needs a root comment on the same card",
    message: comment({ parentCommentId: "comment-archived" }),
    accepted: false,
    refusal: "Reply target is unavailable.",
  },
  {
    name: "a reply is newer than the comment it answers",
    message: comment({ parentCommentId: "comment-peer", createdAt: PARITY_NOW + 1 }),
    accepted: true,
  },
  {
    name: "a reply cannot be as old as the comment it answers",
    message: comment({ parentCommentId: "comment-peer" }),
    accepted: false,
    refusal: REPLY_TOO_OLD,
  },
  {
    name: "a reply cannot be older than the comment it answers",
    message: comment({ parentCommentId: "comment-peer", createdAt: PARITY_NOW - 1 }),
    accepted: false,
    refusal: REPLY_TOO_OLD,
  },
  {
    name: "a reply cannot answer a reply",
    message: comment({ parentCommentId: "comment-reply" }),
    accepted: false,
    refusal: "Reply target is unavailable.",
  },
  {
    name: "your own comment can be edited",
    message: m("comment.update", { id: "comment-mine", cardId: "card-live", body: "Edited", updatedAt: PARITY_NOW }),
    accepted: true,
  },
  {
    name: "someone else's comment cannot be edited",
    message: m("comment.update", { id: "comment-peer", cardId: "card-live", body: "Edited", updatedAt: PARITY_NOW }),
    accepted: false,
    refusal: "Only the author can change this comment.",
  },
  {
    name: "someone else's comment cannot be deleted",
    message: m("comment.delete", { id: "comment-peer", cardId: "card-live" }),
    accepted: false,
    refusal: "Only the author can change this comment.",
  },
  {
    name: "a comment edit must name the comment's card",
    message: m("comment.update", {
      id: "comment-mine",
      cardId: "card-archived",
      body: "Edited",
      updatedAt: PARITY_NOW,
    }),
    accepted: false,
    refusal: "Comment is not on that card.",
  },
  {
    name: "a comment on an archived card is read-only",
    message: m("comment.delete", { id: "comment-archived", cardId: "card-archived" }),
    accepted: false,
    refusal: READ_ONLY,
  },
  {
    name: "your own comment is deleted",
    message: m("comment.delete", { id: "comment-mine", cardId: "card-live" }),
    accepted: true,
  },
  {
    name: "a deleted comment cannot be deleted again",
    message: m("comment.delete", { id: "comment-deleted", cardId: "card-doing" }),
    accepted: false,
    refusal: "Comment is already deleted.",
  },
  {
    name: "a missing comment cannot be deleted",
    message: m("comment.delete", { id: "comment-gone", cardId: "card-live" }),
    accepted: false,
    refusal: "Comment is already deleted.",
  },

  // Archive and restore
  {
    name: "a live card is archived, its subtask staying",
    message: m("card.delete", { id: "card-parent" }),
    accepted: true,
    after: {
      cards: {
        "card-parent": { columnId: "col-todo", archived: true },
        "card-child": { columnId: "col-todo", archived: false },
      },
      archivedCardIds: ["card-archived", "card-parent"],
      relationIds: ["relation-archived", "relation-child", "relation-related"],
    },
  },
  {
    name: "an archived card cannot be archived again",
    message: m("card.delete", { id: "card-archived" }),
    accepted: false,
    refusal: READ_ONLY,
  },
  {
    name: "archiving a missing card is a no-op",
    message: m("card.delete", { id: "card-gone" }),
    accepted: true,
    after: { archivedCardIds: ALL_ARCHIVED },
  },
  {
    name: "an archived card is restored into a column",
    message: m("card.restore", { id: "card-archived", columnId: "col-done", position: "a2" }),
    accepted: true,
    after: { cards: { "card-archived": { columnId: "col-done", archived: false } }, archivedCardIds: [] },
  },
  {
    name: "a live card cannot be restored",
    message: m("card.restore", { id: "card-live", columnId: "col-done", position: "a2" }),
    accepted: false,
    refusal: "archived card or destination column no longer exists",
  },
  {
    name: "an archived card cannot be restored into a missing column",
    message: m("card.restore", { id: "card-archived", columnId: "col-gone", position: "a2" }),
    accepted: false,
    refusal: "archived card or destination column no longer exists",
  },
  {
    name: "an archived card is purged with its links",
    message: m("card.purge", { id: "card-archived" }),
    accepted: true,
    after: {
      cards: { "card-archived": null },
      archivedCardIds: [],
      relationIds: ["relation-child", "relation-related"],
    },
  },
  {
    name: "purging a live card is a no-op",
    message: m("card.purge", { id: "card-live" }),
    accepted: true,
    after: { cards: { "card-live": { columnId: "col-todo", archived: false } }, archivedCardIds: ALL_ARCHIVED },
  },

  // Attachments
  {
    name: "deleting a missing attachment is a no-op",
    message: m("attachment.delete", { id: "attachment-gone" }),
    accepted: true,
    knownMismatch: "the demo refuses attachments",
  },

  // Shape
  {
    name: "a message with a field the protocol lacks is refused",
    message: m("card.update", { id: "card-live", title: "Edited", boardId: "other" }),
    accepted: false,
  },
  {
    name: "a position key past the wire's bound is refused",
    message: m("card.move", { id: "card-live", columnId: "col-done", position: `a${"V".repeat(64)}` }),
    accepted: false,
  },
];
