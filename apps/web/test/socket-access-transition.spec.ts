import { expect, test } from "@playwright/test";
import { installFakeClock, type FakeClock } from "./fake-clock";
import { createElement, act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Card, ClientMessage, ServerMessage } from "@foxban/shared";
import { BOARD_ACCESS_TRANSITION_CLOSE, RECONNECT_GIVE_UP_MS } from "../src/lib/access-attempt";
import type { BoardState } from "../src/lib/apply-mutation";

// Service-free: `useBoardSocket` under react-dom in Node with a fake WebSocket.
// A board whose socket never syncs is not "changing access": it ends at "Could not connect.", not
// "Updating access…". And a 4010 transition shows only confirmed state while it waits, as a stop does.

class FakeSocket {
  static readonly OPEN = 1;
  static last: FakeSocket | null = null;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send() {}
  close() {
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
  return {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: doc,
    addEventListener: noop,
    removeEventListener: noop,
  };
}

const g = globalThis as Record<string, unknown>;
// Reconnect delays are jittered (0.5–1.5x); a fixed draw of 0.5 keeps them at their base so these fake-clock waits hold.
const random = Math.random;
let clock: FakeClock;
test.beforeAll(() => {
  Math.random = () => 0.5;
  clock = installFakeClock();
  g.window = clock.window;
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
  clock.uninstall();
  Math.random = random;
  for (const key of [
    "window",
    "location",
    "WebSocket",
    "IS_REACT_ACT_ENVIRONMENT",
    "addEventListener",
    "removeEventListener",
    "dispatchEvent",
    "document",
  ])
    delete g[key];
});

const wait = (ms: number) => act(() => clock.advance(ms));

async function mount() {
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
  const board = () => queryClient.getQueryData<BoardState>(boardQueryKey(boardId));
  return { socket, board, queryClient, boardId, unmount: () => act(() => root.unmount()) };
}

const closeLatest = (code = 1006) => act(async () => FakeSocket.last!.onclose?.({ code }));
/** Runs `step` with the clock `ms` ahead, as if the failures so far had gone on that long. */
async function withClockAhead(ms: number, step: () => Promise<unknown>) {
  const realNow = Date.now;
  Date.now = () => realNow() + ms;
  try {
    await step();
  } finally {
    Date.now = realNow;
  }
}

test("a board that never syncs is not changing access, and stops at Could not connect", async () => {
  const { socket, unmount } = await mount();
  // Before any snapshot: connecting, not an access change.
  expect(socket.current!.accessState).toBe("ready");

  // Three closes without a snapshot (the Worker is down, or the network) within two seconds spend the
  // budget, but a loss that short keeps reconnecting: the next retry comes after 2 s.
  for (let i = 0; i < 3; i += 1) {
    await closeLatest();
    if (i < 2) await wait(500 * 2 ** i + 50);
  }
  expect(socket.current!.handshakeFailed).toBe(false);
  const third = FakeSocket.last;
  await wait(2_050);
  expect(FakeSocket.last).not.toBe(third);

  // Once the failures have gone on for the whole window, the next one stops the loop.
  await withClockAhead(RECONNECT_GIVE_UP_MS, closeLatest);
  expect(socket.current!.handshakeFailed).toBe(true);
  expect(socket.current!.accessState).toBe("ready");
  await unmount();
});

test("a 4010 transition that runs out of budget ends ready, not transitioning", async () => {
  const { socket, unmount } = await mount();
  await closeLatest(BOARD_ACCESS_TRANSITION_CLOSE);
  expect(socket.current!.accessState).toBe("transitioning");
  // No probe ever reports ready: the transition's unsynchronized reconnects spend the budget, and once the
  // window has passed too, the next failure stops the loop.
  for (let i = 0; i < 3; i += 1) {
    await wait(2_050);
    await closeLatest();
  }
  expect(socket.current!.handshakeFailed).toBe(false);
  await wait(550);
  await withClockAhead(RECONNECT_GIVE_UP_MS, closeLatest);
  expect(socket.current!.handshakeFailed).toBe(true);
  expect(socket.current!.accessState).toBe("ready");
  await unmount();
});

test("an access transition no read confirms shows the ordinary reconnecting state once it goes on as a transport failure", async () => {
  const { socket, unmount } = await mount();
  await closeLatest(BOARD_ACCESS_TRANSITION_CLOSE);
  expect(socket.current!.accessState).toBe("transitioning");
  // Offline: the probe stays unknown, so the first two closes are charged as transition polls.
  for (let i = 0; i < 2; i += 1) {
    await wait(2_050);
    await closeLatest();
    expect(socket.current!.accessState).toBe("transitioning");
  }
  // The third spends the budget and goes on as a transport failure: "reconnecting…", not "Updating access…".
  await wait(2_050);
  await closeLatest();
  expect(socket.current!.accessState).toBe("ready");
  expect(socket.current!.handshakeFailed).toBe(false);
  // A later confirmed transition shows the access-changing state again.
  await wait(550);
  await closeLatest(BOARD_ACCESS_TRANSITION_CLOSE);
  expect(socket.current!.accessState).toBe("transitioning");
  await unmount();
});

const goOnline = () => act(async () => void (g.dispatchEvent as EventTarget["dispatchEvent"])(new Event("online")));
const becomeVisible = () => act(async () => void document.dispatchEvent(new Event("visibilitychange")));

test("coming online during a pending retry connects at once and keeps the run of failures", async () => {
  const { socket, unmount } = await mount();
  // Each failure leaves a retry waiting out its backoff; the network returning runs it now.
  for (let i = 0; i < 3; i += 1) {
    await closeLatest();
    const waiting = FakeSocket.last;
    await (i === 1 ? becomeVisible() : goOnline());
    expect(FakeSocket.last).not.toBe(waiting);
  }
  expect(socket.current!.handshakeFailed).toBe(false);
  // Still the same run: three failures, the first of them now 30 s old, so the next close stops the loop.
  await withClockAhead(RECONNECT_GIVE_UP_MS, closeLatest);
  expect(socket.current!.handshakeFailed).toBe(true);
  await unmount();
});

test("coming online while a socket is connecting opens no second one", async () => {
  const { unmount } = await mount();
  const connecting = FakeSocket.last;
  await goOnline();
  await becomeVisible();
  expect(FakeSocket.last).toBe(connecting);

  // A hurried retry clears its timer: no second socket when it would have fired, nor from more events.
  await closeLatest();
  await goOnline();
  const hurried = FakeSocket.last;
  expect(hurried).not.toBe(connecting);
  await goOnline();
  await goOnline();
  await wait(600);
  expect(FakeSocket.last).toBe(hurried);
  await unmount();
});

const card: Card = {
  id: "c1",
  columnId: "col-a",
  title: "c1",
  description: "",
  position: "a0",
  taskNumber: 1,
  assigneeId: null,
  priority: "medium",
  taskType: "task",
  dueDate: null,
  subtaskDone: false,
  createdAt: 1,
  updatedAt: 1,
};
const snapshot: ServerMessage = {
  type: "snapshot",
  workflowRolesExplicit: false,
  columns: [
    { id: "col-a", title: "A", position: "a0" },
    { id: "col-b", title: "B", position: "a1" },
  ],
  cards: [card],
  archivedCards: [],
  checklistItems: [],
  attachments: [],
  commentCounts: {},
  relations: [],
  labels: [],
  cardLabels: [],
};

test("a server that accepts every socket and drops it right after the snapshot still stops once the window passes", async () => {
  const { socket, unmount } = await mount();
  const acceptAndDrop = async (clockAhead = 0) => {
    const ws = FakeSocket.last!;
    await act(async () => {
      ws.open();
      ws.receive(snapshot);
    });
    await withClockAhead(clockAhead, () => act(async () => ws.onclose?.({ code: 1006 })));
  };
  await acceptAndDrop();
  await wait(550);
  await acceptAndDrop();
  await wait(1_050);
  // Every snapshot was valid but none lasted, so none restarts the window: it runs from the first drop,
  // which is past it here although the last snapshot is not.
  await acceptAndDrop(RECONNECT_GIVE_UP_MS - 1_000);
  expect(socket.current!.handshakeFailed).toBe(true);
  await unmount();
});

test("a 4010 close rolls an unconfirmed card move back in the cache", async () => {
  const { socket, board, unmount } = await mount();
  const ws = FakeSocket.last!;
  await act(async () => {
    ws.open();
    ws.receive(snapshot);
  });
  const move: ClientMessage = {
    type: "card.move",
    mutationId: crypto.randomUUID(),
    id: "c1",
    columnId: "col-b",
    position: "a0",
  };
  await act(async () => {
    expect(socket.current!.sendMutation(move)).toBe(true);
  });
  expect(board()!.cards.find((c) => c.id === "c1")!.columnId).toBe("col-b");

  await act(async () => ws.onclose?.({ code: BOARD_ACCESS_TRANSITION_CLOSE }));
  expect(socket.current!.accessState).toBe("transitioning");
  expect(board()!.cards.find((c) => c.id === "c1")!.columnId).toBe("col-a");
  await unmount();
});

// A late echo's row is in no optimistic state, so its outcome must not be read from the cache before the echo is written.
test("a late accepted echo is in the cache when its outcome arrives", async () => {
  const { socket, board, unmount } = await mount();
  const first = FakeSocket.last!;
  await act(async () => {
    first.open();
    first.receive(snapshot);
  });
  const create = {
    type: "checklist.create",
    mutationId: crypto.randomUUID(),
    id: "i1",
    cardId: "c1",
    text: "late",
    position: "a0",
  } as const;
  const seen: [string, boolean][] = [];
  await act(async () => {
    socket.current!.subscribeMutation(create.mutationId, ({ status }) =>
      seen.push([status, board()!.checklistItems.some((item) => item.id === "i1")]),
    );
    expect(socket.current!.sendMutation(create)).toBe(true);
  });
  await act(async () => first.onclose?.({ code: 1006 }));
  await wait(550);
  const second = FakeSocket.last!;
  expect(second).not.toBe(first);
  await act(async () => {
    second.open();
    second.receive(snapshot);
  });
  await act(async () => second.receive(create));
  expect(seen.at(-2)).toEqual(["verified-retry", false]);
  expect(seen.at(-1)).toEqual(["accepted", true]);
  await unmount();
});

// The thread it belongs to is not loaded, so without a reread the reply is counted and never shown.
test("a live reply to a comment that is not loaded rereads the card's comments", async () => {
  const { queryClient, boardId, unmount } = await mount();
  const ws = FakeSocket.last!;
  await act(async () => {
    ws.open();
    ws.receive(snapshot);
  });
  const key = ["card-comments", boardId, "c1"];
  queryClient.setQueryData(key, { hasMore: true });
  const reply = (id: string, parentCommentId: string | null) =>
    ({
      type: "comment.create",
      mutationId: crypto.randomUUID(),
      id,
      cardId: "c1",
      authorId: "u1",
      parentCommentId,
      body: "hi",
      createdAt: 2,
    }) as const;
  await act(async () => ws.receive(reply("root", null)));
  await act(async () => ws.receive(reply("loaded", "root")));
  expect(queryClient.getQueryState(key)!.isInvalidated).toBe(false);
  await act(async () => ws.receive(reply("orphan", "older-root")));
  expect(queryClient.getQueryState(key)!.isInvalidated).toBe(true);
  await unmount();
});
