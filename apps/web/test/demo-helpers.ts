import { REBALANCE_KEY_LENGTH, ServerMessageSchema, type ClientMessage, type ServerMessage } from "@foxban/shared";
import { createDemoServer } from "../src/demo/server";
import {
  demoBoardStore,
  memoryStorage,
  sampleDemoBoard,
  type DemoBoard,
  type DemoStorage,
  type SavedBoard,
} from "../src/demo/storage";
import type { DemoChannel } from "../src/demo/tabs";
import { parityCard, parityComment, type ParityBoard } from "../../../packages/shared/test/parity-board";

/** A position key one character past the rebalance threshold: a change that writes it rewrites its list. */
export const LONG_POSITION = `a1${"V".repeat(REBALANCE_KEY_LENGTH - 1)}`;

/** Drives the demo server (ADR 0021) the way the web client does: socket messages and REST requests in, frames and answers out. */

export type DemoServer = ReturnType<typeof createDemoServer>;

export { memoryStorage };

export const NOW = Date.UTC(2026, 11, 5, 9, 0, 0);

/**
 * A demo server at `NOW` over `storage` (fresh by default), linked to other tabs by `channel` and asking for reloads
 * with `onBoardReplaced` when given; `reload()` is a fresh demo server over the same storage, alone.
 */
export function demo({
  storage = memoryStorage(),
  ...options
}: { storage?: DemoStorage; channel?: DemoChannel; onBoardReplaced?: () => void } = {}) {
  return {
    storage,
    server: createDemoServer({ storage, now: () => NOW, ...options }),
    reload: () => createDemoServer({ storage, now: () => NOW }),
  };
}

/** Saves `board` as revision `revision` of board `id`: by default a fresh board's revision 0, under a new id. */
export function saveDemoBoard(
  storage: DemoStorage,
  board: DemoBoard,
  { id = crypto.randomUUID(), revision = 0 }: Partial<Pick<SavedBoard, "id" | "revision">> = {},
): void {
  demoBoardStore(storage).save({ id, revision, board });
}

/** A parity table's starting board (packages/shared/test/parity-board.ts) as a stored demo board, its rows shaped like the sample board's. */
export function demoBoardFrom(board: ParityBoard): DemoBoard {
  const sample = sampleDemoBoard(NOW);
  const {
    cards: [cardShape],
    comments: [commentShape],
  } = sample.state;
  const columns = board.columns.map((column) => ({ ...column }));
  const card = (row: ParityBoard["cards"][number]) => {
    const { archived: _archived, ...fields } = parityCard(row);
    return { ...cardShape!, ...fields, subtaskDone: false };
  };
  const comments = board.comments.map(parityComment);
  return {
    state: {
      ...sample.state,
      workflowRolesExplicit: board.workflowRolesExplicit ?? true,
      columns,
      cards: board.cards.filter((row) => !row.archived).map(card),
      archivedCards: board.cards
        .filter((row) => row.archived)
        .map((row) => ({
          ...card(row),
          archivedAt: 1,
          archivedColumnTitle: columns.find((column) => column.id === row.columnId)!.title,
        })),
      checklistItems: board.checklistItems.map((item) => ({ ...item })),
      attachments: [],
      relations: board.relations.map((relation) => ({ ...relation })),
      labels: board.labels.map((label) => ({ ...label })),
      cardLabels: board.cardLabels.map((join) => ({ ...join })),
      comments: comments.map((comment) => ({ ...commentShape!, ...comment })),
      commentCounts: Object.fromEntries(
        board.cards
          .map(
            (row) =>
              [row.id, comments.filter((comment) => comment.cardId === row.id && !comment.deleted).length] as const,
          )
          .filter(([, count]) => count),
      ),
    },
    nextTaskNumber: board.nextTaskNumber,
    history: [],
  };
}

/** The demo board's id, read the way the board page reads it. */
export async function demoBoardId(server: DemoServer): Promise<string> {
  const response = await server.fetch(new Request("http://localhost/boards/by-key/DEMO"));
  if (response.status !== 200) throw new Error(`the demo board did not load: ${response.status}`);
  return ((await response.json()) as { id: string }).id;
}

/**
 * Opens the board socket the way `useBoardSocket` does and collects every frame the server sends, each parsed as the
 * client would, and the code of each close the server makes.
 */
export async function openDemoBoard(server: DemoServer) {
  const frames: ServerMessage[] = [];
  const closes: number[] = [];
  const connection = server.connect(`ws://localhost/boards/${await demoBoardId(server)}/ws?realtimeVersion=16`, {
    send: (raw) => {
      const parsed = ServerMessageSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) throw new Error(`the client would reject this frame: ${raw}`);
      frames.push(parsed.data);
    },
    close: (code) => void closes.push(code),
  });
  if (!connection) throw new Error("the board socket did not connect");
  return {
    frames,
    closes,
    /** Sends one message and answers the frames it brought. */
    send(msg: ClientMessage | Record<string, unknown> | string): ServerMessage[] {
      const before = frames.length;
      connection.receive(typeof msg === "string" ? msg : JSON.stringify(msg));
      return frames.slice(before);
    },
  };
}

/** The snapshot a fresh socket opens on: the board as stored. */
export async function snapshotOf(server: DemoServer) {
  const [snapshot] = (await openDemoBoard(server)).frames;
  if (snapshot?.type !== "snapshot") throw new Error("the board socket did not open on a snapshot");
  return snapshot;
}
