import { expect, test } from "@playwright/test";
import type { Card } from "@foxban/shared";
import { applyMutation, type BoardState } from "../src/lib/apply-mutation";

function card(id: string, columnId: string, subtaskDone: boolean): Card {
  return {
    id,
    columnId,
    title: id,
    description: "",
    position: "a0",
    taskNumber: 1,
    assigneeId: null,
    priority: "medium",
    taskType: "task",
    dueDate: null,
    subtaskDone,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

/** An automatic board: col-a starts work, col-c finishes it. */
function board(): BoardState {
  return {
    workflowRolesExplicit: false,
    columns: [
      { id: "col-a", title: "A", position: "a0", starting: true, completed: false },
      { id: "col-b", title: "B", position: "a1", starting: false, completed: false },
      { id: "col-c", title: "C", position: "a2", starting: false, completed: true },
    ],
    cards: [card("in-a", "col-a", false), card("in-b", "col-b", false), card("in-c", "col-c", true)],
    archivedCards: [],
    checklistItems: [],
    attachments: [],
    comments: [],
    commentCounts: {},
    relations: [],
    labels: [],
    cardLabels: [],
  };
}

test("a column move that keeps the roles keeps every card and role column object", () => {
  const before = board();
  const after = applyMutation(before, { type: "column.move", mutationId: "m", id: "col-b", position: "a1V" }, "board");
  after.cards.forEach((c, i) => expect(c).toBe(before.cards[i]));
  expect(after.columns.find((c) => c.id === "col-a")).toBe(before.columns[0]);
  expect(after.columns.find((c) => c.id === "col-c")).toBe(before.columns[2]);
});

test("a column move that changes the roles copies only the cards whose completion changed", () => {
  const before = board();
  const after = applyMutation(before, { type: "column.move", mutationId: "m", id: "col-a", position: "a3" }, "board");
  const byId = new Map(after.cards.map((c) => [c.id, c]));
  expect(byId.get("in-a")).not.toBe(before.cards[0]);
  expect(byId.get("in-a")!.subtaskDone).toBe(true);
  expect(byId.get("in-b")).toBe(before.cards[1]);
  expect(byId.get("in-c")).not.toBe(before.cards[2]);
  expect(byId.get("in-c")!.subtaskDone).toBe(false);
  expect(after.columns.map((c) => [c.id, c.starting, c.completed])).toEqual(
    expect.arrayContaining([
      ["col-a", false, true],
      ["col-b", true, false],
      ["col-c", false, false],
    ]),
  );
});
