import { createDemoServer } from "./server";
import { openDemoStorage } from "./storage";
import { openTabChannel } from "./tabs";

const { storage, persistent } = openDemoStorage(() => window.localStorage);

/**
 * The page's one demo server, over the visitor's localStorage and linked to their other tabs. When that
 * storage is blocked it runs in memory, alone: no other tab can read its board. When another tab starts
 * over, this page reloads as that one does, dropping every cache of the old board.
 */
export const demoServer = createDemoServer({
  storage,
  channel: persistent ? openTabChannel() : undefined,
  onOtherTabStartedOver: () => window.location.reload(),
});
