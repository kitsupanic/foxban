import { expect, test } from "@playwright/test";
import type { Card, CardImported } from "@foxban/shared";
import { applyMutation, type BoardState } from "../src/lib/apply-mutation";

function card(id: string, title = id): Card {
  return {
    id,
    columnId: "col-a",
    title,
    description: "",
    position: "a0",
    taskNumber: 1,
    assigneeId: null,
    priority: "medium",
    taskType: "task",
    dueDate: null,
    subtaskDone: false,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function board(): BoardState {
  return {
    workflowRolesExplicit: false,
    columns: [{ id: "col-a", title: "A", position: "a0" }],
    cards: [card("other")],
    archivedCards: [],
    checklistItems: [{ id: "chk-other", cardId: "other", text: "Keep", done: false, position: "a0" }],
    attachments: [],
    comments: [],
    commentCounts: { other: 2 },
    relations: [],
    labels: [{ id: "lbl-bug", name: "Bug", color: "red" }],
    cardLabels: [{ id: "cl-other", cardId: "other", labelId: "lbl-bug" }],
  };
}

const frame: CardImported = {
  type: "card.imported",
  card: card("moved", "Moved"),
  checklistItems: [{ id: "chk-new", cardId: "moved", text: "New step", done: true, position: "a0" }],
  attachments: [{ id: "att-new", cardId: "moved", fileName: "a.png", contentType: "image/png", size: 10 }],
  commentCount: 3,
  labels: [
    { id: "lbl-bug", name: "Bug", color: "red" },
    { id: "lbl-ux", name: "UX", color: "blue" },
  ],
  cardLabels: [{ id: "cl-new", cardId: "moved", labelId: "lbl-ux" }],
};

test("an imported card absent from the board is installed with all its rows", () => {
  const after = applyMutation(board(), frame, "board");
  expect(after.cards.map((c) => c.id)).toEqual(["other", "moved"]);
  expect(after.checklistItems.map((i) => i.id)).toEqual(["chk-other", "chk-new"]);
  expect(after.attachments.map((a) => a.id)).toEqual(["att-new"]);
  expect(after.commentCounts).toEqual({ other: 2, moved: 3 });
  expect(after.labels.map((l) => l.id)).toEqual(["lbl-bug", "lbl-ux"]);
  expect(after.cardLabels.map((j) => j.id)).toEqual(["cl-other", "cl-new"]);
});

test("an imported card replaces a stale copy and its rows without duplicates", () => {
  const stale = board();
  stale.cards.push(card("moved", "Stale"));
  stale.archivedCards.push({ ...card("moved", "Archived"), archivedAt: 1, archivedColumnTitle: "A" });
  stale.checklistItems.push({ id: "chk-old", cardId: "moved", text: "Old step", done: false, position: "a0" });
  stale.attachments.push({ id: "att-old", cardId: "moved", fileName: "old.txt", contentType: "text/plain", size: 1 });
  stale.commentCounts.moved = 9;
  stale.cardLabels.push({ id: "cl-old", cardId: "moved", labelId: "lbl-bug" });

  const after = applyMutation(stale, frame, "board");
  expect(after.cards.filter((c) => c.id === "moved")).toEqual([frame.card]);
  expect(after.archivedCards).toEqual([]);
  expect(after.checklistItems.map((i) => i.id)).toEqual(["chk-other", "chk-new"]);
  expect(after.attachments.map((a) => a.id)).toEqual(["att-new"]);
  expect(after.commentCounts).toEqual({ other: 2, moved: 3 });
  expect(after.labels.map((l) => l.id)).toEqual(["lbl-bug", "lbl-ux"]);
  expect(after.cardLabels.map((j) => j.id)).toEqual(["cl-other", "cl-new"]);

  // A frame with no comments drops the stale count rather than keeping it.
  const quiet = applyMutation(stale, { ...frame, commentCount: 0 }, "board");
  expect(quiet.commentCounts).toEqual({ other: 2 });
});
