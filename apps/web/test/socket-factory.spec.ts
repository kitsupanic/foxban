import { expect, test } from "@playwright/test";
import { openSocket, SOCKET_OPEN } from "../src/lib/socket-factory";

// Service-free (ADR 0049): the normal build's factory hands back the platform WebSocket.

const g = globalThis as Record<string, unknown>;

class RecordingSocket {
  constructor(readonly url: string) {}
}

test.afterEach(() => {
  delete g.WebSocket;
});

test("the normal build opens a real WebSocket at the given url", () => {
  g.WebSocket = RecordingSocket;
  const socket = openSocket("wss://example.test/boards/b1/ws?realtimeVersion=15");
  expect(socket).toBeInstanceOf(RecordingSocket);
  expect((socket as unknown as RecordingSocket).url).toBe("wss://example.test/boards/b1/ws?realtimeVersion=15");
});

test("an open socket reports the WebSocket OPEN ready state", () => {
  // RFC 6455 / WHATWG: CONNECTING 0, OPEN 1, CLOSING 2, CLOSED 3.
  expect(SOCKET_OPEN).toBe(1);
});
