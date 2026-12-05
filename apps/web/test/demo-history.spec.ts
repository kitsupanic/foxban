import { expect, test } from "@playwright/test";
import type { ActivityDetail, ClientMessage, ServerMessage } from "@foxban/shared";
import { SAMPLE_YOU } from "@foxban/shared/sample-board";
import { RECORDED_BY } from "../src/demo/card-history";
import { createDemoServer } from "../src/demo/server";
import { demoBoardId, memoryStorage, openDemoBoard, type DemoServer } from "./demo-helpers";

// Service-free (ADR 0049): card history in the demo (ADR 0132). Each change the demo server applies is recorded as
// the BoardDO would record it (apps/api/src/activity.ts), sent as `activity.recorded` and read from the card's
// activity route, after a reload too.

const NOW = Date.UTC(2026, 11, 5, 9, 0, 0);

function demo() {
  const storage = memoryStorage();
  return { storage, server: createDemoServer({ storage, now: () => NOW }), reload: () => createDemoServer({ storage, now: () => NOW }) };
}

/** The history a change's frames record, as `[cardId, detail]` pairs in order; empty when it records none. */
function recorded(frames: ServerMessage[]): [string, ActivityDetail][] {
  return frames.flatMap((frame) => (frame.type === "activity.recorded" ? frame.activities.map((activity) => [activity.cardId, activity.detail] as [string, ActivityDetail]) : []));
}

/** A card's history as its activity panel reads it. */
async function historyOf(server: DemoServer, cardId: string) {
  const response = await server.fetch(new Request(`http://localhost/boards/${await demoBoardId(server)}/cards/${cardId}/activity`));
  expect(response.status).toBe(200);
  return (await response.json()) as { activities: { cardId: string; actorId: string; sequence: number; createdAt: number; detail: ActivityDetail }[]; nextBefore: number | null; creatorId?: string | null; assigneeIds?: string[] };
}

test("a change is recorded as You, sent after its echo, and read from the card's history after a reload", async () => {
  const { server, reload } = demo();
  const board = await openDemoBoard(server);
  const rename: ClientMessage = { type: "card.update", mutationId: "m-rename", id: "sample-card-drag", title: "Dragged" };
  const frames = board.send(rename);
  expect(frames).toEqual([
    rename,
    {
      type: "activity.recorded",
      mutationId: "m-rename",
      activities: [{ id: expect.any(String), cardId: "sample-card-drag", actorId: SAMPLE_YOU.id, sequence: 1, createdAt: NOW, detail: { type: "card.renamed", before: "Drag me to Done", after: "Dragged" } }],
    },
  ]);
  const history = await historyOf(reload(), "sample-card-drag");
  expect(history.activities).toEqual(frames[1]!.type === "activity.recorded" ? frames[1]!.activities : []);
  expect(history.nextBefore).toBeNull();
});

type Case = { name: string; setup?: ClientMessage[]; change: ClientMessage; records: [string, ActivityDetail][] };

const comment = (id: string): ClientMessage => ({ type: "comment.create", mutationId: `m-${id}`, id, cardId: "sample-card-drag", authorId: SAMPLE_YOU.id, parentCommentId: null, body: "First", createdAt: NOW });
const newColumn: ClientMessage = { type: "column.create", mutationId: "m-column", id: "col-shipped", title: "Shipped", position: "a3" };

/** One change per activity kind the demo can record, on the sample board, with what the BoardDO would record for it. */
const CASES: Case[] = [
  { name: "a new card is created", change: { type: "card.create", mutationId: "m-1", id: "card-1", columnId: "sample-col-todo", title: "New", position: "a9" }, records: [["card-1", { type: "card.created" }]] },
  {
    name: "a card is renamed and its description edited in one change",
    change: { type: "card.update", mutationId: "m-1", id: "sample-card-tabs", title: "Two tabs", description: "Changed." },
    records: [
      ["sample-card-tabs", { type: "card.renamed", before: "Open this board in a second tab and move a card", after: "Two tabs" }],
      ["sample-card-tabs", { type: "description.updated" }],
    ],
  },
  { name: "a card moves to another column", change: { type: "card.move", mutationId: "m-1", id: "sample-card-drag", columnId: "sample-col-done", position: "a9" }, records: [["sample-card-drag", { type: "card.moved", fromColumn: "To do", toColumn: "Done" }]] },
  { name: "a card is reordered in its column", change: { type: "card.move", mutationId: "m-1", id: "sample-card-drag", columnId: "sample-col-todo", position: "a9" }, records: [["sample-card-drag", { type: "card.reordered", column: "To do" }]] },
  {
    name: "a family is finished: the parent and its subtask each move",
    setup: [newColumn],
    change: {
      type: "card.finish",
      mutationId: "m-1",
      id: "sample-card-epic",
      columnId: "col-shipped",
      position: "a0",
      scope: "family",
      expectedParentColumnId: "sample-col-doing",
      expectedParentPosition: "a2",
      expectedFamily: [{ id: "sample-card-subtask", parentId: "sample-card-epic", columnId: "sample-col-doing", position: "a3" }],
      children: [{ id: "sample-card-subtask", position: "a1" }],
    },
    records: [
      ["sample-card-epic", { type: "card.moved", fromColumn: "Doing", toColumn: "Shipped" }],
      ["sample-card-subtask", { type: "card.moved", fromColumn: "Doing", toColumn: "Shipped" }],
    ],
  },
  { name: "a card is reassigned", change: { type: "card.assign", mutationId: "m-1", id: "sample-card-assign", assigneeId: SAMPLE_YOU.id }, records: [["sample-card-assign", { type: "assignee.changed", beforeId: "sample-mira", afterId: SAMPLE_YOU.id }]] },
  { name: "a card is reprioritized", change: { type: "card.prioritize", mutationId: "m-1", id: "sample-card-labels", priority: "low" }, records: [["sample-card-labels", { type: "priority.changed", before: "high", after: "low" }]] },
  { name: "a card is retyped", change: { type: "card.retype", mutationId: "m-1", id: "sample-card-blocked", taskType: "task" }, records: [["sample-card-blocked", { type: "taskType.changed", before: "bug", after: "task" }]] },
  { name: "a card is rescheduled", change: { type: "card.schedule", mutationId: "m-1", id: "sample-card-labels", dueDate: null }, records: [["sample-card-labels", { type: "dueDate.changed", before: "2026-12-08", after: null }]] },
  { name: "a label is put on a card", change: { type: "label.assign", mutationId: "m-1", id: "join-1", cardId: "sample-card-tabs", labelId: "sample-label-design" }, records: [["sample-card-tabs", { type: "label.added", label: "Design" }]] },
  { name: "a label is taken off a card", change: { type: "label.unassign", mutationId: "m-1", id: "sample-card-label-1" }, records: [["sample-card-drag", { type: "label.removed", label: "Tutorial" }]] },
  {
    name: "a label is deleted from every card it is on",
    change: { type: "label.delete", mutationId: "m-1", id: "sample-label-design" },
    records: [
      ["sample-card-assign", { type: "label.removed", label: "Design" }],
      ["sample-card-labels", { type: "label.removed", label: "Design" }],
    ],
  },
  { name: "a checklist item is added", change: { type: "checklist.create", mutationId: "m-1", id: "check-1", cardId: "sample-card-checklist", text: "Mine", position: "a9" }, records: [["sample-card-checklist", { type: "checklist.added", item: "Mine" }]] },
  {
    name: "a checklist item is renamed and ticked in one change, named by its new text",
    change: { type: "checklist.update", mutationId: "m-1", id: "sample-check-1", text: "Ticked", done: true },
    records: [
      ["sample-card-checklist", { type: "checklist.renamed", before: "Tick this item", after: "Ticked" }],
      ["sample-card-checklist", { type: "checklist.completed", item: "Ticked" }],
    ],
  },
  { name: "a checklist item is reopened", change: { type: "checklist.update", mutationId: "m-1", id: "sample-check-3", done: false }, records: [["sample-card-checklist", { type: "checklist.reopened", item: "This one is already done" }]] },
  { name: "a checklist item is deleted", change: { type: "checklist.delete", mutationId: "m-1", id: "sample-check-2" }, records: [["sample-card-checklist", { type: "checklist.deleted", item: "Add an item of your own" }]] },
  {
    name: "two cards are linked, on both ends",
    change: { type: "relation.create", mutationId: "m-1", id: "rel-1", sourceCardId: "sample-card-drag", targetCardId: "sample-card-tabs", kind: "relates" },
    records: [
      ["sample-card-drag", { type: "relation.added", relationKind: "relates", side: "source", otherCardTitle: "Open this board in a second tab and move a card" }],
      ["sample-card-tabs", { type: "relation.added", relationKind: "relates", side: "target", otherCardTitle: "Drag me to Done" }],
    ],
  },
  {
    name: "two cards are unlinked, on both ends",
    change: { type: "relation.delete", mutationId: "m-1", id: "sample-relation-blocks" },
    records: [
      ["sample-card-epic", { type: "relation.removed", relationKind: "blocks", side: "source", otherCardTitle: "I'm blocked: open me to see by what" }],
      ["sample-card-blocked", { type: "relation.removed", relationKind: "blocks", side: "target", otherCardTitle: "I'm an epic with a subtask" }],
    ],
  },
  {
    name: "a checklist item becomes a subtask",
    change: { type: "subtask.create", mutationId: "m-1", id: "sub-1", parentCardId: "sample-card-checklist", relationId: "rel-sub-1", title: "Tick this item", position: "a9", checklistItemId: "sample-check-1" },
    records: [
      ["sub-1", { type: "card.created" }],
      ["sample-card-checklist", { type: "checklist.deleted", item: "Tick this item" }],
      ["sample-card-checklist", { type: "relation.added", relationKind: "subtask", side: "source", otherCardTitle: "Tick this item" }],
      ["sub-1", { type: "relation.added", relationKind: "subtask", side: "target", otherCardTitle: "Open me: I have a checklist" }],
    ],
  },
  { name: "your comment is edited", setup: [comment("c-1")], change: { type: "comment.update", mutationId: "m-1", id: "c-1", cardId: "sample-card-drag", body: "Edited", updatedAt: NOW + 1 }, records: [["sample-card-drag", { type: "comment.edited" }]] },
  { name: "your comment is deleted", setup: [comment("c-1")], change: { type: "comment.delete", mutationId: "m-1", id: "c-1", cardId: "sample-card-drag" }, records: [["sample-card-drag", { type: "comment.deleted" }]] },
];

test.describe("each change records what the BoardDO would", () => {
  for (const { name, setup = [], change, records } of CASES) {
    test(name, async () => {
      const { server, reload } = demo();
      const board = await openDemoBoard(server);
      for (const msg of setup) board.send(msg);
      expect(recorded(board.send(change))).toEqual(records);
      // Each card's history reads back what it recorded, as You, after a reload.
      const reloaded = reload();
      for (const cardId of new Set(records.map(([id]) => id))) {
        const { activities } = await historyOf(reloaded, cardId);
        expect(activities.map((activity) => [activity.cardId, activity.detail])).toEqual(records.filter(([id]) => id === cardId));
        for (const activity of activities) expect(activity.actorId).toBe(SAMPLE_YOU.id);
      }
    });
  }

  test("the cases cover every kind the demo can record: all but attachments, which it refuses, and subtask completion, which nothing records", () => {
    const covered = new Set(CASES.flatMap(({ records }) => records.map(([, detail]) => detail.type)));
    const recordable = Object.entries(RECORDED_BY)
      .filter(([kind, by]) => by.length > 0 && !kind.startsWith("attachment."))
      .map(([kind]) => kind);
    expect([...covered].sort()).toEqual(recordable.sort());
  });
});

test("a change that changes nothing a reader sees, a replayed subtask and a refused change record nothing", async () => {
  const { server } = demo();
  const board = await openDemoBoard(server);
  const subtask: ClientMessage = { type: "subtask.create", mutationId: "m-sub", id: "sub-1", parentCardId: "sample-card-epic", relationId: "rel-sub-1", title: "Sub", position: "a9" };
  board.send(subtask);
  board.send(comment("c-1"));
  const unchanged: unknown[] = [
    { type: "card.update", mutationId: "m-1", id: "sample-card-drag", title: "Drag me to Done" },
    { type: "card.move", mutationId: "m-2", id: "sample-card-drag", columnId: "sample-col-todo", position: "a0" },
    { type: "card.assign", mutationId: "m-3", id: "sample-card-assign", assigneeId: "sample-mira" },
    { type: "card.prioritize", mutationId: "m-4", id: "sample-card-labels", priority: "high" },
    { type: "checklist.update", mutationId: "m-5", id: "sample-check-3", done: true },
    // The same label again, under another join: the card already shows it.
    { type: "label.assign", mutationId: "m-6", id: "join-2", cardId: "sample-card-drag", labelId: "sample-label-tutorial" },
    { type: "comment.update", mutationId: "m-7", id: "c-1", cardId: "sample-card-drag", body: "First", updatedAt: NOW + 1 },
    { type: "column.rename", mutationId: "m-8", id: "sample-col-todo", title: "Backlog" },
    comment("c-2"),
    subtask,
    { type: "card.update", mutationId: "m-9", id: "no-such-card", title: "Ghost" },
    { type: "card.assign", mutationId: "m-10", id: "sample-card-drag", assigneeId: "a-stranger" },
  ];
  for (const msg of unchanged) expect(recorded(board.send(msg as ClientMessage)), JSON.stringify(msg)).toEqual([]);
});

test("a change's history follows its lifecycle frames and comes before a rebalance", async () => {
  const { server } = demo();
  const board = await openDemoBoard(server);
  const longKey = `a1${"V".repeat(39)}`;
  const frames = board.send({ type: "card.create", mutationId: "m-1", id: "card-long", columnId: "sample-col-done", title: "Long", position: longKey });
  expect(frames.map((frame) => frame.type)).toEqual(["card.create", "card.numbered", "activity.recorded", "positions.rebalanced"]);
});

test("a card keeps its newest 100 entries, the oldest dropped first, and other cards keep theirs", async () => {
  const { server, reload } = demo();
  const board = await openDemoBoard(server);
  board.send({ type: "card.prioritize", mutationId: "m-other", id: "sample-card-tabs", priority: "low" });
  for (let n = 1; n <= 105; n++) board.send({ type: "card.update", mutationId: `m-${n}`, id: "sample-card-drag", title: `Title ${n}` });
  const { activities } = await historyOf(reload(), "sample-card-drag");
  expect(activities).toHaveLength(100);
  expect(activities[0]!.detail).toEqual({ type: "card.renamed", before: "Title 5", after: "Title 6" });
  expect(activities.at(-1)!.detail).toEqual({ type: "card.renamed", before: "Title 104", after: "Title 105" });
  // In the order they were recorded.
  expect(activities.map((activity) => activity.sequence)).toEqual([...activities.map((activity) => activity.sequence)].sort((a, b) => a - b));
  expect((await historyOf(reload(), "sample-card-tabs")).activities.map((activity) => activity.detail)).toEqual([{ type: "priority.changed", before: "medium", after: "low" }]);
});

test("a card's first page names its creator and everyone its history assigned", async () => {
  const { server } = demo();
  const board = await openDemoBoard(server);
  board.send({ type: "card.create", mutationId: "m-1", id: "card-1", columnId: "sample-col-todo", title: "New", position: "a9", assigneeId: "sample-theo" });
  board.send({ type: "card.assign", mutationId: "m-2", id: "card-1", assigneeId: "sample-mira" });
  board.send({ type: "card.assign", mutationId: "m-3", id: "card-1", assigneeId: null });
  expect(await historyOf(server, "card-1")).toMatchObject({ nextBefore: null, creatorId: SAMPLE_YOU.id, assigneeIds: ["sample-theo", "sample-mira"] });
  // A sample card was on the board You were given, as `pnpm seed` puts it on the board of whoever runs it.
  expect(await historyOf(server, "sample-card-drag")).toEqual({ activities: [], nextBefore: null, creatorId: SAMPLE_YOU.id, assigneeIds: [] });
});

test("a card whose history outgrew its newest 100 entries still names its creator and everyone it was assigned to", async () => {
  const { server, reload } = demo();
  const board = await openDemoBoard(server);
  board.send({ type: "card.create", mutationId: "m-create", id: "card-1", columnId: "sample-col-todo", title: "New", position: "a9" });
  board.send({ type: "card.assign", mutationId: "m-theo", id: "card-1", assigneeId: "sample-theo" });
  board.send({ type: "card.assign", mutationId: "m-mira", id: "card-1", assigneeId: "sample-mira" });
  for (let n = 1; n <= 105; n++) board.send({ type: "card.update", mutationId: `m-${n}`, id: "card-1", title: `Title ${n}` });
  const history = await historyOf(reload(), "card-1");
  expect(history.activities).toHaveLength(100);
  expect(history.activities[0]!.detail).toEqual({ type: "card.renamed", before: "Title 5", after: "Title 6" });
  expect(history).toMatchObject({ nextBefore: null, creatorId: SAMPLE_YOU.id, assigneeIds: ["sample-theo", "sample-mira"] });
});

test("Start over clears every card's history, and a purged card's history goes with it", async () => {
  const { server, reload } = demo();
  const board = await openDemoBoard(server);
  board.send({ type: "card.update", mutationId: "m-1", id: "sample-card-drag", title: "Renamed" });
  board.send({ type: "card.update", mutationId: "m-2", id: "sample-card-tabs", title: "Renamed" });
  board.send({ type: "card.delete", mutationId: "m-3", id: "sample-card-tabs" });
  board.send({ type: "card.purge", mutationId: "m-4", id: "sample-card-tabs" });
  expect((await historyOf(reload(), "sample-card-tabs")).activities).toEqual([]);
  expect((await historyOf(reload(), "sample-card-drag")).activities).toHaveLength(1);

  server.startOver();
  expect((await historyOf(reload(), "sample-card-drag")).activities).toEqual([]);
});
