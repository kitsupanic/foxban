import type { ServerMessage } from "@foxban/shared";
import { DEMO_STORAGE_KEY } from "./storage";

/**
 * What one tab's demo server tells the visitor's other tabs (ADR 0132), each already saved by the tab
 * that sends it: a change it applied, with the frames its own sockets got, or that it started over.
 * No message carries the board: every tab reads that from storage.
 */
export type TabMessage = { type: "changed"; frames: ServerMessage[] } | { type: "started-over" };

/** The line between the visitor's tabs. Like a `BroadcastChannel`, a tab never hears its own messages. */
export type DemoChannel = { post(message: TabMessage): void; listen(receive: (message: TabMessage) => void): void };

/**
 * This tab's end of the line, over a `BroadcastChannel`. Undefined where the browser has none (older Safari)
 * or refuses to open one (Firefox with site data blocked): the demo then runs in this tab alone.
 */
export function openTabChannel(): DemoChannel | undefined {
  let channel: BroadcastChannel;
  try {
    // Named for the storage key, which names its version: a tab still running a build that stores another shape,
    // or whose messages carried whole boards, is not heard.
    channel = new BroadcastChannel(`${DEMO_STORAGE_KEY}-tabs`);
  } catch {
    return undefined;
  }
  return {
    post: (message) => channel.postMessage(message),
    listen: (receive) => {
      channel.onmessage = (event: MessageEvent<TabMessage>) => receive(event.data);
    },
  };
}
