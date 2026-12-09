import { expect, test } from "@playwright/test";
import type { Active, Over } from "@dnd-kit/core";
import type { Card } from "@foxban/shared";
import { dragAnnouncements } from "../src/lib/drag-announcements";
import type { BoardState } from "../src/lib/apply-mutation";

const card = (id: string, title: string, position: string, columnId: string): Card => ({
  id,
  title,
  position,
  columnId,
  description: "",
  taskNumber: 1,
  taskType: "task",
  priority: "medium",
  assigneeId: null,
  dueDate: null,
  subtaskDone: false,
  createdAt: 1,
  updatedAt: 1,
});
const state: BoardState = {
  workflowRolesExplicit: true,
  columns: [
    { id: "todo", title: "Todo", position: "a0", starting: true },
    { id: "work", title: "Doing", position: "a1" },
    { id: "done", title: "Done", position: "a2", completed: true },
  ],
  cards: [
    card("c1", "Write docs", "a0", "todo"),
    card("c2", "Fix bug", "a1", "todo"),
    card("c3", "Ship", "a2", "todo"),
    card("w1", "Review", "a0", "work"),
    card("w2", "Child", "a1", "work"),
    card("w3", "Other child", "a2", "work"),
  ],
  relations: [
    { id: "r1", kind: "subtask", sourceCardId: "w1", targetCardId: "w2" },
    { id: "r2", kind: "subtask", sourceCardId: "w1", targetCardId: "w3" },
  ],
  archivedCards: [],
  checklistItems: [],
  attachments: [],
  comments: [],
  commentCounts: {},
  labels: [],
  cardLabels: [],
};
const announcements = dragAnnouncements(() => ({ state }));
// Only the fields the announcements read.
const active = (id: string, type: "card" | "column") => ({ id, data: { current: { type } } }) as unknown as Active;
const over = (id: string) => ({ id }) as unknown as Over;

test("lifting names the card or column, not its id", () => {
  expect(announcements.onDragStart({ active: active("c1", "card") })).toBe('Picked up card "Write docs".');
  expect(announcements.onDragStart({ active: active("work", "column") })).toBe('Picked up column "Doing".');
});

test("over a card or a column's tail names the column and the landing position", () => {
  expect(announcements.onDragOver({ active: active("c1", "card"), over: over("c3") })).toBe(
    'Card "Write docs" is over column "Todo", position 3 of 3.',
  );
  expect(announcements.onDragOver({ active: active("c3", "card"), over: over("c1") })).toBe(
    'Card "Ship" is over column "Todo", position 1 of 3.',
  );
  // Root peers only: the child under "Review" is not a position of its own.
  expect(announcements.onDragOver({ active: active("c1", "card"), over: over("column-drop:work") })).toBe(
    'Card "Write docs" is over column "Doing", position 2 of 2.',
  );
  expect(announcements.onDragOver({ active: active("c1", "card"), over: over("column-drop:done") })).toBe(
    'Card "Write docs" is over column "Done", position 1 of 1.',
  );
});

test("a subtask names the parent it stays under", () => {
  expect(announcements.onDragOver({ active: active("w2", "card"), over: over("w3") })).toBe(
    'Card "Child" is over column "Doing", position 2 of 2 under card "Review".',
  );
});

test("a lift's first over, its own body, stays quiet so the pick-up is heard", () => {
  const fresh = dragAnnouncements(() => ({ state }));
  fresh.onDragStart({ active: active("c1", "card") });
  expect(fresh.onDragOver({ active: active("c1", "card"), over: over("c1") })).toBeUndefined();
  expect(fresh.onDragOver({ active: active("c1", "card"), over: over("c2") })).toBe(
    'Card "Write docs" is over column "Todo", position 2 of 3.',
  );
  expect(fresh.onDragOver({ active: active("c1", "card"), over: over("c1") })).toBe(
    'Card "Write docs" is over its current position.',
  );
});

test("a drop that changes nothing says so", () => {
  expect(announcements.onDragOver({ active: active("c1", "card"), over: null })).toBe(
    'Card "Write docs" is no longer over a drop position.',
  );
  expect(announcements.onDragEnd({ active: active("c1", "card"), over: null })).toBe(
    'Card "Write docs" was dropped in its current position.',
  );
});

test("columns announce their position along the board", () => {
  expect(announcements.onDragOver({ active: active("todo", "column"), over: over("done") })).toBe(
    'Column "Todo" is over position 3 of 3.',
  );
  expect(announcements.onDragEnd({ active: active("done", "column"), over: over("todo") })).toBe(
    'Column "Done" was dropped at position 1 of 3.',
  );
  expect(announcements.onDragEnd({ active: active("done", "column"), over: over("done") })).toBe(
    'Column "Done" was dropped in its current position.',
  );
});

test("drop and cancel name the card", () => {
  expect(announcements.onDragEnd({ active: active("c1", "card"), over: over("column-drop:done") })).toBe(
    'Card "Write docs" was dropped at column "Done", position 1 of 1.',
  );
  expect(announcements.onDragCancel({ active: active("c1", "card"), over: null })).toBe(
    'Dragging was cancelled. Card "Write docs" returned to its original position.',
  );
});

test("with no board loaded nothing is announced", () => {
  const empty = dragAnnouncements(() => ({ state: undefined }));
  expect(empty.onDragStart({ active: active("c1", "card") })).toBeUndefined();
});
