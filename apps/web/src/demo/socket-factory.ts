import type { AppSocket } from "../lib/socket-factory";
import { demoServer } from "./instance";
import type { DemoConnection } from "./server";

/**
 * The demo build's `src/lib/socket-factory.ts` (aliased in by `vite --mode demo`, ADR 0132): a socket
 * that talks to the in-browser demo server instead of the network. Frames arrive asynchronously, as
 * real ones do, and as real DOM events.
 */
export type { AppSocket };

export const SOCKET_OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

class DemoSocket implements AppSocket {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private connection: DemoConnection | null = null;

  constructor(private readonly url: string) {
    setTimeout(() => this.open(), 0);
  }

  private open() {
    // Closed before it opened.
    if (this.readyState !== 0) return;
    const connection = demoServer.connect(this.url, (data) => {
      setTimeout(() => {
        if (this.readyState === SOCKET_OPEN) this.onmessage?.(new MessageEvent("message", { data }));
      }, 0);
    });
    if (!connection) {
      this.finish(1006, "");
      return;
    }
    this.connection = connection;
    this.readyState = SOCKET_OPEN;
    this.onopen?.(new Event("open"));
  }

  send(data: string) {
    if (this.readyState !== SOCKET_OPEN) return;
    const connection = this.connection;
    setTimeout(() => connection?.receive(data), 0);
  }

  close(code = 1000, reason = "") {
    // Already closing or closed: the first close's event is on its way, once.
    if (this.readyState >= CLOSING) return;
    setTimeout(() => this.finish(code, reason), 0);
    this.readyState = CLOSING;
  }

  private finish(code: number, reason: string) {
    this.connection?.close();
    this.connection = null;
    this.readyState = CLOSED;
    this.onclose?.(new CloseEvent("close", { code, reason, wasClean: true }));
  }
}

export function openSocket(url: string): AppSocket {
  return new DemoSocket(url);
}
