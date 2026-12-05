import { expect, test } from "@playwright/test";
import type { ClientMessage } from "@foxban/shared";
import { createSampleBoard } from "@foxban/shared/sample-board";
import { createDemoServer } from "../src/demo/server";
import { openDemoStorage } from "../src/demo/storage";
import { demoBoardId, memoryStorage, openDemoBoard, snapshotOf, type DemoServer } from "./demo-helpers";
import type { DemoChannel, TabMessage } from "../src/demo/tabs";

// Service-free (ADR 0049): the demo server driven the way the web client drives it (ADR 0132). Socket messages
// and REST requests go in; frames, REST answers and what a fresh demo server over the same storage sees come out.

const NOW = Date.UTC(2026, 11, 5, 9, 0, 0);
const sample = createSampleBoard(NOW);

/**
 * The visitor's tabs, as `BroadcastChannel` links them: each tab's end hears a copy of what every other
 * tab posts, never its own. `tab()` is one more tab's demo server over the shared storage.
 */
function tabs() {
  const storage = memoryStorage();
  const ends = new Set<{ receive?: (message: TabMessage) => void }>();
  const tab = () => {
    const end: { receive?: (message: TabMessage) => void } = {};
    ends.add(end);
    const channel: DemoChannel = {
      post: (message) => {
        for (const other of ends) if (other !== end) other.receive?.(structuredClone(message));
      },
      listen: (receive) => void (end.receive = receive),
    };
    const startedOverElsewhere = { count: 0 };
    const server = createDemoServer({ storage, channel, now: () => NOW, onOtherTabStartedOver: () => void startedOverElsewhere.count++ });
    return { server, startedOverElsewhere };
  };
  return { storage, tab };
}

/** The card as a fresh board socket on `server` sees it. */
const cardIn = async (server: DemoServer, cardId: string) => (await snapshotOf(server)).cards.find((card) => card.id === cardId);

test("a new visitor's board socket opens on a snapshot of the sample board", async () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const board = await openDemoBoard(server);
  expect(board.frames).toEqual([sample.snapshot]);
});

const MOVE: ClientMessage = { type: "card.move", mutationId: "m-move-1", id: "sample-card-drag", columnId: "sample-col-done", position: "a1" };

test("a card move is echoed to the sender as its confirmation", async () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const board = await openDemoBoard(server);
  board.send(MOVE);
  // Its card history follows (demo-history.spec.ts).
  expect(board.frames.slice(1)).toEqual([MOVE, expect.objectContaining({ type: "activity.recorded", mutationId: MOVE.mutationId })]);
});

test("a moved card stays moved for a fresh demo server over the same storage, as after a reload", async () => {
  const storage = memoryStorage();
  const first = createDemoServer({ storage, now: () => NOW });
  (await openDemoBoard(first)).send(MOVE);

  const reloaded = createDemoServer({ storage, now: () => NOW + 60_000 });
  expect(await cardIn(reloaded, "sample-card-drag")).toMatchObject({ columnId: "sample-col-done", position: "a1" });
});

test("a board saved under another storage version is replaced by the sample board", async () => {
  const storage = memoryStorage();
  const first = createDemoServer({ storage, now: () => NOW });
  (await openDemoBoard(first)).send(MOVE);
  const [key, raw] = [...storage.items][0]!;
  storage.setItem(key, JSON.stringify({ ...JSON.parse(raw), version: 0, board: { something: "older" } }));

  const reloaded = createDemoServer({ storage, now: () => NOW });
  expect(await snapshotOf(reloaded)).toEqual(sample.snapshot);
});

test("unreadable storage is replaced by the sample board", async () => {
  const storage = memoryStorage();
  createDemoServer({ storage, now: () => NOW });
  const [key] = [...storage.items.keys()];
  storage.setItem(key!, "{not json");
  const server = createDemoServer({ storage, now: () => NOW });
  expect(await snapshotOf(server)).toEqual(sample.snapshot);
});

test("Start over restores the sample board, for this demo server and after a reload", async () => {
  const storage = memoryStorage();
  const server = createDemoServer({ storage, now: () => NOW });
  (await openDemoBoard(server)).send(MOVE);
  server.startOver();
  expect(await snapshotOf(server)).toEqual(sample.snapshot);
  const reloaded = createDemoServer({ storage, now: () => NOW });
  expect(await snapshotOf(reloaded)).toEqual(sample.snapshot);
});

test("attachments are refused with their mutation id as not available in the demo", async () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const board = await openDemoBoard(server);
  board.send({ type: "attachment.create", mutationId: "m-attach-1", id: "attachment-1", cardId: "sample-card-drag", fileName: "notes.txt", contentType: "text/plain", size: 12 });
  board.send({ type: "attachment.delete", mutationId: "m-attach-2", id: "attachment-1" });
  expect(board.frames.slice(1)).toEqual([
    { type: "error", mutationId: "m-attach-1", message: expect.stringContaining("not available in the demo") },
    { type: "error", mutationId: "m-attach-2", message: expect.stringContaining("not available in the demo") },
  ]);
});

test("an invalid message is refused with its mutation id and changes nothing", async () => {
  const storage = memoryStorage();
  const server = createDemoServer({ storage, now: () => NOW });
  const board = await openDemoBoard(server);
  board.send({ type: "card.move", mutationId: "m-bad-1", id: "sample-card-drag" });
  expect(board.frames.slice(1)).toEqual([{ type: "error", mutationId: "m-bad-1", message: expect.any(String) }]);
  expect(await cardIn(createDemoServer({ storage, now: () => NOW }), "sample-card-drag")).toMatchObject({ columnId: "sample-col-todo" });
});

test("presence answers with only You, online", () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const frames: unknown[] = [];
  server.connect("ws://localhost/presence/ws?realtimeVersion=15", (raw) => frames.push(JSON.parse(raw)));
  expect(frames).toEqual([{ type: "presence.snapshot", members: [{ userId: "sample-you", online: true, lastSeenAt: NOW, timezone: null }] }]);
});

test("the board page's REST reads answer as the instance would", async () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const get = async (path: string) => {
    const response = await server.fetch(new Request(`http://localhost${path}`));
    return { status: response.status, body: await response.json() };
  };
  const id = await demoBoardId(server);
  expect(await get("/me")).toMatchObject({ status: 200, body: { id: "sample-you", name: "You" } });
  expect(await get(`/boards/${id}`)).toMatchObject({ status: 200, body: { id, key: "DEMO", name: sample.board.name } });
  expect((await get("/boards/by-key/demo")).status).toBe(200);
  expect((await get("/boards/by-key/OTHER")).status).toBe(404);
  expect((await get(`/boards/${id}/members`)).body.members.map((member: { name: string }) => member.name)).toEqual(["Mira Okafor", "Theo Lindqvist", "You"]);
  expect((await get("/workspaces")).body.workspaces).toHaveLength(1);
  expect((await get("/boards")).body).toHaveLength(1);
  const comments = (await get(`/boards/${id}/cards/sample-card-comments/comments`)).body;
  expect(comments.comments.map((comment: { id: string }) => comment.id).sort()).toEqual(["sample-comment-1", "sample-comment-2"]);
  expect(comments.nextBefore).toBeNull();
  expect((await get(`/boards/${id}/development`)).body).toEqual({ cards: [] });
  expect((await get(`/boards/${id}/connected-repos`)).body).toEqual({ repos: [] });
  expect((await get(`/boards/${id}/cards/sample-card-drag/development`)).body).toEqual({ pullRequests: [], branches: [] });
});

test("a change made in another tab reaches this tab's board socket as a frame from another client", async () => {
  const { tab } = tabs();
  const [first, second] = [tab(), tab()];
  const mover = await openDemoBoard(first.server);
  const watcher = await openDemoBoard(second.server);
  mover.send(MOVE);
  // The move's own mutation id, which this tab never sent: its client applies it as someone else's change, and records its history.
  expect(watcher.frames.slice(1)).toEqual([MOVE, expect.objectContaining({ type: "activity.recorded", mutationId: MOVE.mutationId })]);
});

test("a tab's next change is saved on top of another tab's, so a reload shows both", async () => {
  const { storage, tab } = tabs();
  const [first, second] = [tab(), tab()];
  (await openDemoBoard(first.server)).send(MOVE);
  (await openDemoBoard(second.server)).send({ type: "card.move", mutationId: "m-move-2", id: "sample-card-tabs", columnId: "sample-col-doing", position: "a1" });

  const reloaded = createDemoServer({ storage, now: () => NOW });
  expect(await cardIn(reloaded, "sample-card-drag")).toMatchObject({ columnId: "sample-col-done" });
  expect(await cardIn(reloaded, "sample-card-tabs")).toMatchObject({ columnId: "sample-col-doing" });
});

test("Start over in one tab reloads the others, which serve the sample board until the reload lands", async () => {
  const { tab } = tabs();
  const [first, second] = [tab(), tab()];
  (await openDemoBoard(first.server)).send(MOVE);
  first.server.startOver();
  expect(second.startedOverElsewhere.count).toBe(1);
  // The tab that started over reloads itself (the banner does).
  expect(first.startedOverElsewhere.count).toBe(0);
  expect(await snapshotOf(second.server)).toEqual(sample.snapshot);
});

test("a change another tab refused is not heard by this one", async () => {
  const { tab } = tabs();
  const [first, second] = [tab(), tab()];
  const watcher = await openDemoBoard(second.server);
  (await openDemoBoard(first.server)).send({ type: "card.move", mutationId: "m-bad-1", id: "sample-card-drag" });
  expect(watcher.frames.slice(1)).toEqual([]);
});

test("a change the browser's storage has no room for is refused to its sender, changes nothing and reaches no other tab", async () => {
  const { storage, tab } = tabs();
  const [first, second] = [tab(), tab()];
  const sender = await openDemoBoard(first.server);
  const watcher = await openDemoBoard(second.server);
  const setItem = storage.setItem;
  storage.setItem = () => {
    throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  };
  sender.send(MOVE);
  expect(sender.frames.slice(1)).toEqual([{ type: "error", mutationId: MOVE.mutationId, message: "The demo's browser storage is full. Use Start over." }]);
  expect(watcher.frames.slice(1)).toEqual([]);
  expect(await cardIn(first.server, "sample-card-drag")).toMatchObject({ columnId: "sample-col-todo" });

  // With room again, the next change is saved without the refused one.
  storage.setItem = setItem;
  sender.send({ type: "card.move", mutationId: "m-move-2", id: "sample-card-tabs", columnId: "sample-col-doing", position: "a1" });
  const reloaded = createDemoServer({ storage, now: () => NOW });
  expect(await cardIn(reloaded, "sample-card-drag")).toMatchObject({ columnId: "sample-col-todo" });
  expect(await cardIn(reloaded, "sample-card-tabs")).toMatchObject({ columnId: "sample-col-doing" });
});

test("a REST write is refused as not available in the demo, and changes nothing", async () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const id = await demoBoardId(server);
  const writes = [
    new Request(`http://localhost/boards/${id}/members`, { method: "POST", body: JSON.stringify({ userId: "someone" }) }),
    new Request(`http://localhost/boards/${id}/connected-repos`, { method: "PUT", body: "{}" }),
    new Request("http://localhost/workspaces/demo-workspace/invites", { method: "POST", body: "{}" }),
    new Request(`http://localhost/boards/${id}`, { method: "PATCH", body: JSON.stringify({ name: "Renamed" }) }),
    new Request("http://localhost/mcp/tokens", { method: "DELETE" }),
  ];
  for (const request of writes) {
    const response = await server.fetch(request);
    expect(response.status, `${request.method} ${request.url}`).toBe(403);
    expect(await response.json()).toEqual({ error: "Not available in the demo." });
  }
  const board = await server.fetch(new Request(`http://localhost/boards/${id}`));
  expect(((await board.json()) as { name: string }).name).toBe(sample.board.name);
});

const blocked = (): never => {
  throw new DOMException("The operation is insecure.", "SecurityError");
};

test("with the browser's storage blocked, the demo runs on the sample board without keeping changes", async () => {
  const server = createDemoServer({ storage: openDemoStorage(blocked), now: () => NOW });
  const board = await openDemoBoard(server);
  expect(board.frames).toEqual([sample.snapshot]);
  expect(board.send(MOVE)[0]).toEqual(MOVE);
});

test("with storage that refuses every save, the demo still opens and applies changes, without keeping them", async () => {
  const storage = { ...memoryStorage(), setItem: () => void blocked() };
  const server = createDemoServer({ storage, now: () => NOW });
  const board = await openDemoBoard(server);
  expect(board.frames).toEqual([sample.snapshot]);
  expect(board.send(MOVE)[0]).toEqual(MOVE);
  expect(await snapshotOf(createDemoServer({ storage, now: () => NOW }))).toEqual(sample.snapshot);
});
