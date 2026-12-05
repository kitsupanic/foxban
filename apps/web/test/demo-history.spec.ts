import { expect, test } from "@playwright/test";
import type { ActivityDetail, ClientMessage, ServerMessage } from "@foxban/shared";
import { SAMPLE_YOU } from "@foxban/shared/sample-board";
import { demo, demoBoardId, NOW, openDemoBoard, type DemoServer } from "./demo-helpers";

// Service-free (ADR 0049): card history in the demo (ADR 0132), sent as `activity.recorded` and read from the card's
// activity route, after a reload too. What each change records is the shared parity table's
// (packages/shared/test/history-parity.ts, run by history-parity.spec.ts); this file covers what only the demo does.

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

const comment = (id: string): ClientMessage => ({ type: "comment.create", mutationId: `m-${id}`, id, cardId: "sample-card-drag", authorId: SAMPLE_YOU.id, parentCommentId: null, body: "First", createdAt: NOW });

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
