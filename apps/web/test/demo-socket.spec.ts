import { expect, test } from "@playwright/test";
import type { DemoClient, DemoServer } from "../src/demo/server";
import { openDemoSocket, openSocket, SOCKET_OPEN } from "../src/demo/socket-factory";

// Service-free (ADR 0049): the demo build's socket (ADR 0132), opened on the page's demo server (in memory here,
// with no browser storage), keeps the WebSocket lifecycle the client's board socket relies on.

const BOARD_URL = "ws://localhost/boards/demo-board/ws?realtimeVersion=15";

/** Lets the socket's queued closes run: each step queues the next, so a fixed wait could look too early. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

function watch(socket = openSocket(BOARD_URL)) {
  const events: string[] = [];
  socket.onopen = () => events.push("open");
  socket.onmessage = (event) => events.push(`message ${event.data}`);
  socket.onclose = (event) => events.push(`close ${event.code}`);
  return { socket, events };
}

test("a socket closed before it opened never opens, and closes once however often it is closed", async () => {
  const { socket, events } = watch();
  socket.close();
  socket.close();
  await expect.poll(() => events).toEqual(["close 1000"]);
  // And no later open or second close.
  await settle();
  expect(events).toEqual(["close 1000"]);
  expect(socket.readyState).toBe(3);
});

test("an open socket closed twice closes once, with the first close's code", async () => {
  const { socket, events } = watch();
  await expect.poll(() => socket.readyState).toBe(SOCKET_OPEN);
  socket.close(4000, "first");
  socket.close(1000, "second");
  socket.close();
  await expect.poll(() => events).toEqual(["open", expect.stringMatching(/^message /), "close 4000"]);
  await settle();
  expect(events).toHaveLength(3);
  expect(socket.readyState).toBe(3);
});

test("a socket the demo server fails to open closes with 1011 instead of waiting to open forever", async () => {
  const server: Pick<DemoServer, "connect"> = {
    connect: () => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    },
  };
  const { socket, events } = watch(openDemoSocket(server, BOARD_URL));
  await expect.poll(() => events).toEqual(["close 1011"]);
  expect(socket.readyState).toBe(3);
});

test("a socket the demo server closes hears what was sent before the close, then closes with the server's code", async () => {
  let client: DemoClient | undefined;
  const server: Pick<DemoServer, "connect"> = {
    connect: (_url, opened) => {
      client = opened;
      return { receive() {}, close() {} };
    },
  };
  const { socket, events } = watch(openDemoSocket(server, BOARD_URL));
  await expect.poll(() => events).toEqual(["open"]);
  client!.send("before");
  client!.close(4000, "resync");
  client!.send("after");
  await expect.poll(() => events).toEqual(["open", "message before", "close 4000"]);
  await settle();
  expect(events).toHaveLength(3);
  expect(socket.readyState).toBe(3);
});
