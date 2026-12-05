import { createDemoServer } from "./server";
import { openDemoStorage } from "./storage";
import { openTabChannel } from "./tabs";

/**
 * The page's one demo server, over the visitor's localStorage (memory when that is blocked) and linked
 * to their other tabs. When another tab starts over, this page reloads as that one does, dropping
 * every cache of the old board.
 */
export const demoServer = createDemoServer({
  storage: openDemoStorage(() => window.localStorage),
  channel: openTabChannel(),
  onOtherTabStartedOver: () => window.location.reload(),
});
