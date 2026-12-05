import { ServerMessageSchema, type ClientMessage, type ServerMessage } from "@foxban/shared";
import { createDemoServer, type DemoStorage } from "../src/demo/server";

/** Drives the demo server (ADR 0132) the way the web client does: socket messages and REST requests in, frames and answers out. */

export type DemoServer = ReturnType<typeof createDemoServer>;

export function memoryStorage(): DemoStorage & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

/** The demo board's id, read the way the board page reads it. */
export async function demoBoardId(server: DemoServer): Promise<string> {
  const response = await server.fetch(new Request("http://localhost/boards/by-key/DEMO"));
  if (response.status !== 200) throw new Error(`the demo board did not load: ${response.status}`);
  return ((await response.json()) as { id: string }).id;
}

/** Opens the board socket the way `useBoardSocket` does and collects every frame the server sends, each parsed as the client would. */
export async function openDemoBoard(server: DemoServer) {
  const frames: ServerMessage[] = [];
  const connection = server.connect(`ws://localhost/boards/${await demoBoardId(server)}/ws?realtimeVersion=15`, (raw) => {
    const parsed = ServerMessageSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error(`the client would reject this frame: ${raw}`);
    frames.push(parsed.data);
  });
  if (!connection) throw new Error("the board socket did not connect");
  return {
    frames,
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
