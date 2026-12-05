/**
 * Accept/refuse cases that the BoardDO (apps/api/src/mutation-gate.ts and board-mutations.ts) and the demo's copy of
 * its rules (apps/web/src/demo/board-mutations.ts, ADR 0132) must answer alike. Each suite builds `PARITY_BOARD` its
 * own way, sends one case's message as `PARITY_YOU` at `PARITY_NOW`, and checks only accepted or refused, not the
 * wording: apps/api/test/mutation-parity.test.ts and apps/web/test/mutation-parity.spec.ts.
 *
 * Rules the demo does not keep are not here: the comment clock (ADR 0077) and the size and row bounds past the protocol
 * schema. Nor is an assignee's board membership, which the BoardDO checks outside the mutation pipeline.
 */

/** The sender: the demo's "You". */
export const PARITY_YOU = "sample-you";
/** A teammate, who wrote one comment. */
export const PARITY_PEER = "sample-mira";
export const PARITY_NOW = Date.UTC(2026, 11, 5, 9, 0, 0);

/** The starting board: two columns, a live card and an archived one, comments on each, one label. */
export const PARITY_BOARD = {
  columns: [
    { id: "col-todo", title: "To do", position: "a0", starting: true, completed: false },
    { id: "col-done", title: "Done", position: "a1", starting: false, completed: true },
  ],
  /** `archived` cards were archived from their `columnId`. */
  cards: [
    { id: "card-live", columnId: "col-todo", title: "Live", position: "a0", taskNumber: 1, archived: false },
    { id: "card-archived", columnId: "col-todo", title: "Archived", position: "a1", taskNumber: 2, archived: true },
  ],
  comments: [
    { id: "comment-mine", cardId: "card-live", authorId: PARITY_YOU },
    { id: "comment-peer", cardId: "card-live", authorId: PARITY_PEER },
    { id: "comment-archived", cardId: "card-archived", authorId: PARITY_YOU },
  ],
  labels: [{ id: "label-1", name: "Bug", color: "red" }],
  nextTaskNumber: 3,
} as const;

export type ParityCase = { name: string; message: Record<string, unknown>; accepted: boolean };

const m = (type: string, fields: Record<string, unknown>) => ({ type, mutationId: `m-${type}`, ...fields });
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
