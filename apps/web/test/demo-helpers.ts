import { ServerMessageSchema, type ClientMessage, type ServerMessage } from "@foxban/shared";
import type { createDemoServer } from "../src/demo/server";

/** Drives the demo server (ADR 0132) the way the web client does: socket messages and REST requests in, frames and answers out. */

export type DemoServer = ReturnType<typeof createDemoServer>;

export { memoryStorage } from "../src/demo/storage";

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
  const connection = server.connect(`ws://localhost/boards/${await demoBoardId(server)}/ws?realtimeVersion=15`, {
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
