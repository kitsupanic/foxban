import { createDemoServer } from "./server";
import { openTabChannel } from "./tabs";

/**
 * The page's one demo server, over the visitor's localStorage and linked to their other tabs. Where either
 * cannot be opened it runs in memory, alone. When the board it shows is replaced (another tab started over,
 * or the saved board is gone), this page reloads, dropping every cache of the old board.
 */
export const demoServer = createDemoServer({
  storage: () => window.localStorage,
  channel: openTabChannel,
  onBoardReplaced: () => window.location.reload(),
});
