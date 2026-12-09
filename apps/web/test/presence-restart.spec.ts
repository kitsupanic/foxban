import { expect, test } from "@playwright/test";
import { installFakeClock, type FakeClock } from "./fake-clock";
import { createElement, act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RECONNECT_GIVE_UP_MS } from "../src/lib/access-attempt";

// Service-free: `usePresenceSocket` runs under react-dom in Node against a fake WebSocket.

class FakeSocket {
  static readonly OPEN = 1;
  static count = 0;
  static last: FakeSocket | null = null;
  readyState = 0;
  closeCode: number | undefined;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.count += 1;
    FakeSocket.last = this;
  }
  close(code?: number) {
    this.closeCode = code;
    this.readyState = 3;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
}

/** Just enough of a DOM element for react-dom to mount a component that renders nothing. */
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
const closeLatest = () =>
  act(async () => {
    const ws = FakeSocket.last!;
    ws.readyState = 3;
    ws.onclose?.({ code: 1006 });
  });
const goOnline = () => act(async () => void (g.dispatchEvent as EventTarget["dispatchEvent"])(new Event("online")));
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

test("presence hurries a pending retry on online, restarts once it gave up, and not after unmount", async () => {
  const { createRoot } = await import("react-dom/client");
  const { usePresenceSocket } = await import("../src/lib/presence");
  const user = { id: "u1", timezone: "UTC" } as Parameters<typeof usePresenceSocket>[0];
  function Probe() {
    usePresenceSocket(user);
    return null;
  }
  const root = createRoot(fakeContainer() as unknown as Element);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Probe)));
  });
  await wait(5);
  expect(FakeSocket.count).toBe(1);

  // Coming online while the first socket connects adds nothing.
  await goOnline();
  expect(FakeSocket.count).toBe(1);

  // A retry waiting out its backoff runs at once when the network returns; more events while it connects,
  // and the cleared timer, add nothing.
  await closeLatest();
  await goOnline();
  expect(FakeSocket.count).toBe(2);
  await goOnline();
  await wait(600);
  expect(FakeSocket.count).toBe(2);

  // The hurried retry kept the run of failures: the next retry waits 1 s, and a third failure spends the
  // budget, which stops the loop once the failures have gone on for the whole window.
  await closeLatest();
  await wait(600);
  expect(FakeSocket.count).toBe(2);
  await wait(500);
  expect(FakeSocket.count).toBe(3);
  await withClockAhead(RECONNECT_GIVE_UP_MS, closeLatest);
  await wait(50);
  expect(FakeSocket.count).toBe(3);

  await goOnline();
  expect(FakeSocket.count).toBe(4);

  // The restarted loop has a fresh budget: it retries again after a failure.
  await closeLatest();
  await wait(600);
  expect(FakeSocket.count).toBe(5);

  await act(() => root.unmount());
  await goOnline();
  expect(FakeSocket.count).toBe(5);
});

test("presence drops a socket that still reports open when the network returns or the page wakes, at once and with a fresh budget", async () => {
  const { createRoot } = await import("react-dom/client");
  const { usePresenceSocket } = await import("../src/lib/presence");
  const user = { id: "u2", timezone: "UTC" } as Parameters<typeof usePresenceSocket>[0];
  function Probe() {
    usePresenceSocket(user);
    return null;
  }
  const root = createRoot(fakeContainer() as unknown as Element);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Probe)));
  });
  await wait(5);
  const start = FakeSocket.count;

  // One failure already spent before the socket opened.
  await closeLatest();
  await wait(600);
  expect(FakeSocket.count).toBe(start + 1);
  const stale = FakeSocket.last!;
  await act(async () => stale.open());

  // Back online: the fake never fires onclose, as a dead socket would not, and the reconnect does not wait for it.
  await goOnline();
  expect(stale.closeCode).toBe(4000);
  expect(stale.onclose).toBeNull();
  expect(stale.onmessage).toBeNull();
  expect(FakeSocket.count).toBe(start + 2);

  // A fresh budget: two failures in a row still retry, even past the window (with the earlier one counted, the second would stop).
  await closeLatest();
  await wait(600);
  expect(FakeSocket.count).toBe(start + 3);
  await withClockAhead(RECONNECT_GIVE_UP_MS, closeLatest);
  await wait(1_100);
  expect(FakeSocket.count).toBe(start + 4);

  // A short hide leaves an open socket alone; a long one (a phone asleep) drops it the same way.
  const open = FakeSocket.last!;
  await act(async () => open.open());
  const doc = document as unknown as { visibilityState: string };
  const setVisibility = (state: string) =>
    act(async () => {
      doc.visibilityState = state;
      void document.dispatchEvent(new Event("visibilitychange"));
    });
  await setVisibility("hidden");
  await setVisibility("visible");
  expect(open.closeCode).toBeUndefined();
  expect(FakeSocket.count).toBe(start + 4);
  const realNow = Date.now;
  try {
    await setVisibility("hidden");
    const hiddenAt = realNow();
    Date.now = () => hiddenAt + 31_000;
    await setVisibility("visible");
  } finally {
    Date.now = realNow;
  }
  expect(open.closeCode).toBe(4000);
  expect(FakeSocket.count).toBe(start + 5);

  await act(() => root.unmount());
});

test("presence keeps reconnecting through a short loss, waiting longer each time", async () => {
  const { createRoot } = await import("react-dom/client");
  const { usePresenceSocket } = await import("../src/lib/presence");
  const user = { id: "u3", timezone: "UTC" } as Parameters<typeof usePresenceSocket>[0];
  function Probe() {
    usePresenceSocket(user);
    return null;
  }
  const root = createRoot(fakeContainer() as unknown as Element);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Probe)));
  });
  await wait(5);
  const start = FakeSocket.count;

  // Three failures within two seconds (a tunnel) spend the budget, but the window has not passed.
  await closeLatest();
  await wait(600);
  expect(FakeSocket.count).toBe(start + 1);
  await closeLatest();
  await wait(1_100);
  expect(FakeSocket.count).toBe(start + 2);
  await closeLatest();
  // The next retry waits 2 s.
  await wait(1_500);
  expect(FakeSocket.count).toBe(start + 2);
  await wait(600);
  expect(FakeSocket.count).toBe(start + 3);

  await act(() => root.unmount());
});
