import { ActivitySchema, CommentSchema, SnapshotSchema, type Activity, type ServerMessage } from "@foxban/shared";
import { createSampleBoard } from "@foxban/shared/sample-board";
import type { BoardState } from "../lib/apply-mutation";

/** The part of `localStorage` the demo uses; tests pass an in-memory one. */
export type DemoStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Storage that keeps nothing past the page: the demo's fallback when the browser's storage is unusable. */
export function memoryStorage(): DemoStorage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

/**
 * The one localStorage key the demo board lives under (ADR 0132), named for the version of the stored shape: bump it
 * when the shape changes, so a build never reads a board saved in another shape and builds of two versions never share one.
 */
export const DEMO_STORAGE_KEY = "foxban-demo-board-v3";

/**
 * Everything one demo board is: the board state a snapshot is cut from (its `comments` are all of
 * the board's comments, not a read cache), the task number the next new card takes, and the cards' history
 * in the order it was recorded.
 */
export type DemoBoard = { state: BoardState; nextTaskNumber: number; history: Activity[] };

/**
 * A saved board, its id and its revision. The id is new for each fresh board (a new visitor's sample board, or Start
 * over), so a tab can tell whether the saved board is still the one it shows. Every save bumps the revision by one, so
 * a tab can tell which changes a socket's snapshot already holds and when it missed one.
 */
export type SavedBoard = { id: string; revision: number; board: DemoBoard };

/** A fresh copy of the sample board, as of `now`. */
export function sampleDemoBoard(now: number): DemoBoard {
  const { snapshot, comments, nextTaskNumber } = createSampleBoard(now);
  const { type: _type, ...state } = snapshot;
  return { state: { ...state, comments }, nextTaskNumber, history: [] };
}

/** The board's snapshot frame: the stored state without its comments (the snapshot carries only their counts). */
export function snapshotOf({ state }: DemoBoard): Extract<ServerMessage, { type: "snapshot" }> {
  const { comments: _comments, commentsLoadedTo: _loadedTo, ...rest } = state;
  return { type: "snapshot", ...rest };
}

/** The demo board as one tab reads and saves it. */
export type DemoBoardStore = {
  /** The board saved last, by this tab or another; null when nothing readable is saved. */
  read(): SavedBoard | null;
  save(saved: SavedBoard): void;
};

/**
 * The board saved in `storage`, as one tab reads it. Reading a large board takes tens of ms, so the board parsed from
 * the saved text is kept and reused while the text is unchanged; the text itself is read each time, since another tab
 * may have saved since.
 */
export function demoBoardStore(storage: DemoStorage): DemoBoardStore {
  let text: string | null = null;
  let saved: SavedBoard | null = null;
  return {
    read() {
      let current: string | null;
      try {
        current = storage.getItem(DEMO_STORAGE_KEY);
      } catch {
        current = null;
      }
      if (current !== text) {
        text = current;
        saved = parseSaved(current);
      }
      return saved;
    },
    save(next) {
      const nextText = JSON.stringify(next);
      storage.setItem(DEMO_STORAGE_KEY, nextText);
      text = nextText;
      saved = next;
    },
  };
}

/** Saves `board` as revision `revision` of board `id`: by default a fresh board's revision 0, under a new id. */
export function saveDemoBoard(storage: DemoStorage, board: DemoBoard, { id = crypto.randomUUID(), revision = 0 }: Partial<Pick<SavedBoard, "id" | "revision">> = {}): void {
  demoBoardStore(storage).save({ id, revision, board });
}

/** The saved board in `text`, or null for one that no longer parses as a snapshot: the demo never crashes on it. */
function parseSaved(text: string | null): SavedBoard | null {
  if (text === null) return null;
  try {
    const { id, revision, board } = JSON.parse(text) as Partial<SavedBoard>;
    if (typeof id !== "string" || !Number.isInteger(revision) || !board) return null;
    if (!SnapshotSchema.safeParse(snapshotOf(board)).success || !Number.isInteger(board.nextTaskNumber)) return null;
    // The card modal reads these: a bad entry there would crash it, not just look wrong.
    if (!CommentSchema.array().safeParse(board.state.comments).success || !ActivitySchema.array().safeParse(board.history).success) return null;
    return { id, revision: revision!, board };
  } catch {
    return null;
  }
}
