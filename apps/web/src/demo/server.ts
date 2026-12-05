import { ClientMessageSchema, type PresenceServerMessage, type ServerMessage } from "@foxban/shared";
import { SAMPLE_YOU } from "@foxban/shared/sample-board";
import { DEMO_BOARD_ID, handleClientMessage, type MessageOutcome } from "./board-messages";
import { answerRest } from "./rest";
import { loadDemoBoard, memoryStorage, sampleDemoBoard, saveDemoBoard, snapshotOf, type DemoStorage } from "./storage";
import type { DemoChannel } from "./tabs";

export type { DemoStorage };

/** A change the browser's storage has no room for is refused with this: Start over brings the board back to its small sample. */
const STORAGE_FULL = "The demo's browser storage is full. Use Start over.";
/** A change the demo itself failed on: refused, so the client rolls it back at once. */
const CHANGE_FAILED = "The demo could not apply this change.";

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
  try {
    loadDemoBoard(storage, now());
  } catch {
    // Storage that cannot save even the sample board (private browsing, no room): the demo runs in memory, keeping
    // nothing, and alone, since no other tab can read this one's board.
    storage = memoryStorage();
    channel = undefined;
  }
  /**
   * The board as last saved, by this tab or another. Every request reads it, and a change is read, applied and
   * saved in one synchronous step, so no other tab saves in between and each change lands on the others'.
   */
  const saved = () => loadDemoBoard(storage, now());
  const boardSockets = new Set<(frame: ServerMessage) => void>();

  const toBoardSockets = (frames: ServerMessage[]) => {
    for (const socket of boardSockets) for (const frame of frames) socket(frame);
  };

  // The other tab saved its change already: this one only passes its frames to its own sockets.
  channel?.listen((message) => {
    if (message.type === "changed") toBoardSockets(message.frames);
    else onOtherTabStartedOver?.();
  });

  const connectBoard = (send: (frame: string) => void): DemoConnection => {
    const deliver = (frame: ServerMessage) => send(JSON.stringify(frame));
    boardSockets.add(deliver);
    deliver(snapshotOf(saved()));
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
        let outcome: MessageOutcome;
        try {
          outcome = handleClientMessage(saved(), parsed.data, now());
        } catch {
          // Answered rather than left to the client's timeout: it rolls the change back now.
          deliver({ type: "error", mutationId: parsed.data.mutationId, message: CHANGE_FAILED });
          return;
        }
        if (outcome.kind === "refused") {
          deliver({ type: "error", mutationId: parsed.data.mutationId, message: outcome.message });
          return;
        }
        try {
          // A save that throws (the browser's storage is full) leaves the board as it was.
          saveDemoBoard(storage, outcome.board);
        } catch {
          deliver({ type: "error", mutationId: parsed.data.mutationId, message: STORAGE_FULL });
          return;
        }
        toBoardSockets(outcome.frames);
        channel?.post({ type: "changed", frames: outcome.frames });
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
      return answerRest(request, saved(), now());
    },
    connect(url, send) {
      const { pathname } = new URL(url);
      if (pathname === `/boards/${DEMO_BOARD_ID}/ws`) return connectBoard(send);
      if (pathname === "/presence/ws") return connectPresence(send);
      return null;
    },
    startOver() {
      saveDemoBoard(storage, sampleDemoBoard(now()));
      channel?.post({ type: "started-over" });
    },
  };
}

function mutationIdOf(json: unknown): string | null {
  return json && typeof json === "object" && "mutationId" in json && typeof json.mutationId === "string" ? json.mutationId : null;
}
