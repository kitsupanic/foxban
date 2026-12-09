import { ClientMessageSchema, type PresenceServerMessage, type ServerMessage } from "@foxban/shared";
import { SAMPLE_YOU } from "@foxban/shared/sample-board";
// The code the client closes its own socket with to resync: it reconnects at once onto a fresh snapshot.
import { BOARD_AUTHORED_RESYNC_CLOSE } from "../lib/access-attempt";
import { DEMO_BOARD_ID, handleClientMessage, type MessageOutcome } from "./board-messages";
import { answerRest } from "./rest";
import {
  demoBoardStore,
  memoryStorage,
  sampleDemoBoard,
  snapshotOf,
  type DemoBoardStore,
  type DemoStorage,
  type SavedBoard,
} from "./storage";
import type { DemoChannel } from "./tabs";

export type { DemoStorage };

/** A change the browser's storage has no room for is refused with this: Start over brings the board back to its small sample. */
const STORAGE_FULL = "The demo's browser storage is full. Use Start over.";
/** A change the demo itself failed on: refused, so the client rolls it back at once. */
const CHANGE_FAILED = "The demo could not apply this change.";
/** What a page whose board was replaced answers until it reloads: the visitor may have cancelled the reload, a card draft open. */
const BOARD_REPLACED =
  "The demo board was replaced (by Start over in another tab, or cleared site data). Reload to see it.";

/** One open socket, from the server's side: what the client sends goes to `receive`. */
export type DemoConnection = { receive(data: string): void; close(): void };

/** One open socket, from the client's side: what the server sends it, and the server closing it. */
export type DemoClient = { send(frame: string): void; close(code: number, reason: string): void };

/**
 * The demo's stand-in for an instance (ADR 0021): it answers what the web client sends over the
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
 * started over, or the saved board is gone (another tab may have started a fresh one since). It is called once: the
 * visitor may cancel the reload (a card draft open), and every later request asking again would reopen that prompt.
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
  /** A fresh copy of the sample board, under an id no other board has: revision 0 of a new board. */
  const freshBoard = (): SavedBoard => ({ id: crypto.randomUUID(), revision: 0, board: sampleDemoBoard(now()) });
  /** The store over `storage` and the id of the board saved there: a fresh sample board for a new visitor, or in place of a board this build cannot read. */
  const open = (storage: DemoStorage): { store: DemoBoardStore; id: string; started: boolean } => {
    const store = demoBoardStore(storage);
    let current = store.read();
    if (current) return { store, id: current.id, started: false };
    store.save((current = freshBoard()));
    return { store, id: current.id, started: true };
  };
  let store: DemoBoardStore;
  /** The id of the board this page shows, read when it opened: a board saved under another id replaced it. */
  let boardId: string;
  /**
   * This tab started the saved board itself, as a fresh sample board, and no tab has changed it. Two tabs that open at
   * once on no saved board each start one, and the later save wins: the other tab, which shows only the untouched
   * sample board (the same cards under the same ids), takes the saved board on rather than reloading as if the
   * visitor had replaced it.
   */
  let untouched: boolean;
  let channel: DemoChannel | undefined;
  try {
    // The line first: a tab without one leaves the visitor's storage alone.
    channel = typeof openChannel === "function" ? openChannel() : openChannel;
    ({
      store,
      id: boardId,
      started: untouched,
    } = open(typeof openStorage === "function" ? openStorage() : openStorage));
  } catch {
    // No line to the other tabs (older Safari), whose pages would show a board they share stale; storage that is
    // blocked (site data off) or cannot save even the sample board (no room): the demo runs in memory, keeping
    // nothing, and alone, since no other tab can read this one's board.
    ({ store, id: boardId, started: untouched } = open(memoryStorage()));
    channel = undefined;
  }
  /** The board this page shows is no longer the saved one: every request is refused until the page reloads. */
  let replaced = false;
  let reloadAsked = false;
  const replace = () => {
    replaced = true;
    if (reloadAsked) return;
    reloadAsked = true;
    onBoardReplaced?.();
  };
  /**
   * Takes on the board saved under `id` in place of the untouched sample board this tab started. Its sockets keep
   * counting from revision 0, which the two boards share: a change already made there arrives as the next revision,
   * or, past it, resyncs them (`forward`).
   */
  const adopt = (id: string, revision: number) => {
    boardId = id;
    if (revision > 0) untouched = false;
  };
  /**
   * The board this page shows, as last saved by this tab or another. Every request reads it, and a change is read,
   * applied and saved in one synchronous step, so it lands on every change this tab has read. localStorage is not
   * locked across the browser's processes, though: another tab's save can reach this one a few ms late, even after its
   * message, so a read can get the board some revisions behind what this tab's sockets show. It is still this board,
   * read as it is; a change saved on it drops the other tab's under the same revision. Nothing catches that (a reload
   * shows the saved board); the revision catches a change saved on top of one whose frames this tab has not passed on
   * yet (`forward`).
   */
  const saved = (): SavedBoard => {
    const current = replaced ? null : store.read();
    if (current?.id === boardId) {
      if (current.revision > 0) untouched = false;
      return current;
    }
    if (current && untouched) {
      adopt(current.id, current.revision);
      return current;
    }
    // The board this page shows is gone: another tab started over, or the site's data was cleared (another tab may
    // have started a fresh board since), or it no longer reads. The page reloads, which starts the sample board if
    // none is saved; answering from another board here would carry the page on over a board it never showed.
    replace();
    throw new Error(BOARD_REPLACED);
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

  // The other tab saved its change already: this one only passes its frames to its own sockets. A message about
  // another board (a Start over, or a board started fresh after the site's data was cleared) means the board this page
  // shows was replaced; its frames, numbered from that board's revisions, are never passed on.
  channel?.listen((message) => {
    if (replaced) return;
    if (message.id !== boardId && untouched) adopt(message.id, message.type === "changed" ? message.revision : 0);
    else if (message.id !== boardId) return replace();
    if (message.type === "changed") {
      untouched = false;
      forward(message.frames, message.revision);
    }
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
          deliver({
            type: "error",
            mutationId: parsed.data.mutationId,
            message: replaced ? BOARD_REPLACED : CHANGE_FAILED,
          });
          return;
        }
        if (outcome.kind === "refused") {
          deliver({ type: "error", mutationId: parsed.data.mutationId, message: outcome.message });
          return;
        }
        const revision = current.revision + 1;
        try {
          // A save that throws (the browser's storage is full) leaves the board as it was.
          store.save({ id: boardId, revision, board: outcome.board });
          untouched = false;
        } catch {
          deliver({ type: "error", mutationId: parsed.data.mutationId, message: STORAGE_FULL });
          return;
        }
        forward(outcome.frames, revision);
        channel?.post({ type: "changed", id: boardId, revision, frames: outcome.frames });
      },
      close() {
        boardSockets.delete(socket);
      },
    };
  };

  /** Presence answers with only "You", online. The client sends it nothing. */
  const connectPresence = (client: DemoClient): DemoConnection => {
    const snapshot: PresenceServerMessage = {
      type: "presence.snapshot",
      members: [{ userId: SAMPLE_YOU.id, online: true, lastSeenAt: now(), timezone: null }],
    };
    client.send(JSON.stringify(snapshot));
    return { receive() {}, close() {} };
  };

  return {
    async fetch(request) {
      try {
        return answerRest(request, () => saved().board, now());
      } catch (error) {
        // Refused as the Worker refuses a request, with an `{ error }`. The client's readers show their own "Could not
        // load…" for it; the banner's notice (`onBoardReplaced`) is what tells the visitor why.
        if (replaced) return Response.json({ error: BOARD_REPLACED }, { status: 409 });
        throw error;
      }
    },
    connect(url, client) {
      const { pathname } = new URL(url);
      if (pathname === `/boards/${DEMO_BOARD_ID}/ws`) return connectBoard(client);
      if (pathname === "/presence/ws") return connectPresence(client);
      return null;
    },
    startOver() {
      // Under a new id, so every other tab reads it as another board, not as more changes to the one it shows.
      const fresh = freshBoard();
      try {
        store.save(fresh);
      } catch {
        return false;
      }
      boardId = fresh.id;
      untouched = false;
      // This page shows the fresh board now, though another tab replaced the one it showed before: a later
      // replacement asks for a reload again.
      replaced = false;
      reloadAsked = false;
      // This tab's sockets count the old board's revisions: they reopen on the fresh board (the page reloads too; the banner does).
      for (const socket of boardSockets) socket.resync();
      channel?.post({ type: "started-over", id: fresh.id });
      return true;
    },
  };
}

function mutationIdOf(json: unknown): string | null {
  return json && typeof json === "object" && "mutationId" in json && typeof json.mutationId === "string"
    ? json.mutationId
    : null;
}
