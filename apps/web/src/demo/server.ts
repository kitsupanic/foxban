import { ClientMessageSchema, type PresenceServerMessage, type ServerMessage } from "@foxban/shared";
import { SAMPLE_YOU } from "@foxban/shared/sample-board";
import { DEMO_BOARD_ID, handleClientMessage } from "./board-messages";
import { answerRest } from "./rest";
import { loadDemoBoard, memoryStorage, sampleDemoBoard, saveDemoBoard, snapshotOf, type DemoBoard, type DemoStorage } from "./storage";
import type { DemoChannel } from "./tabs";

export type { DemoStorage };

/** A change the browser's storage has no room for is refused with this: Start over brings the board back to its small sample. */
const STORAGE_FULL = "The demo's browser storage is full. Use Start over.";

/** One open socket, from the server's side: what the client sends goes to `receive`. */
export type DemoConnection = { receive(data: string): void; close(): void };

/**
 * The demo's stand-in for an instance (ADR 0132): it answers what the web client sends over the
 * wire, REST requests and socket messages, from the demo board kept in `storage`. A change applied in
 * one tab reaches the others' board sockets as any other client's change does.
 */
export type DemoServer = {
  /** Answers one REST request the way the Worker would. */
  fetch(request: Request): Promise<Response>;
  /**
   * Opens the socket at `url` (the board's or presence's) and starts sending it frames through `send`,
   * a snapshot first. Null for a socket the demo has no server for.
   */
  connect(url: string, send: (frame: string) => void): DemoConnection | null;
  /** Replaces the demo board with a fresh copy of the sample board, in every tab. */
  startOver(): void;
};

/**
 * `channel` links the visitor's other tabs, whose demo servers share `storage`; without one this
 * server is alone. `onOtherTabStartedOver` is what the page does when another tab starts over.
 */
export function createDemoServer({
  storage,
  channel,
  now = Date.now,
  onOtherTabStartedOver,
}: {
  storage: DemoStorage;
  channel?: DemoChannel;
  now?: () => number;
  onOtherTabStartedOver?: () => void;
}): DemoServer {
  let board: DemoBoard;
  try {
    board = loadDemoBoard(storage, now());
  } catch {
    // Storage that cannot save even the sample board (private browsing, no room): the demo runs in memory, keeping nothing.
    storage = memoryStorage();
    board = loadDemoBoard(storage, now());
  }
  const boardSockets = new Set<(frame: ServerMessage) => void>();

  /** Saves `next`, then serves it. A save that throws (the browser's storage is full) leaves the board as it was. */
  const commit = (next: DemoBoard) => {
    saveDemoBoard(storage, next);
    board = next;
  };
  const toBoardSockets = (frames: ServerMessage[]) => {
    for (const socket of boardSockets) for (const frame of frames) socket(frame);
  };

  // The other tab saved the board already. This one only catches its copy up, before anything else
  // it does, so its own next save keeps the other tab's change.
  channel?.listen((message) => {
    board = message.board;
    if (message.type === "changed") toBoardSockets(message.frames);
    else onOtherTabStartedOver?.();
  });

  const connectBoard = (send: (frame: string) => void): DemoConnection => {
    const deliver = (frame: ServerMessage) => send(JSON.stringify(frame));
    boardSockets.add(deliver);
    deliver(snapshotOf(board));
    return {
      receive(data) {
        let json: unknown;
        try {
          json = JSON.parse(data);
        } catch {
          deliver({ type: "error", mutationId: null, message: "Unreadable message." });
          return;
        }
        const parsed = ClientMessageSchema.safeParse(json);
        if (!parsed.success) {
          deliver({ type: "error", mutationId: mutationIdOf(json), message: "Invalid message." });
          return;
        }
        const outcome = handleClientMessage(board, parsed.data, now());
        if (outcome.kind === "refused") {
          deliver({ type: "error", mutationId: parsed.data.mutationId, message: outcome.message });
          return;
        }
        try {
          commit(outcome.board);
        } catch {
          deliver({ type: "error", mutationId: parsed.data.mutationId, message: STORAGE_FULL });
          return;
        }
        toBoardSockets(outcome.frames);
        channel?.post({ type: "changed", board, frames: outcome.frames });
      },
      close() {
        boardSockets.delete(deliver);
      },
    };
  };

  /** Presence answers with only "You", online. The client sends it nothing. */
  const connectPresence = (send: (frame: string) => void): DemoConnection => {
    const snapshot: PresenceServerMessage = { type: "presence.snapshot", members: [{ userId: SAMPLE_YOU.id, online: true, lastSeenAt: now(), timezone: null }] };
    send(JSON.stringify(snapshot));
    return { receive() {}, close() {} };
  };

  return {
    async fetch(request) {
      return answerRest(request, board, now());
    },
    connect(url, send) {
      const { pathname } = new URL(url);
      if (pathname === `/boards/${DEMO_BOARD_ID}/ws`) return connectBoard(send);
      if (pathname === "/presence/ws") return connectPresence(send);
      return null;
    },
    startOver() {
      commit(sampleDemoBoard(now()));
      channel?.post({ type: "started-over", board });
    },
  };
}

function mutationIdOf(json: unknown): string | null {
  return json && typeof json === "object" && "mutationId" in json && typeof json.mutationId === "string" ? json.mutationId : null;
}
