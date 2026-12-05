import { createDemoServer } from "./server";
import { openTabChannel } from "./tabs";

/**
 * The page's one demo server, over the visitor's localStorage and linked to their other tabs. When
 * another tab starts over, this page reloads as that one does, dropping every cache of the old board.
 */
export const demoServer = createDemoServer({
  storage: localStorage,
  channel: openTabChannel(),
  onOtherTabStartedOver: () => window.location.reload(),
});
