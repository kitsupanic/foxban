import { expect, test } from "@playwright/test";
import type { ClientMessage, ServerMessage } from "@foxban/shared";
import { createSampleBoard } from "@foxban/shared/sample-board";
import { createDemoServer } from "../src/demo/server";
import { DEMO_STORAGE_KEY, type DemoStorage } from "../src/demo/storage";
import { DEMO_BOARD_ID } from "../src/demo/board-messages";
import type { DemoChannel, TabMessage } from "../src/demo/tabs";
import { BOARD_AUTHORED_RESYNC_CLOSE } from "../src/lib/access-attempt";
import { demoBoardId, memoryStorage, openDemoBoard, snapshotOf, type DemoServer } from "./demo-helpers";

// Service-free (ADR 0049): the demo server driven the way the web client drives it (ADR 0132). Socket messages
// and REST requests go in; frames, REST answers and what a fresh demo server over the same storage sees come out.

const NOW = Date.UTC(2026, 11, 5, 9, 0, 0);
const sample = createSampleBoard(NOW);

/**
 * `storage` as a tab in another process can read it: another tab's save reaches it only at `catchUp()`, even when
 * that tab's message already has. Its own saves it reads at once.
 */
function lagging(storage: DemoStorage) {
  const shown = new Map<string, string | null>();
  const view: DemoStorage = {
    getItem: (key) => {
      if (!shown.has(key)) shown.set(key, storage.getItem(key));
      return shown.get(key) ?? null;
    },
    setItem: (key, value) => {
      storage.setItem(key, value);
      shown.set(key, value);
    },
    removeItem: (key) => {
      storage.removeItem(key);
      shown.set(key, null);
    },
  };
  return { view, catchUp: () => shown.clear() };
}

/**
 * The visitor's tabs, as `BroadcastChannel` links them: each tab's end hears a copy of what every other
 * tab posts, never its own. `tab()` is one more tab's demo server over the shared storage. With `late`, a
 * message waits until `deliver()`, as one does while the other tab is still busy. A tab opened `behind` reads
 * the others' saves only at its `catchUp()`, so their messages reach it ahead of their saves.
 */
function tabs({ late = false, storage = memoryStorage() }: { late?: boolean; storage?: DemoStorage } = {}) {
  const ends = new Set<{ receive?: (message: TabMessage) => void }>();
  const pending: (() => void)[] = [];
  const tab = ({ behind = false } = {}) => {
    const { view, catchUp } = behind ? lagging(storage) : { view: storage, catchUp: () => {} };
    const end: { receive?: (message: TabMessage) => void } = {};
    ends.add(end);
    const channel: DemoChannel = {
      post: (message) => {
        for (const other of ends) {
          if (other === end) continue;
          const copy = structuredClone(message);
          if (late) pending.push(() => other.receive?.(copy));
          else other.receive?.(copy);
        }
      },
      listen: (receive) => void (end.receive = receive),
    };
    const reloads = { count: 0 };
    const server = createDemoServer({ storage: view, channel, now: () => NOW, onBoardReplaced: () => void reloads.count++ });
    return { server, reloads, catchUp };
  };
  /** Delivers the waiting messages, in the order they were posted or, as tabs in other processes may hear them, the reverse. */
  const deliver = ({ newestFirst = false } = {}) => {
    const messages = pending.splice(0);
    for (const message of newestFirst ? messages.reverse() : messages) message();
  };
  return { storage, tab, deliver };
}

/** The card as a fresh board socket on `server` sees it. */
const cardIn = async (server: DemoServer, cardId: string) => (await snapshotOf(server)).cards.find((card) => card.id === cardId);

test("a new visitor's board socket opens on a snapshot of the sample board", async () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const board = await openDemoBoard(server);
  expect(board.frames).toEqual([sample.snapshot]);
});

const MOVE: ClientMessage = { type: "card.move", mutationId: "m-move-1", id: "sample-card-drag", columnId: "sample-col-done", position: "a1" };
/** A move of another card. */
const MOVE_TABS: ClientMessage = { type: "card.move", mutationId: "m-move-2", id: "sample-card-tabs", columnId: "sample-col-doing", position: "a1" };
/** A rename of the first card. */
const RENAME: ClientMessage = { type: "card.update", mutationId: "m-rename-1", id: "sample-card-drag", title: "Dragged" };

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

test("the board is saved under a key naming its storage version, so a build that stores another shape keeps its own", async () => {
  const storage = memoryStorage();
  (await openDemoBoard(createDemoServer({ storage, now: () => NOW }))).send(MOVE);
  const stored = JSON.parse(storage.getItem("foxban-demo-board-v3") ?? "null") as { board: { state: { cards: { id: string; columnId: string }[] } } } | null;
  expect(stored?.board.state.cards.find((card) => card.id === "sample-card-drag")?.columnId).toBe("sample-col-done");
});

test("a saved board whose comments or history no longer parse is replaced by the sample board", async () => {
  const storage = memoryStorage();
  const server = createDemoServer({ storage, now: () => NOW });
  (await openDemoBoard(server)).send({ type: "card.update", mutationId: "m-rename", id: "sample-card-drag", title: "Dragged" });
  const good = storage.getItem(DEMO_STORAGE_KEY)!;
  const broken = (change: (board: { state: { comments: unknown[] }; history: unknown[] }) => void) => {
    const stored = JSON.parse(good);
    change(stored.board);
    storage.setItem(DEMO_STORAGE_KEY, JSON.stringify(stored));
  };
  broken((board) => void (board.state.comments[0] = { id: "c-1", cardId: "sample-card-drag" }));
  expect(await snapshotOf(createDemoServer({ storage, now: () => NOW }))).toEqual(sample.snapshot);
  broken((board) => void (board.history[0] = { id: "a-1", cardId: "sample-card-drag", detail: { type: "card.renamed" } }));
  expect(await snapshotOf(createDemoServer({ storage, now: () => NOW }))).toEqual(sample.snapshot);
});

test("unreadable storage is replaced by the sample board", async () => {
  const storage = memoryStorage();
  createDemoServer({ storage, now: () => NOW });
  storage.setItem(DEMO_STORAGE_KEY, "{not json");
  const server = createDemoServer({ storage, now: () => NOW });
  expect(await snapshotOf(server)).toEqual(sample.snapshot);
});

/** One tab's demo server over `storage`, counting the reloads it asks the page for. */
function reloading(storage: DemoStorage) {
  const reloads = { count: 0 };
  return { reloads, server: createDemoServer({ storage, now: () => NOW, onBoardReplaced: () => void reloads.count++ }) };
}

test("a board that vanishes mid-session (site data cleared) reloads the page instead of being replaced behind it", async () => {
  const storage = memoryStorage();
  const { server, reloads } = reloading(storage);
  const board = await openDemoBoard(server);
  storage.removeItem(DEMO_STORAGE_KEY);

  expect(board.send(MOVE)).toEqual([{ type: "error", mutationId: MOVE.mutationId, message: expect.any(String) }]);
  expect(reloads.count).toBe(1);
  // Not the sample board, saved under the open page: the reload starts it.
  expect(storage.getItem(DEMO_STORAGE_KEY)).toBeNull();
  await expect(server.fetch(new Request(`http://localhost/boards/${DEMO_BOARD_ID}/cards/sample-card-drag/comments`))).rejects.toThrow();
  expect(reloads.count).toBe(2);
});

test("a saved board that turns unreadable mid-session reloads the page", async () => {
  const storage = memoryStorage();
  const { server, reloads } = reloading(storage);
  storage.setItem(DEMO_STORAGE_KEY, "{not json");
  expect(() => server.connect(`ws://localhost/boards/${DEMO_BOARD_ID}/ws?realtimeVersion=15`, { send: () => {}, close: () => {} })).toThrow();
  expect(reloads.count).toBe(1);
  expect(storage.getItem(DEMO_STORAGE_KEY)).toBe("{not json");
});

test("a board another tab started fresh after the site data was cleared reloads this page, which showed the old one", async () => {
  const storage = memoryStorage();
  const { server, reloads } = reloading(storage);
  const board = await openDemoBoard(server);
  board.send(MOVE);
  storage.removeItem(DEMO_STORAGE_KEY);
  // A tab opened since starts on the sample board.
  createDemoServer({ storage, now: () => NOW });

  expect(board.send(MOVE_TABS)).toEqual([{ type: "error", mutationId: MOVE_TABS.mutationId, message: expect.any(String) }]);
  expect(reloads.count).toBe(1);
  expect(await cardIn(createDemoServer({ storage, now: () => NOW }), "sample-card-tabs")).toMatchObject({ columnId: "sample-col-todo" });
});

test("a tab that only watched reloads when the board it showed was started fresh behind it", async () => {
  const { storage, tab } = tabs();
  const mover = tab();
  const watcher = tab();
  const watching = await openDemoBoard(watcher.server);
  (await openDemoBoard(mover.server)).send(MOVE);
  storage.removeItem(DEMO_STORAGE_KEY);
  // A tab opened since starts on the sample board.
  createDemoServer({ storage, now: () => NOW });

  expect(watching.send(MOVE_TABS)).toEqual([{ type: "error", mutationId: MOVE_TABS.mutationId, message: expect.any(String) }]);
  expect(watcher.reloads.count).toBe(1);
  expect(await cardIn(createDemoServer({ storage, now: () => NOW }), "sample-card-tabs")).toMatchObject({ columnId: "sample-col-todo" });
});

/** Four changes to the sample board, each saved as the next revision. */
const FOUR_CHANGES: ClientMessage[] = [MOVE, MOVE_TABS, RENAME, { type: "card.update", mutationId: "m-rename-2", id: "sample-card-tabs", title: "Tabbed" }];

test("a tab whose board vanished reloads on its next request, even once the board started since has more revisions than it read", async () => {
  const { storage, tab, deliver } = tabs({ late: true });
  const watcher = tab();
  const watching = await openDemoBoard(watcher.server);
  const mover = await openDemoBoard(tab().server);
  for (const change of FOUR_CHANGES.slice(0, 3)) mover.send(change);
  deliver();
  // The site's data is cleared; the moving tab reloads onto a fresh sample board and changes it four times.
  storage.removeItem(DEMO_STORAGE_KEY);
  const fresh = await openDemoBoard(tab().server);
  for (const change of FOUR_CHANGES) fresh.send(change);

  // Before this tab hears of them: saved over the board this page shows, they would carry it on over one it never showed.
  expect(watching.send({ ...RENAME, mutationId: "m-rename-3" })).toEqual([{ type: "error", mutationId: "m-rename-3", message: expect.any(String) }]);
  expect(watcher.reloads.count).toBe(1);
  const heard = watching.frames.length;
  deliver();
  expect(watching.frames.slice(heard)).toEqual([]);
});

test("a tab whose board vanished applies none of the frames of the board started since, though they number past its own", async () => {
  const { storage, tab } = tabs();
  const watcher = tab();
  const watching = await openDemoBoard(watcher.server);
  const mover = await openDemoBoard(tab().server);
  for (const change of FOUR_CHANGES.slice(0, 3)) mover.send(change);
  // This tab's socket holds revision 3.
  const heard = watching.frames.length;
  storage.removeItem(DEMO_STORAGE_KEY);
  const fresh = await openDemoBoard(tab().server);
  for (const change of FOUR_CHANGES) fresh.send(change);

  // The fresh board's fourth change would land on the old board as if it were the next one.
  expect(watching.frames.slice(heard)).toEqual([]);
  expect(watcher.reloads.count).toBeGreaterThan(0);
});

test("Start over saves a board under a new id, so a tab further along the old board than this one reloads onto it", async () => {
  const storage = memoryStorage();
  const stale = createDemoServer({ storage, now: () => NOW });
  const busy = reloading(storage);
  const busyBoard = await openDemoBoard(busy.server);
  busyBoard.send(MOVE);
  busyBoard.send(MOVE_TABS);
  expect(stale.startOver()).toBe(true);
  // Not more changes to the board the busy tab shows: its next change is refused, and the page reloads.
  expect(busyBoard.send(RENAME)).toEqual([{ type: "error", mutationId: RENAME.mutationId, message: expect.any(String) }]);
  expect(busy.reloads.count).toBe(1);
  expect(await snapshotOf(stale)).toEqual(sample.snapshot);
});

test("a path with a malformed escape answers not found", async () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const response = await server.fetch(new Request(`http://localhost/boards/${DEMO_BOARD_ID}/cards/%E0/comments`));
  expect(response.status).toBe(404);
});

test("Start over restores the sample board, for this demo server and after a reload", async () => {
  const storage = memoryStorage();
  const server = createDemoServer({ storage, now: () => NOW });
  (await openDemoBoard(server)).send(MOVE);
  expect(server.startOver()).toBe(true);
  expect(await snapshotOf(server)).toEqual(sample.snapshot);
  const reloaded = createDemoServer({ storage, now: () => NOW });
  expect(await snapshotOf(reloaded)).toEqual(sample.snapshot);
});

test("a Start over the browser's storage refuses says so, and changes nothing in any tab", async () => {
  const { storage, tab } = tabs();
  const [first, second] = [tab(), tab()];
  (await openDemoBoard(first.server)).send(MOVE);
  const { setItem } = storage;
  storage.setItem = () => {
    throw new DOMException("The operation is insecure.", "SecurityError");
  };
  expect(first.server.startOver()).toBe(false);
  expect(second.reloads.count).toBe(0);
  storage.setItem = setItem;
  expect(await cardIn(first.server, "sample-card-drag")).toMatchObject({ columnId: "sample-col-done" });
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

test("a change the demo fails on is refused to its sender alone, with its mutation id, and changes nothing", async () => {
  const storage = memoryStorage();
  let broken = false;
  // Anything the change runs into that throws: here the clock it is recorded at.
  const server = createDemoServer({
    storage,
    now: () => {
      if (broken) throw new Error("the clock broke");
      return NOW;
    },
  });
  const sender = await openDemoBoard(server);
  const watcher = await openDemoBoard(server);
  broken = true;
  expect(sender.send(MOVE)).toEqual([{ type: "error", mutationId: MOVE.mutationId, message: expect.any(String) }]);
  expect(watcher.frames.slice(1)).toEqual([]);
  expect(await cardIn(createDemoServer({ storage, now: () => NOW }), "sample-card-drag")).toMatchObject({ columnId: "sample-col-todo" });
});

test("a board socket the demo fails to open hears nothing afterwards", async () => {
  const storage = memoryStorage();
  const server = createDemoServer({ storage, now: () => NOW });
  const board = await openDemoBoard(server);
  // The site's data blocked mid-session, then allowed again.
  const { getItem, setItem } = storage;
  storage.getItem = storage.setItem = () => {
    throw new DOMException("The operation is insecure.", "SecurityError");
  };
  const heard: string[] = [];
  expect(() => server.connect(`ws://localhost/boards/${DEMO_BOARD_ID}/ws?realtimeVersion=15`, { send: (frame) => void heard.push(frame), close: () => {} })).toThrow();
  Object.assign(storage, { getItem, setItem });
  board.send(MOVE);
  expect(heard).toEqual([]);
});

test("presence answers with only You, online", () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const frames: unknown[] = [];
  server.connect("ws://localhost/presence/ws?realtimeVersion=15", { send: (raw) => void frames.push(JSON.parse(raw)), close: () => {} });
  expect(frames).toEqual([{ type: "presence.snapshot", members: [{ userId: "sample-you", online: true, lastSeenAt: NOW, timezone: null }] }]);
});

test("the board page's REST reads answer as the instance would", async () => {
  const server = createDemoServer({ storage: memoryStorage(), now: () => NOW });
  const get = async (path: string) => {
    const response = await server.fetch(new Request(`http://localhost${path}`));
    // Each read below checks its own route's shape.
    return { status: response.status, body: (await response.json()) as any };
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

test("REST reads that show nothing of the board leave the saved board unread", async () => {
  const storage = memoryStorage();
  const server = createDemoServer({ storage, now: () => NOW });
  const id = await demoBoardId(server);
  let reads = 0;
  const getItem = storage.getItem;
  storage.getItem = (key) => (reads++, getItem(key));
  for (const path of ["/me", "/workspaces", "/workspaces/demo-workspace", "/boards", "/boards/by-key/DEMO", `/boards/${id}`, `/boards/${id}/members`, `/boards/${id}/development`, `/boards/${id}/connected-repos`, `/boards/${id}/cards/sample-card-drag/development`]) {
    expect((await server.fetch(new Request(`http://localhost${path}`))).status, path).toBe(200);
  }
  expect(reads).toBe(0);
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

test("two tabs that change the board before hearing each other both keep their change after a reload", async () => {
  const { storage, tab, deliver } = tabs({ late: true });
  const [first, second] = [tab(), tab()];
  const watcher = await openDemoBoard(second.server);
  (await openDemoBoard(first.server)).send(MOVE);
  watcher.send(MOVE_TABS);
  deliver();

  const reloaded = createDemoServer({ storage, now: () => NOW });
  expect(await cardIn(reloaded, "sample-card-drag")).toMatchObject({ columnId: "sample-col-done" });
  expect(await cardIn(reloaded, "sample-card-tabs")).toMatchObject({ columnId: "sample-col-doing" });
  expect(await cardIn(second.server, "sample-card-tabs")).toMatchObject({ columnId: "sample-col-doing" });
});

test("a change saved on top of another tab's this socket has not heard resyncs it onto a snapshot holding both, which the late frames skip", async () => {
  const { tab, deliver } = tabs({ late: true });
  const [first, second] = [tab(), tab()];
  const watcher = await openDemoBoard(second.server);
  (await openDemoBoard(first.server)).send(MOVE);
  // Frames of this change would land on a board without the other tab's move, which was never saved.
  expect(watcher.send(MOVE_TABS)).toEqual([]);
  expect(watcher.closes).toEqual([BOARD_AUTHORED_RESYNC_CLOSE]);

  // Reopened, as the client does after that close.
  const reopened = await openDemoBoard(second.server);
  const cards = reopened.frames[0]?.type === "snapshot" ? reopened.frames[0].cards : [];
  expect(cards.find((card) => card.id === "sample-card-drag")).toMatchObject({ columnId: "sample-col-done" });
  expect(cards.find((card) => card.id === "sample-card-tabs")).toMatchObject({ columnId: "sample-col-doing" });
  deliver();
  expect(reopened.frames.slice(1)).toEqual([]);
  expect(watcher.frames.slice(1)).toEqual([]);
});

test("a board socket opened after another tab saved a change, before its message lands, does not get the change twice", async () => {
  const { tab, deliver } = tabs({ late: true });
  const [first, second] = [tab(), tab()];
  (await openDemoBoard(first.server)).send({ type: "comment.create", mutationId: "m-c-1", id: "c-1", cardId: "sample-card-drag", authorId: "sample-you", parentCommentId: null, body: "Hi", createdAt: NOW });
  const watcher = await openDemoBoard(second.server);
  expect(watcher.frames[0]).toMatchObject({ type: "snapshot", commentCounts: { "sample-card-drag": 1 } });
  deliver();
  // A second comment.create would count the comment twice.
  expect(watcher.frames.slice(1)).toEqual([]);
});

test("a tab that hears another tab's change before the change saved under it resyncs its board socket instead of applying it", async () => {
  const { tab, deliver } = tabs({ late: true });
  const [first, second, third] = [tab(), tab(), tab()];
  const watcher = await openDemoBoard(third.server);
  (await openDemoBoard(first.server)).send(MOVE);
  (await openDemoBoard(second.server)).send(MOVE_TABS);
  deliver({ newestFirst: true });
  expect(watcher.frames.slice(1)).toEqual([]);
  expect(watcher.closes).toEqual([BOARD_AUTHORED_RESYNC_CLOSE]);
});

test("two tabs that create a card before hearing each other number them apart", async () => {
  const { tab, deliver } = tabs({ late: true });
  const [first, second] = [tab(), tab()];
  const create = (id: string): ClientMessage => ({ type: "card.create", mutationId: `m-${id}`, id, columnId: "sample-col-todo", title: id, position: "a9" });
  const numbered = (frames: ServerMessage[]) => frames.flatMap((frame) => (frame.type === "card.numbered" ? [frame.taskNumber] : []));
  const one = numbered((await openDemoBoard(first.server)).send(create("card-1")));
  const two = numbered((await openDemoBoard(second.server)).send(create("card-2")));
  deliver();
  expect(one).toEqual([sample.nextTaskNumber]);
  expect(two).toEqual([sample.nextTaskNumber + 1]);
});

test("a tab's REST reads see another tab's change before its message lands", async () => {
  const { tab } = tabs({ late: true });
  const [first, second] = [tab(), tab()];
  (await openDemoBoard(first.server)).send({ type: "comment.create", mutationId: "m-c-1", id: "c-1", cardId: "sample-card-drag", authorId: "sample-you", parentCommentId: null, body: "Hi", createdAt: NOW });
  const response = await second.server.fetch(new Request(`http://localhost/boards/${await demoBoardId(second.server)}/cards/sample-card-drag/comments`));
  expect(((await response.json()) as { comments: { id: string }[] }).comments.map((comment) => comment.id)).toEqual(["c-1"]);
});

test("a tab that hears another tab's change before its save reaches this tab reads the board it has, without reloading", async () => {
  const { tab } = tabs();
  const first = tab();
  const second = tab({ behind: true });
  const watcher = await openDemoBoard(second.server);
  (await openDemoBoard(first.server)).send({ type: "comment.create", mutationId: "m-c-1", id: "c-1", cardId: "sample-card-drag", authorId: "sample-you", parentCommentId: null, body: "Hi", createdAt: NOW });
  expect(watcher.frames[1]).toMatchObject({ type: "comment.create", id: "c-1" });
  // The client reads the card's comments again on that frame: an open card or draft must survive it.
  const comments = async () => {
    const response = await second.server.fetch(new Request(`http://localhost/boards/${DEMO_BOARD_ID}/cards/sample-card-drag/comments`));
    return ((await response.json()) as { comments: { id: string }[] }).comments.map((comment) => comment.id);
  };
  expect(await comments()).toEqual([]);
  expect(second.reloads.count).toBe(0);
  second.catchUp();
  expect(await comments()).toEqual(["c-1"]);
});

test("a tab that has not heard of another's Start over yet does not bring the old board back, nor change the fresh one", async () => {
  const { storage, tab, deliver } = tabs({ late: true });
  const [first, second] = [tab(), tab()];
  const watcher = await openDemoBoard(second.server);
  (await openDemoBoard(first.server)).send(MOVE);
  // This tab heard the move, but not yet the Start over after it.
  deliver();
  first.server.startOver();
  // Made on the board this page shows, which the fresh one replaced: refused, and the page reloads.
  expect(watcher.send(MOVE_TABS)).toEqual([{ type: "error", mutationId: MOVE_TABS.mutationId, message: expect.any(String) }]);
  expect(second.reloads.count).toBe(1);
  deliver();

  expect(await snapshotOf(createDemoServer({ storage, now: () => NOW }))).toEqual(sample.snapshot);
});

test("Start over in one tab reloads the others, which make no change on the fresh board until the reload lands", async () => {
  const { tab } = tabs();
  const [first, second] = [tab(), tab()];
  const watcher = await openDemoBoard(second.server);
  const mover = await openDemoBoard(first.server);
  mover.send(MOVE);
  first.server.startOver();
  expect(second.reloads.count).toBe(1);
  // The tab that started over reloads itself (the banner does); meanwhile its sockets reopen on the fresh board.
  expect(first.reloads.count).toBe(0);
  expect(mover.closes).toEqual([BOARD_AUTHORED_RESYNC_CLOSE]);
  expect(await snapshotOf(first.server)).toEqual(sample.snapshot);
  // A page whose reload has not landed (or was cancelled, a draft open) still shows the old board.
  expect(watcher.send(MOVE_TABS)).toEqual([{ type: "error", mutationId: MOVE_TABS.mutationId, message: expect.any(String) }]);
  expect(second.reloads.count).toBe(2);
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

test("with the browser's storage blocked, the demo runs on the sample board without keeping changes, and alone", async () => {
  const posted: TabMessage[] = [];
  const server = createDemoServer({ storage: blocked, channel: () => ({ post: (message) => void posted.push(message), listen: () => {} }), now: () => NOW });
  const board = await openDemoBoard(server);
  expect(board.frames).toEqual([sample.snapshot]);
  expect(board.send(MOVE)[0]).toEqual(MOVE);
  expect(posted).toEqual([]);
});

test("a browser that gives no line between tabs keeps the board in memory, since its other tabs would show a shared one stale", async () => {
  const storage = memoryStorage();
  const server = createDemoServer({ storage: () => storage, channel: blocked, now: () => NOW });
  const board = await openDemoBoard(server);
  expect(board.frames).toEqual([sample.snapshot]);
  expect(board.send(MOVE)[0]).toEqual(MOVE);
  expect(storage.getItem(DEMO_STORAGE_KEY)).toBeNull();
});

test("tabs whose storage refuses every save each run alone: they share no board, so they hear nothing of each other", async () => {
  const { tab } = tabs({ storage: { ...memoryStorage(), setItem: () => void blocked() } });
  const [first, second] = [tab(), tab()];
  const watcher = await openDemoBoard(second.server);
  (await openDemoBoard(first.server)).send(MOVE);
  first.server.startOver();
  expect(watcher.frames.slice(1)).toEqual([]);
  expect(second.reloads.count).toBe(0);
});

test("with storage that refuses every save, the demo still opens and applies changes, without keeping them", async () => {
  const storage = { ...memoryStorage(), setItem: () => void blocked() };
  const server = createDemoServer({ storage, now: () => NOW });
  const board = await openDemoBoard(server);
  expect(board.frames).toEqual([sample.snapshot]);
  expect(board.send(MOVE)[0]).toEqual(MOVE);
  expect(await snapshotOf(createDemoServer({ storage, now: () => NOW }))).toEqual(sample.snapshot);
});
