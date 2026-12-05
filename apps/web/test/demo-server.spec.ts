import { expect, test } from "@playwright/test";
import { ServerMessageSchema, type ClientMessage, type ServerMessage } from "@foxban/shared";
import { createSampleBoard } from "@foxban/shared/sample-board";
import { createDemoServer, type DemoStorage } from "../src/demo/server";
import type { DemoChannel, TabMessage } from "../src/demo/tabs";

// Service-free (ADR 0049): the demo server driven the way the web client drives it (ADR 0132). Socket messages
// and REST requests go in; frames, REST answers and what a fresh demo server over the same storage sees come out.

const NOW = Date.UTC(2026, 11, 5, 9, 0, 0);
const sample = createSampleBoard(NOW);

function memoryStorage(): DemoStorage & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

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

/** Opens the board socket the way `useBoardSocket` does and collects every frame the server sends. */
function openBoard(server: ReturnType<typeof createDemoServer>, boardId: string) {
  const frames: ServerMessage[] = [];
  const connection = server.connect(`ws://localhost/boards/${boardId}/ws?realtimeVersion=15`, (raw) => {
    const parsed = ServerMessageSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error(`the client would reject this frame: ${raw}`);
    frames.push(parsed.data);
  });
  if (!connection) throw new Error("the board socket did not connect");
  return { frames, send: (msg: ClientMessage | Record<string, unknown>) => connection.receive(JSON.stringify(msg)) };
}

async function boardId(server: ReturnType<typeof createDemoServer>): Promise<string> {
  const response = await server.fetch(new Request("http://localhost/boards/by-key/DEMO"));
  expect(response.status).toBe(200);
  return ((await response.json()) as { id: string }).id;
}

function snapshotOf(frames: ServerMessage[]) {
  const snapshot = frames.find((frame) => frame.type === "snapshot");
  if (!snapshot || snapshot.type !== "snapshot") throw new Error("no snapshot");
  return snapshot;
}

const cardIn = (frames: ServerMessage[], cardId: string) => snapshotOf(frames).cards.find((card) => card.id === cardId);

test("a new visitor's board socket opens on a snapshot of the sample board", async () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const board = openBoard(server, await boardId(server));
  expect(board.frames).toEqual([sample.snapshot]);
});

const MOVE: ClientMessage = { type: "card.move", mutationId: "m-move-1", id: "sample-card-drag", columnId: "sample-col-done", position: "a1" };

test("a card move is echoed to the sender as its confirmation", async () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const board = openBoard(server, await boardId(server));
  board.send(MOVE);
  // Its card history follows (demo-history.spec.ts).
  expect(board.frames.slice(1)).toEqual([MOVE, expect.objectContaining({ type: "activity.recorded", mutationId: MOVE.mutationId })]);
});

test("a moved card stays moved for a fresh demo server over the same storage, as after a reload", async () => {
  const storage = memoryStorage();
  const first = createDemoServer({ storage, now: () => NOW });
  openBoard(first, await boardId(first)).send(MOVE);

  const reloaded = createDemoServer({ storage, now: () => NOW + 60_000 });
  const board = openBoard(reloaded, await boardId(reloaded));
  expect(cardIn(board.frames, "sample-card-drag")).toMatchObject({ columnId: "sample-col-done", position: "a1" });
});

test("a board saved under another storage version is replaced by the sample board", async () => {
  const storage = memoryStorage();
  const first = createDemoServer({ storage, now: () => NOW });
  openBoard(first, await boardId(first)).send(MOVE);
  const [key, raw] = [...storage.items][0]!;
  storage.setItem(key, JSON.stringify({ ...JSON.parse(raw), version: 0, board: { something: "older" } }));

  const reloaded = createDemoServer({ storage, now: () => NOW });
  const board = openBoard(reloaded, await boardId(reloaded));
  expect(snapshotOf(board.frames)).toEqual(sample.snapshot);
});

test("unreadable storage is replaced by the sample board", async () => {
  const storage = memoryStorage();
  createDemoServer({ storage, now: () => NOW });
  const [key] = [...storage.items.keys()];
  storage.setItem(key!, "{not json");
  const server = createDemoServer({ storage, now: () => NOW });
  expect(snapshotOf(openBoard(server, await boardId(server)).frames)).toEqual(sample.snapshot);
});

test("Start over restores the sample board, for this demo server and after a reload", async () => {
  const storage = memoryStorage();
  const server = createDemoServer({ storage, now: () => NOW });
  const id = await boardId(server);
  openBoard(server, id).send(MOVE);
  server.startOver();
  expect(snapshotOf(openBoard(server, id).frames)).toEqual(sample.snapshot);
  const reloaded = createDemoServer({ storage, now: () => NOW });
  expect(snapshotOf(openBoard(reloaded, id).frames)).toEqual(sample.snapshot);
});

test("attachments are refused with their mutation id as not available in the demo", async () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const board = openBoard(server, await boardId(server));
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
  const id = await boardId(server);
  const board = openBoard(server, id);
  board.send({ type: "card.move", mutationId: "m-bad-1", id: "sample-card-drag" });
  expect(board.frames.slice(1)).toEqual([{ type: "error", mutationId: "m-bad-1", message: expect.any(String) }]);
  expect(cardIn(openBoard(createDemoServer({ storage, now: () => NOW }), id).frames, "sample-card-drag")).toMatchObject({ columnId: "sample-col-todo" });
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
  const id = await boardId(server);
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
  const id = await boardId(first.server);
  const mover = openBoard(first.server, id);
  const watcher = openBoard(second.server, id);
  mover.send(MOVE);
  // The move's own mutation id, which this tab never sent: its client applies it as someone else's change, and records its history.
  expect(watcher.frames.slice(1)).toEqual([MOVE, expect.objectContaining({ type: "activity.recorded", mutationId: MOVE.mutationId })]);
});

test("a tab's next change is saved on top of another tab's, so a reload shows both", async () => {
  const { storage, tab } = tabs();
  const [first, second] = [tab(), tab()];
  const id = await boardId(first.server);
  openBoard(first.server, id).send(MOVE);
  openBoard(second.server, id).send({ type: "card.move", mutationId: "m-move-2", id: "sample-card-tabs", columnId: "sample-col-doing", position: "a1" });

  const reloaded = openBoard(createDemoServer({ storage, now: () => NOW }), id);
  expect(cardIn(reloaded.frames, "sample-card-drag")).toMatchObject({ columnId: "sample-col-done" });
  expect(cardIn(reloaded.frames, "sample-card-tabs")).toMatchObject({ columnId: "sample-col-doing" });
});

test("Start over in one tab reloads the others, which serve the sample board until the reload lands", async () => {
  const { tab } = tabs();
  const [first, second] = [tab(), tab()];
  const id = await boardId(first.server);
  openBoard(first.server, id).send(MOVE);
  first.server.startOver();
  expect(second.startedOverElsewhere.count).toBe(1);
  // The tab that started over reloads itself (the banner does).
  expect(first.startedOverElsewhere.count).toBe(0);
  expect(snapshotOf(openBoard(second.server, id).frames)).toEqual(sample.snapshot);
});

test("a change another tab refused is not heard by this one", async () => {
  const { tab } = tabs();
  const [first, second] = [tab(), tab()];
  const id = await boardId(first.server);
  const watcher = openBoard(second.server, id);
  openBoard(first.server, id).send({ type: "card.move", mutationId: "m-bad-1", id: "sample-card-drag" });
  expect(watcher.frames.slice(1)).toEqual([]);
});

test("a change the browser's storage has no room for is refused to its sender, changes nothing and reaches no other tab", async () => {
  const { storage, tab } = tabs();
  const [first, second] = [tab(), tab()];
  const id = await boardId(first.server);
  const sender = openBoard(first.server, id);
  const watcher = openBoard(second.server, id);
  const setItem = storage.setItem;
  storage.setItem = () => {
    throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  };
  sender.send(MOVE);
  expect(sender.frames.slice(1)).toEqual([{ type: "error", mutationId: MOVE.mutationId, message: "The demo's browser storage is full. Use Start over." }]);
  expect(watcher.frames.slice(1)).toEqual([]);
  expect(cardIn(openBoard(first.server, id).frames, "sample-card-drag")).toMatchObject({ columnId: "sample-col-todo" });

  // With room again, the next change is saved without the refused one.
  storage.setItem = setItem;
  sender.send({ type: "card.move", mutationId: "m-move-2", id: "sample-card-tabs", columnId: "sample-col-doing", position: "a1" });
  const reloaded = openBoard(createDemoServer({ storage, now: () => NOW }), id);
  expect(cardIn(reloaded.frames, "sample-card-drag")).toMatchObject({ columnId: "sample-col-todo" });
  expect(cardIn(reloaded.frames, "sample-card-tabs")).toMatchObject({ columnId: "sample-col-doing" });
});

test("a REST write is refused as not available in the demo, and changes nothing", async () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const id = await boardId(server);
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
