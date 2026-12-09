/**
 * Card history that the BoardDO (`activityDrafts` in apps/api/src/activity.ts) and the demo's port of it
 * (`historyDrafts` in apps/web/src/demo/card-history.ts, ADR 0021) must record alike. Each suite builds `HISTORY_BOARD`
 * its own way, sends one case's message as `HISTORY_YOU` at `HISTORY_NOW` through its mutation path, and compares the
 * activities it recorded, as `[cardId, detail]` in order: apps/api/test/history-parity.test.ts and
 * apps/web/test/history-parity.spec.ts. Every case is a change both accept.
 *
 * Attachments are not here: the demo refuses them (`UNCOVERED_HISTORY_MESSAGE_TYPES`). Nor is a subtask's completion, which no client message records.
 */

import type { ActivityDetail } from "../src/index";
import type { ParityBoard } from "./parity-board";

/** The sender: the demo's "You". */
export const HISTORY_YOU = "sample-you";
export const HISTORY_NOW = Date.UTC(2026, 11, 5, 9, 0, 0);

/**
 * The starting board: three columns, a live card with every field set and a label, a plain card it blocks, an archived
 * card with the same label, a parent with one subtask and one checklist item, a done checklist item, your comment.
 */
export const HISTORY_BOARD = {
  columns: [
    { id: "col-todo", title: "To do", position: "a0", starting: true, completed: false },
    { id: "col-doing", title: "Doing", position: "a1", starting: false, completed: false },
    { id: "col-done", title: "Done", position: "a2", starting: false, completed: true },
  ],
  /** `archived` cards were archived from their `columnId`. */
  cards: [
    {
      id: "card-live",
      columnId: "col-todo",
      title: "Live",
      description: "Old",
      position: "a0",
      taskNumber: 1,
      taskType: "bug",
      priority: "high",
      assigneeId: "sample-mira",
      dueDate: "2026-12-08",
      archived: false,
    },
    {
      id: "card-other",
      columnId: "col-todo",
      title: "Other",
      description: "",
      position: "a1",
      taskNumber: 2,
      taskType: "task",
      priority: "medium",
      assigneeId: null,
      dueDate: null,
      archived: false,
    },
    {
      id: "card-archived",
      columnId: "col-todo",
      title: "Archived",
      description: "",
      position: "a2",
      taskNumber: 3,
      taskType: "task",
      priority: "medium",
      assigneeId: null,
      dueDate: null,
      archived: true,
    },
    {
      id: "card-parent",
      columnId: "col-doing",
      title: "Parent",
      description: "",
      position: "a0",
      taskNumber: 4,
      taskType: "task",
      priority: "medium",
      assigneeId: null,
      dueDate: null,
      archived: false,
    },
    {
      id: "card-child",
      columnId: "col-doing",
      title: "Child",
      description: "",
      position: "a1",
      taskNumber: 5,
      taskType: "subtask",
      priority: "medium",
      assigneeId: null,
      dueDate: null,
      archived: false,
    },
  ],
  relations: [
    { id: "relation-child", sourceCardId: "card-parent", targetCardId: "card-child", kind: "subtask" },
    { id: "relation-blocks", sourceCardId: "card-live", targetCardId: "card-other", kind: "blocks" },
  ],
  checklistItems: [
    { id: "item-open", cardId: "card-parent", text: "Step one", done: false, position: "a0" },
    { id: "item-done", cardId: "card-live", text: "Done step", done: true, position: "a0" },
  ],
  comments: [{ id: "comment-mine", cardId: "card-live", authorId: HISTORY_YOU, body: "Hello" }],
  labels: [{ id: "label-bug", name: "Bug", color: "red" }],
  cardLabels: [
    { id: "join-live", cardId: "card-live", labelId: "label-bug" },
    { id: "join-archived", cardId: "card-archived", labelId: "label-bug" },
  ],
  nextTaskNumber: 6,
} as const satisfies ParityBoard;

export type HistoryCase = {
  name: string;
  message: Record<string, unknown>;
  /** What the BoardDO records, in order: the rule. */
  records: [cardId: string, detail: ActivityDetail][];
};

const m = (type: string, fields: Record<string, unknown>) => ({ type, mutationId: `m-${type}`, ...fields });
const subtask = (fields: Record<string, unknown>) =>
  m("subtask.create", {
    id: "card-sub-new",
    parentCardId: "card-parent",
    relationId: "relation-new",
    title: "New",
    position: "a9",
    ...fields,
  });

export const HISTORY_CASES: readonly HistoryCase[] = [
  // Cards
  {
    name: "a card is created",
    message: m("card.create", { id: "card-new", columnId: "col-todo", title: "New", position: "a9" }),
    records: [["card-new", { type: "card.created" }]],
  },
  {
    name: "a rename and a description edit in one change record both",
    message: m("card.update", { id: "card-live", title: "Renamed", description: "New" }),
    records: [
      ["card-live", { type: "card.renamed", before: "Live", after: "Renamed" }],
      ["card-live", { type: "description.updated" }],
    ],
  },
  {
    name: "an unchanged title records nothing",
    message: m("card.update", { id: "card-live", title: "Live" }),
    records: [],
  },
  {
    name: "a move to another column is a move",
    message: m("card.move", { id: "card-live", columnId: "col-doing", position: "a9" }),
    records: [["card-live", { type: "card.moved", fromColumn: "To do", toColumn: "Doing" }]],
  },
  {
    name: "a move within its column is a reorder",
    message: m("card.move", { id: "card-live", columnId: "col-todo", position: "a9" }),
    records: [["card-live", { type: "card.reordered", column: "To do" }]],
  },
  {
    name: "a move to where the card is records nothing",
    message: m("card.move", { id: "card-live", columnId: "col-todo", position: "a0" }),
    records: [],
  },
  {
    name: "a reassignment",
    message: m("card.assign", { id: "card-live", assigneeId: HISTORY_YOU }),
    records: [["card-live", { type: "assignee.changed", beforeId: "sample-mira", afterId: HISTORY_YOU }]],
  },
  {
    name: "the same assignee records nothing",
    message: m("card.assign", { id: "card-live", assigneeId: "sample-mira" }),
    records: [],
  },
  {
    name: "a new priority",
    message: m("card.prioritize", { id: "card-live", priority: "low" }),
    records: [["card-live", { type: "priority.changed", before: "high", after: "low" }]],
  },
  {
    name: "the same priority records nothing",
    message: m("card.prioritize", { id: "card-live", priority: "high" }),
    records: [],
  },
  {
    name: "a new task type",
    message: m("card.retype", { id: "card-live", taskType: "task" }),
    records: [["card-live", { type: "taskType.changed", before: "bug", after: "task" }]],
  },
  {
    name: "a due date cleared",
    message: m("card.schedule", { id: "card-live", dueDate: null }),
    records: [["card-live", { type: "dueDate.changed", before: "2026-12-08", after: null }]],
  },

  // Finishing: each card that moves records its own move
  {
    name: "a family finishes: the parent and its subtask each move",
    message: m("card.finish", {
      id: "card-parent",
      columnId: "col-done",
      position: "a0",
      scope: "family",
      expectedParentColumnId: "col-doing",
      expectedParentPosition: "a0",
      expectedFamily: [{ id: "card-child", parentId: "card-parent", columnId: "col-doing", position: "a1" }],
      children: [{ id: "card-child", position: "a1" }],
    }),
    records: [
      ["card-parent", { type: "card.moved", fromColumn: "Doing", toColumn: "Done" }],
      ["card-child", { type: "card.moved", fromColumn: "Doing", toColumn: "Done" }],
    ],
  },

  // Labels
  {
    name: "a label put on a card",
    message: m("label.assign", { id: "join-new", cardId: "card-other", labelId: "label-bug" }),
    records: [["card-other", { type: "label.added", label: "Bug" }]],
  },
  {
    name: "a second join of a label the card shows records nothing",
    message: m("label.assign", { id: "join-new", cardId: "card-live", labelId: "label-bug" }),
    records: [],
  },
  {
    name: "a label taken off a card",
    message: m("label.unassign", { id: "join-live" }),
    records: [["card-live", { type: "label.removed", label: "Bug" }]],
  },
  {
    name: "a deleted label comes off every card it was on, archived ones too, in card id order",
    message: m("label.delete", { id: "label-bug" }),
    records: [
      ["card-archived", { type: "label.removed", label: "Bug" }],
      ["card-live", { type: "label.removed", label: "Bug" }],
    ],
  },

  // Checklists
  {
    name: "a checklist item added",
    message: m("checklist.create", { id: "item-new", cardId: "card-live", text: "Mine", position: "a9" }),
    records: [["card-live", { type: "checklist.added", item: "Mine" }]],
  },
  {
    name: "a rename and a tick in one change, the tick naming the new text",
    message: m("checklist.update", { id: "item-open", text: "Step 1", done: true }),
    records: [
      ["card-parent", { type: "checklist.renamed", before: "Step one", after: "Step 1" }],
      ["card-parent", { type: "checklist.completed", item: "Step 1" }],
    ],
  },
  {
    name: "a done item reopened",
    message: m("checklist.update", { id: "item-done", done: false }),
    records: [["card-live", { type: "checklist.reopened", item: "Done step" }]],
  },
  {
    name: "a done item ticked again records nothing",
    message: m("checklist.update", { id: "item-done", done: true }),
    records: [],
  },
  {
    name: "a checklist item deleted",
    message: m("checklist.delete", { id: "item-open" }),
    records: [["card-parent", { type: "checklist.deleted", item: "Step one" }]],
  },

  // Links and subtasks
  {
    name: "a link records on both ends",
    message: m("relation.create", {
      id: "relation-new",
      sourceCardId: "card-other",
      targetCardId: "card-parent",
      kind: "relates",
    }),
    records: [
      ["card-other", { type: "relation.added", relationKind: "relates", side: "source", otherCardTitle: "Parent" }],
      ["card-parent", { type: "relation.added", relationKind: "relates", side: "target", otherCardTitle: "Other" }],
    ],
  },
  {
    name: "an unlink records on both ends",
    message: m("relation.delete", { id: "relation-blocks" }),
    records: [
      ["card-live", { type: "relation.removed", relationKind: "blocks", side: "source", otherCardTitle: "Other" }],
      ["card-other", { type: "relation.removed", relationKind: "blocks", side: "target", otherCardTitle: "Live" }],
    ],
  },
  {
    name: "a new subtask is created and linked on both ends",
    message: subtask({}),
    records: [
      ["card-sub-new", { type: "card.created" }],
      ["card-parent", { type: "relation.added", relationKind: "subtask", side: "source", otherCardTitle: "New" }],
      ["card-sub-new", { type: "relation.added", relationKind: "subtask", side: "target", otherCardTitle: "Parent" }],
    ],
  },
  {
    name: "a checklist item becomes a subtask: the parent also loses the item",
    message: subtask({ checklistItemId: "item-open", title: "Step one" }),
    records: [
      ["card-sub-new", { type: "card.created" }],
      ["card-parent", { type: "checklist.deleted", item: "Step one" }],
      ["card-parent", { type: "relation.added", relationKind: "subtask", side: "source", otherCardTitle: "Step one" }],
      ["card-sub-new", { type: "relation.added", relationKind: "subtask", side: "target", otherCardTitle: "Parent" }],
    ],
  },
  {
    name: "a retried subtask creation records nothing again",
    message: subtask({ id: "card-child", relationId: "relation-child", title: "Child" }),
    records: [],
  },

  // Comments
  {
    name: "your comment edited",
    message: m("comment.update", { id: "comment-mine", cardId: "card-live", body: "Edited", updatedAt: HISTORY_NOW }),
    records: [["card-live", { type: "comment.edited" }]],
  },
  {
    name: "an edit that keeps the body records nothing",
    message: m("comment.update", { id: "comment-mine", cardId: "card-live", body: "Hello", updatedAt: HISTORY_NOW }),
    records: [],
  },
  {
    name: "your comment deleted",
    message: m("comment.delete", { id: "comment-mine", cardId: "card-live" }),
    records: [["card-live", { type: "comment.deleted" }]],
  },

  // Changes that record nothing
  {
    name: "a comment posted records nothing",
    message: m("comment.create", {
      id: "comment-new",
      cardId: "card-live",
      authorId: HISTORY_YOU,
      parentCommentId: null,
      body: "Hi",
      createdAt: HISTORY_NOW,
    }),
    records: [],
  },
  {
    name: "a column renamed records nothing",
    message: m("column.rename", { id: "col-todo", title: "Backlog" }),
    records: [],
  },
  { name: "a card archived records nothing", message: m("card.delete", { id: "card-other" }), records: [] },
  {
    name: "an archived card restored records nothing",
    message: m("card.restore", { id: "card-archived", columnId: "col-doing", position: "a9" }),
    records: [],
  },
  { name: "an archived card purged records nothing", message: m("card.purge", { id: "card-archived" }), records: [] },
  {
    name: "a column created records nothing",
    message: m("column.create", { id: "col-new", title: "New", position: "a3" }),
    records: [],
  },
  {
    name: "a column moved records nothing",
    message: m("column.move", { id: "col-doing", position: "a3" }),
    records: [],
  },
  {
    name: "a column deleted records nothing, though it archives its cards",
    message: m("column.delete", { id: "col-doing" }),
    records: [],
  },
  {
    name: "a workflow role moved records nothing",
    message: m("workflow.configure", {
      expectedStartingColumnId: "col-todo",
      expectedCompletedColumnId: "col-done",
      startingColumnId: "col-doing",
      completedColumnId: "col-done",
    }),
    records: [],
  },
  {
    name: "a label created records nothing",
    message: m("label.create", { id: "label-new", name: "Idea", color: "blue" }),
    records: [],
  },
  {
    name: "a label renamed records nothing, even on the cards it is on",
    message: m("label.update", { id: "label-bug", name: "Defect" }),
    records: [],
  },
];

/** Client message types with no case, and why: apps/web/test/history-parity.spec.ts checks every other type has one. */
export const UNCOVERED_HISTORY_MESSAGE_TYPES: Readonly<Record<string, string>> = {
  "attachment.create": "the demo refuses attachments, and the BoardDO needs an upload staged first",
  "attachment.delete": "the demo refuses attachments",
};
