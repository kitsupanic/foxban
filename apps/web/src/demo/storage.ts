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
 * The storage `open` gives, or memory when reaching it throws (site data blocked): the demo then runs
 * without keeping changes past the page, and `persistent` is false, since no other tab can share it.
 */
export function openDemoStorage(open: () => DemoStorage): { storage: DemoStorage; persistent: boolean } {
  try {
    return { storage: open(), persistent: true };
  } catch {
    return { storage: memoryStorage(), persistent: false };
  }
}

/**
 * Bump when the stored shape changes: a board saved under another version is dropped for a
 * fresh copy of the sample board instead of being read as something it is not.
 */
export const DEMO_STORAGE_VERSION = 2;
const storageKey = (version: number) => `foxban-demo-board-v${version}`;
/** The one localStorage key the demo board lives under (ADR 0132), named for its version so builds of two versions never share it. */
export const DEMO_STORAGE_KEY = storageKey(DEMO_STORAGE_VERSION);

/**
 * Everything one demo board is: the board state a snapshot is cut from (its `comments` are all of
 * the board's comments, not a read cache), the task number the next new card takes, and the cards' history
 * in the order it was recorded.
 */
export type DemoBoard = { state: BoardState; nextTaskNumber: number; history: Activity[] };

type Stored = { version: number; board: DemoBoard };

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

/**
 * The visitor's saved board. Nothing saved, a board from another storage version, or one that no
 * longer parses as a snapshot is replaced by the sample board, saved, so the demo never crashes on it.
 */
export function loadDemoBoard(storage: DemoStorage, now: number): DemoBoard {
  const stored = readStored(storage);
  if (stored) return stored;
  // Starting fresh, the boards older builds kept would only hold the visitor's storage: under the key from before
  // it named its version, and under each earlier version's.
  storage.removeItem("foxban-demo-board");
  for (let version = 1; version < DEMO_STORAGE_VERSION; version++) storage.removeItem(storageKey(version));
  const board = sampleDemoBoard(now);
  saveDemoBoard(storage, board);
  return board;
}

function readStored(storage: DemoStorage): DemoBoard | null {
  try {
    const raw = storage.getItem(DEMO_STORAGE_KEY);
    if (raw === null) return null;
    const stored = JSON.parse(raw) as Partial<Stored> | null;
    if (stored?.version !== DEMO_STORAGE_VERSION || !stored.board) return null;
    const { board } = stored;
    if (!SnapshotSchema.safeParse(snapshotOf(board)).success || !Number.isInteger(board.nextTaskNumber)) return null;
    // The card modal reads these: a bad entry there would crash it, not just look wrong.
    if (!CommentSchema.array().safeParse(board.state.comments).success || !ActivitySchema.array().safeParse(board.history).success) return null;
    return board;
  } catch {
    return null;
  }
}

export function saveDemoBoard(storage: DemoStorage, board: DemoBoard): void {
  const stored: Stored = { version: DEMO_STORAGE_VERSION, board };
  storage.setItem(DEMO_STORAGE_KEY, JSON.stringify(stored));
}
