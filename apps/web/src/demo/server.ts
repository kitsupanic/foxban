import { ClientMessageSchema, type PresenceServerMessage, type ServerMessage } from "@foxban/shared";
import { SAMPLE_YOU } from "@foxban/shared/sample-board";
import { DEMO_BOARD_ID, handleClientMessage } from "./board-messages";
import { answerRest } from "./rest";
import { loadDemoBoard, sampleDemoBoard, saveDemoBoard, snapshotOf, type DemoBoard, type DemoStorage } from "./storage";

export type { DemoStorage };

/** One open socket, from the server's side: what the client sends goes to `receive`. */
export type DemoConnection = { receive(data: string): void; close(): void };

/**
 * The demo's stand-in for an instance (ADR 0132): it answers what the web client sends over the
 * wire, REST requests and socket messages, from the demo board kept in `storage`.
 */
export type DemoServer = {
  /** Answers one REST request the way the Worker would. */
  fetch(request: Request): Promise<Response>;
  /**
   * Opens the socket at `url` (the board's or presence's) and starts sending it frames through `send`,
   * a snapshot first. Null for a socket the demo has no server for.
   */
  connect(url: string, send: (frame: string) => void): DemoConnection | null;
  /** Replaces the demo board with a fresh copy of the sample board. */
  startOver(): void;
};

export function createDemoServer({ storage, now = Date.now }: { storage: DemoStorage; now?: () => number }): DemoServer {
  let board: DemoBoard = loadDemoBoard(storage, now());
  const boardSockets = new Set<(frame: ServerMessage) => void>();

  const commit = (next: DemoBoard) => {
    board = next;
    saveDemoBoard(storage, board);
  };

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
        const outcome = handleClientMessage(board, parsed.data);
        if (outcome.kind === "refused") {
          deliver({ type: "error", mutationId: parsed.data.mutationId, message: outcome.message });
          return;
        }
        commit(outcome.board);
        for (const socket of boardSockets) for (const frame of outcome.frames) socket(frame);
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
    },
  };
}

function mutationIdOf(json: unknown): string | null {
  return json && typeof json === "object" && "mutationId" in json && typeof json.mutationId === "string" ? json.mutationId : null;
}
