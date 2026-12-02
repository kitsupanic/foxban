import { expect, test } from "@playwright/test";
import { createElement, act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Card, ClientMessage, ServerMessage } from "@foxban/shared";
import type { BoardState } from "../src/lib/apply-mutation";
import type { MutationSettledStatus } from "../src/lib/socket";

// Service-free (ADR 0049): `useBoardSocket` under react-dom in Node with a fake WebSocket. A reconnected
// socket still holds the previous socket's base state, so a write made before its own snapshot lands
// would be settled as "not confirmed" by that snapshot: it is refused instead. Only that first snapshot
// settles; a later one on the same socket (after a card import) leaves what is in flight pending.

class FakeSocket {
  static readonly OPEN = 1;
  static last: FakeSocket | null = null;
  readyState = 0;
  sent: ClientMessage[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as ClientMessage);
  }
  closeCode: number | undefined;
  close(code?: number) {
    this.closeCode = code;
    this.readyState = 3;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  receive(message: ServerMessage) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

function fakeContainer() {
  const noop = () => {};
  const view = { document: { activeElement: null }, HTMLIFrameElement: class {} };
  const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, defaultView: view };
  return { nodeType: 1, nodeName: "DIV", tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, addEventListener: noop, removeEventListener: noop };
}

const g = globalThis as Record<string, unknown>;
// Reconnect delays are jittered (0.5–1.5x); a fixed draw of 0.5 keeps them at their base so these real-timer waits hold.
const random = Math.random;
test.beforeAll(() => {
  Math.random = () => 0.5;
  g.window = globalThis;
  g.location = { protocol: "http:", host: "localhost" };
  g.WebSocket = FakeSocket;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const windowBus = new EventTarget();
  g.addEventListener = windowBus.addEventListener.bind(windowBus);
  g.removeEventListener = windowBus.removeEventListener.bind(windowBus);
  g.dispatchEvent = windowBus.dispatchEvent.bind(windowBus);
  g.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
});
test.afterAll(() => {
  Math.random = random;
  for (const key of ["window", "location", "WebSocket", "IS_REACT_ACT_ENVIRONMENT", "addEventListener", "removeEventListener", "dispatchEvent", "document"]) delete g[key];
});

const snapshot: ServerMessage = {
  type: "snapshot", workflowRolesExplicit: false, columns: [], cards: [], archivedCards: [],
  checklistItems: [], attachments: [], commentCounts: {}, relations: [], labels: [], cardLabels: [],
};
const column: ClientMessage = { type: "column.create", mutationId: "m1", id: "col-a", title: "A", position: "a1" };

const wait = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

test("a mutation is refused between socket open and its snapshot, on first connect and on reconnect", async () => {
  const { createRoot } = await import("react-dom/client");
  const { useBoardSocket } = await import("../src/lib/socket");
  const socket: { current: ReturnType<typeof useBoardSocket> | null } = { current: null };
  const boardId = crypto.randomUUID();
  function Probe() {
    socket.current = useBoardSocket(boardId);
    return null;
  }
  const root = createRoot(fakeContainer() as unknown as Element);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Probe)));
  });
  await wait(5);

  const first = FakeSocket.last!;
  await act(async () => first.open());
  expect(socket.current!.sendMutation(column)).toBe(false);
  await act(async () => first.receive(snapshot));
  expect(socket.current!.sendMutation(column)).toBe(true);
  expect(first.sent).toHaveLength(1);

  // The previous base state survives the drop: only the new socket's own snapshot reopens writes.
  await act(async () => first.onclose?.({ code: 1006 }));
  await wait(600);
  const second = FakeSocket.last!;
  expect(second).not.toBe(first);
  await act(async () => second.open());
  expect(socket.current!.sendMutation({ ...column, mutationId: "m2" })).toBe(false);
  expect(second.sent).toHaveLength(0);
  await act(async () => second.receive(snapshot));
  expect(socket.current!.sendMutation({ ...column, mutationId: "m2" })).toBe(true);
  expect(second.sent).toHaveLength(1);

  await act(async () => root.unmount());
});

const columnId = "col-a";
const card = (id: string): Card => ({
  id, columnId, title: id, description: "", position: "a0", taskNumber: 1, assigneeId: null, priority: "medium",
  taskType: "task", dueDate: null, subtaskDone: false, createdAt: 1, updatedAt: 1,
});
const boardSnapshot = (cards: Card[] = []): ServerMessage => ({
  type: "snapshot", workflowRolesExplicit: false, columns: [{ id: columnId, title: "A", position: "a0" }], cards, archivedCards: [],
  checklistItems: [], attachments: [], commentCounts: {}, relations: [], labels: [], cardLabels: [],
});
const createCard = (id: string): ClientMessage => ({ type: "card.create", mutationId: crypto.randomUUID(), id, columnId, title: id, position: "a1" });

async function mountBoard(cards: Card[] = []) {
  const { createRoot } = await import("react-dom/client");
  const { useBoardSocket } = await import("../src/lib/socket");
  const { boardQueryKey } = await import("../src/lib/board-cache");
  const socket: { current: ReturnType<typeof useBoardSocket> | null } = { current: null };
  const boardId = crypto.randomUUID();
  function Probe() {
    socket.current = useBoardSocket(boardId);
    return null;
  }
  const queryClient = new QueryClient();
  const root = createRoot(fakeContainer() as unknown as Element);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Probe)));
  });
  await wait(5);
  const ws = FakeSocket.last!;
  await act(async () => {
    ws.open();
    ws.receive(boardSnapshot(cards));
  });
  /** Sends a subscribed write, as a creation dialog does, and records every outcome it is told. */
  const send = async (msg: ClientMessage) => {
    const outcomes: MutationSettledStatus[] = [];
    await act(async () => {
      socket.current!.subscribeMutation(msg.mutationId, ({ status }) => outcomes.push(status));
      expect(socket.current!.sendMutation(msg)).toBe(true);
    });
    return outcomes;
  };
  const cardIds = () => queryClient.getQueryData<BoardState>(boardQueryKey(boardId))!.cards.map((c) => c.id).sort();
  return { ws, socket, send, cardIds, unmount: () => act(() => root.unmount()) };
}

test("a later snapshot on the same socket leaves an in-flight create pending, and its late echo accepts it", async () => {
  const { ws, send, cardIds, unmount } = await mountBoard();
  const create = createCard("mine");
  const outcomes = await send(create);

  // A peer moved a card in from another board: the board sends every open socket a fresh snapshot.
  await act(async () => ws.receive(boardSnapshot([card("imported")])));
  expect(outcomes).toEqual([]);
  expect(cardIds()).toEqual(["imported", "mine"]);
  expect(ws.readyState).toBe(FakeSocket.OPEN);

  await act(async () => ws.receive(create as ServerMessage));
  expect(outcomes).toEqual(["accepted"]);
  expect(cardIds()).toEqual(["imported", "mine"]);
  await unmount();
});

test("a write kept across a later snapshot still times out on its own timer", async () => {
  const { ws, send, cardIds, unmount } = await mountBoard();
  const outcomes = await send(createCard("late"));
  await act(async () => ws.receive(boardSnapshot([card("imported")])));
  await wait(5_100);
  expect(outcomes).toEqual(["timeout"]);
  expect(cardIds()).toEqual(["imported"]);
  await unmount();
});

test("the first snapshot after a reconnect still settles each tracked write, once", async () => {
  const { ws, send, unmount } = await mountBoard();
  const kept = await send(createCard("kept"));
  const lost = await send(createCard("lost"));
  await act(async () => ws.onclose?.({ code: 1006 }));
  await wait(600);
  const reconnected = FakeSocket.last!;
  expect(reconnected).not.toBe(ws);
  await act(async () => {
    reconnected.open();
    reconnected.receive(boardSnapshot([card("kept")]));
  });
  expect(kept).toEqual(["uncertain", "accepted"]);
  expect(lost).toEqual(["uncertain", "verified-retry"]);
  await unmount();
});

test("a reconnect snapshot tells a card save that was lost from one the card was written over since", async () => {
  /** Saves the card's description, drops the socket before any echo, and reconnects to `after`. */
  const settle = async (after: Partial<Card>) => {
    const { ws, socket, unmount } = await mountBoard([card("c")]);
    const outcomes: { status: MutationSettledStatus; error?: string }[] = [];
    await act(async () => {
      socket.current!.subscribeMutation("save", ({ status, error }) => outcomes.push({ status, error }));
      expect(socket.current!.sendMutation({ type: "card.update", mutationId: "save", id: "c", description: "Mine" })).toBe(true);
    });
    await act(async () => ws.onclose?.({ code: 1006 }));
    await wait(600);
    await act(async () => {
      FakeSocket.last!.open();
      FakeSocket.last!.receive(boardSnapshot([{ ...card("c"), ...after }]));
    });
    await unmount();
    return outcomes;
  };

  // Untouched: the save never landed, so a retry overwrites nothing.
  expect(await settle({})).toEqual([{ status: "uncertain" }, { status: "verified-retry" }]);
  // It landed and nothing wrote over it.
  expect(await settle({ description: "Mine", updatedAt: 2 })).toEqual([{ status: "uncertain" }, { status: "accepted" }]);
  // A peer saved over it, maybe after it landed: settled with the reason, never as a plain "retry".
  const overwritten = await settle({ description: "Peer", updatedAt: 2 });
  expect(overwritten.map((outcome) => outcome.status)).toEqual(["uncertain", "rejected"]);
  expect(overwritten[1]!.error).toMatch(/changed after this save was sent/);
});

test("two instant-mutation timeouts in a row with no server frame between them close the socket to resync", async () => {
  const { ws, socket, unmount } = await mountBoard();
  const instant = async (id: string) => {
    await act(async () => {
      expect(socket.current!.sendMutation(createCard(id))).toBe(true);
    });
    await wait(5_100);
  };
  await instant("a");
  expect(ws.readyState).toBe(FakeSocket.OPEN);
  // Any frame proves the socket alive and restarts the count.
  await act(async () => ws.receive(boardSnapshot()));
  await instant("b");
  expect(ws.readyState).toBe(FakeSocket.OPEN);
  await instant("c");
  expect(ws.readyState).toBe(3);
  expect(ws.closeCode).toBe(4000);
  // The fake never fires onclose, as a dead socket would not: the reconnect does not wait for it.
  expect(socket.current!.connected).toBe(false);
  await wait(600);
  expect(FakeSocket.last).not.toBe(ws);
  await unmount();
});

test("coming back online, or visible after a long hide, resyncs a socket that still reports open", async () => {
  const { ws, unmount } = await mountBoard();
  const doc = document as unknown as { visibilityState: string };
  // A short hide leaves the socket alone.
  doc.visibilityState = "hidden";
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  doc.visibilityState = "visible";
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  expect(ws.closeCode).toBeUndefined();

  // A long one (a phone asleep) closes it for an immediate free reconnect and a fresh snapshot.
  const realNow = Date.now;
  try {
    doc.visibilityState = "hidden";
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    const hiddenAt = realNow();
    Date.now = () => hiddenAt + 31_000;
    doc.visibilityState = "visible";
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  } finally {
    Date.now = realNow;
  }
  expect(ws.closeCode).toBe(4000);

  await wait(600);
  const reconnected = FakeSocket.last!;
  expect(reconnected).not.toBe(ws);
  await act(async () => {
    reconnected.open();
    reconnected.receive(boardSnapshot());
  });
  await act(async () => void dispatchEvent(new Event("online")));
  expect(reconnected.closeCode).toBe(4000);
  await unmount();
});

test("a resync does not wait for a dead socket's close: it reconnects at once and spends no budget", async () => {
  const { ws, socket, send, unmount } = await mountBoard();
  expect(socket.current!.connected).toBe(true);
  const inFlight = await send(createCard("in-flight"));

  // The socket died in a sleep: its close handshake never completes, so no close event comes now.
  await act(async () => void dispatchEvent(new Event("online")));
  expect(ws.closeCode).toBe(4000);
  expect(socket.current!.connected).toBe(false);
  expect(inFlight).toEqual(["uncertain"]);
  expect(socket.current!.sendMutation(createCard("meanwhile"))).toBe(false);
  // Detached: its late 1006, or a stale frame, can no longer reach the board.
  expect(ws.onclose).toBeNull();
  expect(ws.onmessage).toBeNull();

  await wait(600);
  const reconnected = FakeSocket.last!;
  expect(reconnected).not.toBe(ws);

  // The resync was free: two transport failures in a row still retry (the third would stop).
  await act(async () => reconnected.onclose?.({ code: 1006 }));
  await wait(600);
  const again = FakeSocket.last!;
  expect(again).not.toBe(reconnected);
  await act(async () => again.onclose?.({ code: 1006 }));
  await wait(1_100);
  expect(FakeSocket.last).not.toBe(again);
  expect(socket.current!.handshakeFailed).toBe(false);
  await unmount();
});

test("a remount over a cached board reports synced only once its own snapshot lands, and comment reads are not kept", async () => {
  const { createRoot } = await import("react-dom/client");
  const { useBoardSocket } = await import("../src/lib/socket");
  const { boardQueryKey } = await import("../src/lib/board-cache");
  const socket: { current: ReturnType<typeof useBoardSocket> | null } = { current: null };
  const boardId = crypto.randomUUID();
  const client = new QueryClient();
  function Probe() {
    socket.current = useBoardSocket(boardId);
    return null;
  }
  const mount = async () => {
    const root = createRoot(fakeContainer() as unknown as Element);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client }, createElement(Probe)));
    });
    await wait(5);
    return root;
  };

  const firstRoot = await mount();
  expect(socket.current!.synced).toBe(false);
  await act(async () => FakeSocket.last!.open());
  await act(async () => FakeSocket.last!.receive(boardSnapshot()));
  expect(socket.current!.synced).toBe(true);
  expect(socket.current!.cardCommentsQuery("card-x").gcTime).toBe(0);
  await act(async () => firstRoot.unmount());

  // Back on the board: the left board's state is still cached, but it is an earlier visit's copy.
  expect(client.getQueryData(boardQueryKey(boardId))).toBeDefined();
  const secondRoot = await mount();
  expect(socket.current!.synced).toBe(false);
  await act(async () => FakeSocket.last!.open());
  expect(socket.current!.synced).toBe(false);
  await act(async () => FakeSocket.last!.receive(boardSnapshot([card("created-since")])));
  expect(socket.current!.synced).toBe(true);
  await act(async () => secondRoot.unmount());
});
