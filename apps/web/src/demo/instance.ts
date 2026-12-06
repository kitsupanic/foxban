import { createDemoServer } from "./server";
import { openTabChannel } from "./tabs";

/**
 * Whether the board this page shows was replaced, for the banner's notice: the reload below may be cancelled
 * (a card draft open), and until the page reloads its requests are refused, which the board alone shows only as
 * changes snapping back and reads that fail.
 */
export const boardReplaced = (() => {
  let replaced = false;
  const listeners = new Set<() => void>();
  return {
    get: () => replaced,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    set(next = true) {
      replaced = next;
      for (const listener of listeners) listener();
    },
  };
})();

/**
 * The page's one demo server, over the visitor's localStorage and linked to their other tabs. Where either
 * cannot be opened it runs in memory, alone. When the board it shows is replaced (another tab started over,
 * or the saved board is gone), the banner says so and this page reloads, dropping every cache of the old board.
 */
export const demoServer = createDemoServer({
  storage: () => window.localStorage,
  channel: openTabChannel,
  onBoardReplaced: () => {
    boardReplaced.set();
    window.location.reload();
  },
});
