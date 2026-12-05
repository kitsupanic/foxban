import { ClientMessageSchema, type PresenceServerMessage, type ServerMessage } from "@foxban/shared";
import { SAMPLE_YOU } from "@foxban/shared/sample-board";
// The code the client closes its own socket with to resync: it reconnects at once onto a fresh snapshot.
import { BOARD_AUTHORED_RESYNC_CLOSE } from "../lib/access-attempt";
import { DEMO_BOARD_ID, handleClientMessage, type MessageOutcome } from "./board-messages";
import { answerRest } from "./rest";
import { demoBoardStore, memoryStorage, sampleDemoBoard, snapshotOf, type DemoBoardStore, type DemoStorage, type SavedBoard } from "./storage";
import type { DemoChannel } from "./tabs";

export type { DemoStorage };

/** A change the browser's storage has no room for is refused with this: Start over brings the board back to its small sample. */
const STORAGE_FULL = "The demo's browser storage is full. Use Start over.";
/** A change the demo itself failed on: refused, so the client rolls it back at once. */
const CHANGE_FAILED = "The demo could not apply this change.";

/** One open socket, from the server's side: what the client sends goes to `receive`. */
export type DemoConnection = { receive(data: string): void; close(): void };

/** One open socket, from the client's side: what the server sends it, and the server closing it. */
export type DemoClient = { send(frame: string): void; close(code: number, reason: string): void };

/**
 * The demo's stand-in for an instance (ADR 0132): it answers what the web client sends over the
 * wire, REST requests and socket messages, from the demo board kept in `storage`. A change applied in
 * one tab reaches the others' board sockets as any other client's change does.
 */
export type DemoServer = {
  /** Answers one REST request the way the Worker would. */
  fetch(request: Request): Promise<Response>;
  /**
   * Opens the socket at `url` (the board's or presence's) and starts sending `client` frames, a snapshot
   * first. Null for a socket the demo has no server for.
   */
  connect(url: string, client: DemoClient): DemoConnection | null;
  /**
   * Replaces the demo board with a fresh copy of the sample board, in every tab. False when the browser's
   * storage refused it: nothing changed.
   */
  startOver(): boolean;
};

/**
 * `storage` is the visitor's storage, or what opens it; `channel` is the line to their other tabs, whose demo
 * servers share that storage, or what opens it. Given no channel, this server is alone over `storage`.
 * `onBoardReplaced` is what the page does when the board it shows is no longer the saved one: another tab
 * started over, or the saved board is gone.
 */
export function createDemoServer({
  storage: openStorage,
  channel: openChannel,
  now = Date.now,
  onBoardReplaced,
}: {
  storage: DemoStorage | (() => DemoStorage);
  channel?: DemoChannel | (() => DemoChannel);
  now?: () => number;
  onBoardReplaced?: () => void;
}): DemoServer {
  /** The store over `storage`, holding the sample board first for a new visitor, or for a board this build cannot read. */
  const open = (storage: DemoStorage): DemoBoardStore => {
    const store = demoBoardStore(storage);
    if (!store.read()) store.save({ revision: 0, board: sampleDemoBoard(now()) });
    return store;
  };
  let store: DemoBoardStore;
  let channel: DemoChannel | undefined;
  try {
    // The line first: a tab without one leaves the visitor's storage alone.
    channel = typeof openChannel === "function" ? openChannel() : openChannel;
    store = open(typeof openStorage === "function" ? openStorage() : openStorage);
  } catch {
    // No line to the other tabs (older Safari), whose pages would show a board they share stale; storage that is
    // blocked (site data off) or cannot save even the sample board (no room): the demo runs in memory, keeping
    // nothing, and alone, since no other tab can read this one's board.
    store = open(memoryStorage());
    channel = undefined;
  }
  /** The newest revision this tab has read: one below it means the board was started afresh behind this page. */
  let seen = store.read()?.revision ?? 0;
  /**
   * The board as last saved, by this tab or another. Every request reads it, and a change is read, applied and saved
   * in one synchronous step, so it lands on every change this tab has read. localStorage is not locked across the
   * browser's processes, though: a tab can read a few ms before another tab's save reaches it, and its own save then
   * drops that change under the same revision. Nothing catches that (a reload shows the saved board); the revision
   * catches a change saved on top of one whose frames this tab has not passed on yet (`forward`).
   */
  const saved = (): SavedBoard => {
    const current = store.read();
    if (current && current.revision >= seen) {
      seen = current.revision;
      return current;
    }
    // The board this page shows is gone: the site's data was cleared (another tab may have started the sample board
    // since), or it no longer reads. The page reloads, as on another tab's Start over, which starts the sample board;
    // saving one here would carry the page on over a board it never showed.
    onBoardReplaced?.();
    throw new Error("The demo board is gone.");
  };

  /** A board socket: `revision` is the saved board's newest revision its client has, from its snapshot or the frames since. */
  type BoardSocket = { revision: number; deliver(frame: ServerMessage): void; resync(): void };
  const boardSockets = new Set<BoardSocket>();

  /**
   * Passes the frames of saved `revision` to the board sockets whose clients lack them. A client that missed the
   * revision before (its message still on the way, or lost) would apply them to a board that was never saved:
   * its socket is closed to resync instead, and reopens on a snapshot that holds both.
   */
  const forward = (frames: ServerMessage[], revision: number) => {
    for (const socket of boardSockets) {
      if (revision <= socket.revision) continue;
      if (revision > socket.revision + 1) {
        socket.resync();
        continue;
      }
      socket.revision = revision;
      for (const frame of frames) socket.deliver(frame);
    }
  };

  // The other tab saved its change already: this one only passes its frames to its own sockets.
  channel?.listen((message) => {
    if (message.type === "changed") {
      // This tab's sockets now show that revision, so a board below it is one this page never showed.
      seen = Math.max(seen, message.revision);
      forward(message.frames, message.revision);
    } else onBoardReplaced?.();
  });

  const connectBoard = (client: DemoClient): DemoConnection => {
    // Read before the socket joins the others: one the demo fails to open hears nothing.
    const { revision, board } = saved();
    const socket: BoardSocket = {
      revision,
      deliver: (frame) => client.send(JSON.stringify(frame)),
      resync: () => {
        boardSockets.delete(socket);
        client.close(BOARD_AUTHORED_RESYNC_CLOSE, "demo resync");
      },
    };
    boardSockets.add(socket);
    socket.deliver(snapshotOf(board));
    const { deliver } = socket;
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
        let current: SavedBoard;
        let outcome: MessageOutcome;
        try {
          current = saved();
          outcome = handleClientMessage(current.board, parsed.data, now());
        } catch {
          // Answered rather than left to the client's timeout: it rolls the change back now.
          deliver({ type: "error", mutationId: parsed.data.mutationId, message: CHANGE_FAILED });
          return;
        }
        if (outcome.kind === "refused") {
          deliver({ type: "error", mutationId: parsed.data.mutationId, message: outcome.message });
          return;
        }
        const revision = current.revision + 1;
        try {
          // A save that throws (the browser's storage is full) leaves the board as it was.
          store.save({ revision, board: outcome.board });
        } catch {
          deliver({ type: "error", mutationId: parsed.data.mutationId, message: STORAGE_FULL });
          return;
        }
        seen = revision;
        forward(outcome.frames, revision);
        channel?.post({ type: "changed", revision, frames: outcome.frames });
      },
      close() {
        boardSockets.delete(socket);
      },
    };
  };

  /** Presence answers with only "You", online. The client sends it nothing. */
  const connectPresence = (client: DemoClient): DemoConnection => {
    const snapshot: PresenceServerMessage = { type: "presence.snapshot", members: [{ userId: SAMPLE_YOU.id, online: true, lastSeenAt: now(), timezone: null }] };
    client.send(JSON.stringify(snapshot));
    return { receive() {}, close() {} };
  };

  return {
    async fetch(request) {
      return answerRest(request, () => saved().board, now());
    },
    connect(url, client) {
      const { pathname } = new URL(url);
      if (pathname === `/boards/${DEMO_BOARD_ID}/ws`) return connectBoard(client);
      if (pathname === "/presence/ws") return connectPresence(client);
      return null;
    },
    startOver() {
      // Above every revision saved or read, so every tab reads the fresh board as a new one, not an older one.
      const revision = Math.max(seen, store.read()?.revision ?? 0) + 1;
      try {
        store.save({ revision, board: sampleDemoBoard(now()) });
      } catch {
        return false;
      }
      seen = revision;
      channel?.post({ type: "started-over" });
      return true;
    },
  };
}

function mutationIdOf(json: unknown): string | null {
  return json && typeof json === "object" && "mutationId" in json && typeof json.mutationId === "string" ? json.mutationId : null;
}
