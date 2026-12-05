import { expect, test } from "@playwright/test";
import { openSocket, SOCKET_OPEN } from "../src/demo/socket-factory";

// Service-free (ADR 0049): the demo build's socket (ADR 0132), opened on the page's demo server (in memory here,
// with no browser storage), keeps the WebSocket lifecycle the client's board socket relies on.

const BOARD_URL = "ws://localhost/boards/demo-board/ws?realtimeVersion=15";

/** Lets the socket's queued opens, frames and closes run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

function watch(url = BOARD_URL) {
  const socket = openSocket(url);
  const events: string[] = [];
  socket.onopen = () => events.push("open");
  socket.onclose = (event) => events.push(`close ${event.code}`);
  return { socket, events };
}

test("a socket closed before it opened never opens, and closes once however often it is closed", async () => {
  const { socket, events } = watch();
  socket.close();
  socket.close();
  await settle();
  expect(events).toEqual(["close 1000"]);
  expect(socket.readyState).toBe(3);
});

test("an open socket closed twice closes once, with the first close's code", async () => {
  const { socket, events } = watch();
  await settle();
  expect(socket.readyState).toBe(SOCKET_OPEN);
  socket.close(4000, "first");
  socket.close(1000, "second");
  socket.close();
  await settle();
  expect(events).toEqual(["open", "close 4000"]);
  expect(socket.readyState).toBe(3);
});
