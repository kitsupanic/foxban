/**
 * Accept/refuse cases that the BoardDO (apps/api/src/mutation-gate.ts and board-mutations.ts) and the demo's copy of
 * its rules (apps/web/src/demo/board-mutations.ts, ADR 0132) must answer alike. Each suite builds `PARITY_BOARD` its
 * own way, sends one case's message as `PARITY_YOU` at `PARITY_NOW`, and checks only accepted or refused, not the
 * wording: apps/api/test/mutation-parity.test.ts and apps/web/test/mutation-parity.spec.ts.
 *
 * Rules the demo does not keep are not here: the comment clock (ADR 0077), the size and row bounds past the protocol
 * schema, transfer locks and the column-manager check. Nor is an assignee's board membership, which the BoardDO checks
 * outside the mutation pipeline. docs/testing.md lists what the cases cover.
 */

/** The sender: the demo's "You". */
export const PARITY_YOU = "sample-you";
/** A teammate, who wrote one comment. */
export const PARITY_PEER = "sample-mira";
export const PARITY_NOW = Date.UTC(2026, 11, 5, 9, 0, 0);

/**
 * The starting board: three columns whose workflow roles an admin chose, a live card, an archived one, a parent with
 * one subtask and one checklist item, a card in the middle column, comments on two cards, one label.
 */
export const PARITY_BOARD = {
  columns: [
    { id: "col-todo", title: "To do", position: "a0", starting: true, completed: false },
    { id: "col-doing", title: "Doing", position: "a1", starting: false, completed: false },
    { id: "col-done", title: "Done", position: "a2", starting: false, completed: true },
  ],
  /** The roles stay where the admin put them: a role's column is not deleted until another column takes the role. */
  workflowRolesExplicit: true,
  /** `archived` cards were archived from their `columnId`. */
  cards: [
    { id: "card-live", columnId: "col-todo", title: "Live", position: "a0", taskNumber: 1, taskType: "task", archived: false },
    { id: "card-archived", columnId: "col-todo", title: "Archived", position: "a1", taskNumber: 2, taskType: "task", archived: true },
    { id: "card-parent", columnId: "col-todo", title: "Parent", position: "a2", taskNumber: 3, taskType: "task", archived: false },
    { id: "card-child", columnId: "col-todo", title: "Child", position: "a3", taskNumber: 4, taskType: "subtask", archived: false },
    { id: "card-doing", columnId: "col-doing", title: "Doing", position: "a0", taskNumber: 5, taskType: "task", archived: false },
  ],
  relations: [{ id: "relation-child", sourceCardId: "card-parent", targetCardId: "card-child", kind: "subtask" }],
  checklistItems: [{ id: "item-1", cardId: "card-parent", text: "Step one", done: false, position: "a0" }],
  comments: [
    { id: "comment-mine", cardId: "card-live", authorId: PARITY_YOU },
    { id: "comment-peer", cardId: "card-live", authorId: PARITY_PEER },
    { id: "comment-archived", cardId: "card-archived", authorId: PARITY_YOU },
  ],
  labels: [{ id: "label-1", name: "Bug", color: "red" }],
  nextTaskNumber: 6,
} as const;

export type ParityCase = {
  name: string;
  message: Record<string, unknown>;
  /** The BoardDO's answer: the rule. */
  accepted: boolean;
  /**
   * Set while the demo is known to answer the other way, saying why. The demo suite then asserts that wrong answer,
   * so fixing the demo fails it until this note goes.
   */
  knownMismatch?: string;
};

const m = (type: string, fields: Record<string, unknown>) => ({ type, mutationId: `m-${type}`, ...fields });
/** Finishing card-parent as reviewed: its one subtask open in the starting column. */
const finish = (fields: Record<string, unknown>) =>
  m("card.finish", {
    id: "card-parent", columnId: "col-done", position: "a0", scope: "parent",
    expectedParentColumnId: "col-todo", expectedParentPosition: "a2",
    expectedFamily: [{ id: "card-child", parentId: "card-parent", columnId: "col-todo", position: "a3" }],
    children: [],
    ...fields,
  });
const subtask = (fields: Record<string, unknown>) =>
  m("subtask.create", { id: "card-sub-new", parentCardId: "card-parent", relationId: "relation-new", title: "New", position: "a9", ...fields });
const link = (sourceCardId: string, targetCardId: string, kind = "subtask") => m("relation.create", { id: "relation-new", sourceCardId, targetCardId, kind });
const workflow = (fields: Record<string, unknown>) =>
  m("workflow.configure", { expectedStartingColumnId: "col-todo", expectedCompletedColumnId: "col-done", startingColumnId: "col-doing", completedColumnId: "col-done", ...fields });
const comment = (fields: Record<string, unknown>) =>
  m("comment.create", { id: "comment-new", cardId: "card-live", authorId: PARITY_YOU, parentCommentId: null, body: "Hi", createdAt: PARITY_NOW, ...fields });

export const PARITY_CASES: readonly ParityCase[] = [
  // Cards and columns
  { name: "a card moves to another column", message: m("card.move", { id: "card-live", columnId: "col-done", position: "a2" }), accepted: true },
  { name: "a card cannot move to a missing column", message: m("card.move", { id: "card-live", columnId: "col-gone", position: "a2" }), accepted: false },
  { name: "a stale move of a missing card is a no-op", message: m("card.move", { id: "card-gone", columnId: "col-done", position: "a2" }), accepted: true },
  { name: "a card is created in a column", message: m("card.create", { id: "card-new", columnId: "col-todo", title: "New", position: "a2" }), accepted: true },
  { name: "a card cannot be created in a missing column", message: m("card.create", { id: "card-new", columnId: "col-gone", title: "New", position: "a2" }), accepted: false },
  { name: "a card cannot be created under an archived card's id", message: m("card.create", { id: "card-archived", columnId: "col-todo", title: "New", position: "a2" }), accepted: false },
  { name: "an archived card is read-only", message: m("card.update", { id: "card-archived", title: "Edited" }), accepted: false },
  { name: "a checklist item cannot be added to a missing card", message: m("checklist.create", { id: "item-new", cardId: "card-gone", text: "Step", position: "a0" }), accepted: false },
  { name: "a checklist item cannot be added to an archived card", message: m("checklist.create", { id: "item-new", cardId: "card-archived", text: "Step", position: "a0" }), accepted: false },
  { name: "a missing label cannot be assigned", message: m("label.assign", { id: "card-label-new", cardId: "card-live", labelId: "label-gone" }), accepted: false },
  { name: "a card cannot be linked to itself", message: m("relation.create", { id: "relation-new", sourceCardId: "card-live", targetCardId: "card-live", kind: "relates" }), accepted: false },

  // Finishing a parent (ADR 0059): accepted only against the family the sender reviewed
  { name: "a parent finishes alone, leaving its open subtask", message: finish({}), accepted: true },
  { name: "a parent finishes with its open subtask", message: finish({ scope: "family", children: [{ id: "card-child", position: "a1" }] }), accepted: true },
  { name: "finishing the family takes every open subtask", message: finish({ scope: "family" }), accepted: false },
  { name: "finishing the parent alone takes no subtask", message: finish({ children: [{ id: "card-child", position: "a1" }] }), accepted: false },
  { name: "a finish against a stale family is refused", message: finish({ expectedFamily: [] }), accepted: false },
  { name: "a finish against a stale parent placement is refused", message: finish({ expectedParentPosition: "a5" }), accepted: false },
  { name: "a finish lands in the completed column", message: finish({ columnId: "col-doing" }), accepted: false },
  { name: "an archived card cannot be finished", message: finish({ id: "card-archived", expectedParentPosition: "a1", expectedFamily: [] }), accepted: false },

  // Subtasks
  { name: "a subtask is created under a parent", message: subtask({}), accepted: true },
  { name: "a retried subtask creation is answered again", message: subtask({ id: "card-child", relationId: "relation-child", title: "Child" }), accepted: true },
  { name: "a retry with another title is not the same creation", message: subtask({ id: "card-child", relationId: "relation-child", title: "Other" }), accepted: false },
  { name: "a new subtask cannot take a link id in use", message: subtask({ relationId: "relation-child" }), accepted: false },
  { name: "a subtask cannot have subtasks", message: subtask({ parentCardId: "card-child" }), accepted: false },
  { name: "an archived card cannot get a subtask", message: subtask({ parentCardId: "card-archived" }), accepted: false },
  { name: "a missing card cannot get a subtask", message: subtask({ parentCardId: "card-gone" }), accepted: false },
  { name: "a checklist item becomes a subtask", message: subtask({ checklistItemId: "item-1", title: "Step one" }), accepted: true },
  { name: "a checklist item that changed is not converted", message: subtask({ checklistItemId: "item-1", title: "Step two" }), accepted: false },
  { name: "another card's checklist item is not converted", message: subtask({ parentCardId: "card-live", checklistItemId: "item-1", title: "Step one" }), accepted: false },

  // Links
  { name: "two cards are linked", message: link("card-live", "card-doing", "relates"), accepted: true },
  { name: "a card becomes another's subtask", message: link("card-parent", "card-live"), accepted: true },
  { name: "a subtask cannot be a parent", message: link("card-child", "card-live"), accepted: false },
  { name: "a subtask cannot take a second parent", message: link("card-live", "card-child"), accepted: false },
  { name: "a parent cannot become a subtask", message: link("card-live", "card-parent"), accepted: false },
  { name: "an archived card cannot become a subtask", message: link("card-live", "card-archived"), accepted: false },

  // Workflow roles
  { name: "an admin moves the starting role", message: workflow({}), accepted: true },
  { name: "a workflow change against stale roles is refused", message: workflow({ expectedStartingColumnId: "col-doing" }), accepted: false },
  { name: "a workflow change that saw no roles is refused", message: workflow({ expectedStartingColumnId: null, expectedCompletedColumnId: null }), accepted: false },
  { name: "the two roles need two columns", message: workflow({ startingColumnId: "col-done" }), accepted: false },
  { name: "a role needs an existing column", message: workflow({ completedColumnId: "col-gone" }), accepted: false },
  { name: "a column without a role is deleted, archiving its cards", message: m("column.delete", { id: "col-doing" }), accepted: true },
  { name: "deleting a missing column is a no-op", message: m("column.delete", { id: "col-gone" }), accepted: true },
  { name: "the starting column cannot be deleted while it holds the role", message: m("column.delete", { id: "col-todo" }), accepted: false },
  { name: "the completed column cannot be deleted while it holds the role", message: m("column.delete", { id: "col-done" }), accepted: false },

  // Comments
  { name: "a comment is posted as yourself", message: comment({}), accepted: true },
  { name: "a comment cannot be posted as someone else", message: comment({ authorId: PARITY_PEER }), accepted: false },
  { name: "a comment cannot be posted on an archived card", message: comment({ cardId: "card-archived" }), accepted: false },
  { name: "a reply needs a root comment on the same card", message: comment({ parentCommentId: "comment-archived" }), accepted: false },
  { name: "your own comment can be edited", message: m("comment.update", { id: "comment-mine", cardId: "card-live", body: "Edited", updatedAt: PARITY_NOW }), accepted: true },
  { name: "someone else's comment cannot be edited", message: m("comment.update", { id: "comment-peer", cardId: "card-live", body: "Edited", updatedAt: PARITY_NOW }), accepted: false },
  { name: "someone else's comment cannot be deleted", message: m("comment.delete", { id: "comment-peer", cardId: "card-live" }), accepted: false },
  { name: "a comment edit must name the comment's card", message: m("comment.update", { id: "comment-mine", cardId: "card-archived", body: "Edited", updatedAt: PARITY_NOW }), accepted: false },
  { name: "a comment on an archived card is read-only", message: m("comment.delete", { id: "comment-archived", cardId: "card-archived" }), accepted: false },

  // Archive and restore
  { name: "a live card is archived", message: m("card.delete", { id: "card-live" }), accepted: true },
  { name: "an archived card is restored into a column", message: m("card.restore", { id: "card-archived", columnId: "col-done", position: "a2" }), accepted: true },
  { name: "a live card cannot be restored", message: m("card.restore", { id: "card-live", columnId: "col-done", position: "a2" }), accepted: false },
  { name: "an archived card cannot be restored into a missing column", message: m("card.restore", { id: "card-archived", columnId: "col-gone", position: "a2" }), accepted: false },
  { name: "purging a live card is a no-op", message: m("card.purge", { id: "card-live" }), accepted: true },

  // Shape
  { name: "a message with a field the protocol lacks is refused", message: m("card.update", { id: "card-live", title: "Edited", boardId: "other" }), accepted: false },
  { name: "a position key past the wire's bound is refused", message: m("card.move", { id: "card-live", columnId: "col-done", position: `a${"V".repeat(64)}` }), accepted: false },
];
