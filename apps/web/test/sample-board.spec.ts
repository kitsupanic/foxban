import { expect, test } from "@playwright/test";
import { generateKeyBetween } from "fractional-indexing";
import { CommentSchema, SnapshotSchema } from "@foxban/shared";
import { createSampleBoard, SAMPLE_PEOPLE, SAMPLE_YOU } from "@foxban/shared/sample-board";
import type { Member } from "../src/lib/api";

const NOW = Date.UTC(2026, 11, 5, 9, 0, 0);
const board = createSampleBoard(NOW);

function expectOrderedKeys(rows: readonly { position: string }[]) {
  let previous: string | null = null;
  for (const { position } of rows) {
    // Throws on a malformed key or one that does not sort after the previous.
    expect(() => generateKeyBetween(previous, position)).not.toThrow();
    expect(previous === null || previous < position).toBe(true);
    previous = position;
  }
}

test("the sample board parses as a protocol snapshot", () => {
  expect(SnapshotSchema.safeParse(board.snapshot).error).toBeUndefined();
});

test("its comments parse as protocol comments and match the snapshot's counts", () => {
  for (const comment of board.comments) expect(CommentSchema.safeParse(comment).error).toBeUndefined();
  const counts: Record<string, number> = {};
  for (const comment of board.comments) {
    if (!comment.deleted) counts[comment.cardId] = (counts[comment.cardId] ?? 0) + 1;
  }
  expect(board.snapshot.commentCounts).toEqual(counts);
  const cardIds = new Set(board.snapshot.cards.map((card) => card.id));
  const commentIds = new Set(board.comments.map((comment) => comment.id));
  for (const comment of board.comments) {
    expect(cardIds.has(comment.cardId)).toBe(true);
    if (comment.parentCommentId) expect(commentIds.has(comment.parentCommentId)).toBe(true);
  }
});

test("its people are You plus two made-up teammates, usable as board members", () => {
  expect(SAMPLE_PEOPLE.map((person) => person.name)).toHaveLength(3);
  expect(SAMPLE_PEOPLE[0]).toBe(SAMPLE_YOU);
  expect(SAMPLE_YOU.name).toBe("You");
  expect(new Set(SAMPLE_PEOPLE.map((person) => person.id)).size).toBe(3);
  for (const person of SAMPLE_PEOPLE) expect(person.email).toMatch(/@example\.com$/);
  // The demo's members route answers in the web app's member shape.
  const members: Member[] = SAMPLE_PEOPLE.map((person) => ({
    ...person,
    githubLogin: null,
    avatarVersion: null,
    isAdmin: false,
    explicitRole: "member",
    workspaceRole: null,
  }));
  expect(members).toHaveLength(3);

  const ids = new Set(SAMPLE_PEOPLE.map((person) => person.id));
  for (const card of board.snapshot.cards) if (card.assigneeId) expect(ids.has(card.assigneeId)).toBe(true);
  const authors = new Set(board.comments.map((comment) => comment.authorId));
  expect(authors.has(SAMPLE_YOU.id)).toBe(false);
  expect(authors.size).toBe(2);
  for (const author of authors) expect(ids.has(author)).toBe(true);
});

test("ids are unique and every reference points at a row that exists", () => {
  const { snapshot } = board;
  const all = [
    ...snapshot.columns,
    ...snapshot.cards,
    ...snapshot.checklistItems,
    ...snapshot.relations,
    ...snapshot.labels,
    ...snapshot.cardLabels,
    ...board.comments,
  ].map((row) => row.id);
  expect(new Set(all).size).toBe(all.length);

  const columnIds = new Set(snapshot.columns.map((column) => column.id));
  const cardIds = new Set(snapshot.cards.map((card) => card.id));
  const labelIds = new Set(snapshot.labels.map((label) => label.id));
  for (const card of snapshot.cards) expect(columnIds.has(card.columnId)).toBe(true);
  for (const item of snapshot.checklistItems) expect(cardIds.has(item.cardId)).toBe(true);
  for (const relation of snapshot.relations) {
    expect(cardIds.has(relation.sourceCardId)).toBe(true);
    expect(cardIds.has(relation.targetCardId)).toBe(true);
  }
  for (const cardLabel of snapshot.cardLabels) {
    expect(cardIds.has(cardLabel.cardId)).toBe(true);
    expect(labelIds.has(cardLabel.labelId)).toBe(true);
  }
  const taskNumbers = snapshot.cards.map((card) => card.taskNumber);
  expect(new Set(taskNumbers).size).toBe(taskNumbers.length);
  expect(board.nextTaskNumber).toBe(Math.max(...taskNumbers) + 1);
});

test("positions are valid fractional keys in their listed order", () => {
  const { snapshot } = board;
  expectOrderedKeys(snapshot.columns);
  for (const column of snapshot.columns) expectOrderedKeys(snapshot.cards.filter((card) => card.columnId === column.id));
  for (const card of snapshot.cards) expectOrderedKeys(snapshot.checklistItems.filter((item) => item.cardId === card.id));
});

test("its tutorial cards cover the features, and the last card points to self-hosting", () => {
  const { snapshot } = board;
  const titles = snapshot.cards.map((card) => card.title);
  expect(titles).toContain("Drag me to Done");
  expect(titles).toContain("Open me: I have a checklist");
  expect(titles).toContain("Open this board in a second tab and move a card");
  expect(snapshot.checklistItems.length).toBeGreaterThan(0);
  expect(snapshot.cardLabels.length).toBeGreaterThan(0);
  expect(snapshot.cards.some((card) => card.dueDate !== null)).toBe(true);
  expect(snapshot.cards.some((card) => card.priority !== "medium")).toBe(true);
  expect(snapshot.cards.some((card) => card.assigneeId !== null)).toBe(true);
  expect(snapshot.relations.some((relation) => relation.kind === "subtask")).toBe(true);
  expect(snapshot.relations.some((relation) => relation.kind !== "subtask")).toBe(true);

  const lastColumn = snapshot.columns.at(-1)!;
  const last = snapshot.cards.filter((card) => card.columnId === lastColumn.id).at(-1)!;
  expect(last.title).toBe("Run your own: see the README");
});

test("its columns carry the roles of a board whose roles follow its ends: the first starts work, the last completes it", () => {
  // What the BoardDO's snapshot sends for such a board (`workflowRolesExplicit: false`).
  expect(board.snapshot.workflowRolesExplicit).toBe(false);
  expect(board.snapshot.columns.map(({ title, starting, completed }) => ({ title, starting, completed }))).toEqual([
    { title: "To do", starting: true, completed: false },
    { title: "Doing", starting: false, completed: false },
    { title: "Done", starting: false, completed: true },
  ]);
});

test("due dates are local days after the given time, early or late in the day", () => {
  // The app reads a due date as a local day, so a UTC date would be a day off somewhere in every zone.
  for (const hour of [0, 23]) {
    const { snapshot } = createSampleBoard(new Date(2026, 11, 5, hour, 30).getTime());
    const due = snapshot.cards.flatMap((card) => (card.dueDate ? [card.dueDate] : [])).sort();
    expect(due).toEqual(["2026-12-06", "2026-12-08", "2026-12-12"]);
  }
});

test("cards in the completed column are done and due dates follow the given time", () => {
  const { snapshot } = board;
  const lastColumnId = snapshot.columns.at(-1)!.id;
  for (const card of snapshot.cards) expect(card.subtaskDone).toBe(card.columnId === lastColumnId);
  const local = new Date(NOW);
  const today = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, "0")}-${String(local.getDate()).padStart(2, "0")}`;
  for (const card of snapshot.cards) if (card.dueDate) expect(card.dueDate > today).toBe(true);
  expect(createSampleBoard(NOW)).toEqual(board);
});
