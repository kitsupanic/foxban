import type { ServerMessage } from "@foxban/shared";
import { DEMO_STORAGE_KEY, DEMO_STORAGE_VERSION, type DemoBoard } from "./storage";

/**
 * What one tab's demo server tells the visitor's other tabs (ADR 0132), each already saved by the tab
 * that sends it: a change it applied, with the board after it and the frames its own sockets got, or
 * that it started over.
 */
export type TabMessage = { type: "changed"; board: DemoBoard; frames: ServerMessage[] } | { type: "started-over"; board: DemoBoard };

/** The line between the visitor's tabs. Like a `BroadcastChannel`, a tab never hears its own messages. */
export type DemoChannel = { post(message: TabMessage): void; listen(receive: (message: TabMessage) => void): void };

/** This tab's end of the line, over a `BroadcastChannel`. */
export function openTabChannel(): DemoChannel {
  // Named for the storage version: a tab still running a build that stores another shape is not heard.
  const channel = new BroadcastChannel(`${DEMO_STORAGE_KEY}-v${DEMO_STORAGE_VERSION}`);
  return {
    post: (message) => channel.postMessage(message),
    listen: (receive) => {
      channel.onmessage = (event: MessageEvent<TabMessage>) => receive(event.data);
    },
  };
}
