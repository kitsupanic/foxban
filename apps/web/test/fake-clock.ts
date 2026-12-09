import { timeoutManager } from "@tanstack/react-query";

// A fake clock for the socket specs (the logic suite runs on Playwright, which has no fake timers for
// Node). The code under test schedules with `window.setTimeout` and clears with the global `clearTimeout`,
// reads `Date.now`, and React Query delays its retries through `timeoutManager`. The clock serves all
// three, so a spec moves time with `advance` instead of sleeping. The global `setTimeout` stays real:
// Playwright's own timers and React Query's zero-delay notifications keep running on it.

type Timer = { at: number; seq: number; run: () => void; every?: number };

export type FakeClock = {
  /** Stands in for `window`: the global object, with fake timers. */
  window: typeof globalThis;
  /** Moves the clock `ms` ahead, running each timer that falls due, in order, with a real turn after each. */
  advance(ms: number): Promise<void>;
  uninstall(): void;
};

const realSetTimeout = globalThis.setTimeout;
const turn = () => new Promise<void>((resolve) => realSetTimeout(resolve, 0));

/** React Query warns on every provider switch once timers ran; switching is the point here. */
function setQueryTimeoutProvider(provider: Parameters<typeof timeoutManager.setTimeoutProvider>[0]) {
  const error = console.error;
  console.error = (...args: unknown[]) => {
    if (!(typeof args[0] === "string" && args[0].startsWith("[timeoutManager]"))) error(...args);
  };
  try {
    timeoutManager.setTimeoutProvider(provider);
  } finally {
    console.error = error;
  }
}

export function installFakeClock(): FakeClock {
  const realNow = Date.now;
  const realClearTimeout = globalThis.clearTimeout;
  const realClearInterval = globalThis.clearInterval;
  let now = realNow();
  // Well clear of the small numbers Node gives its own timers' primitive ids.
  let nextId = 1_000_000_000;
  let seq = 0;
  const timers = new Map<number, Timer>();

  const schedule = (run: () => void, delay: number | undefined, every?: number) => {
    const id = nextId++;
    timers.set(id, { at: now + Math.max(0, delay ?? 0), seq: seq++, run, every });
    return id;
  };
  const setTimeout = (run: () => void, delay?: number) => schedule(run, delay);
  const setInterval = (run: () => void, delay?: number) => schedule(run, delay, Math.max(1, delay ?? 0));
  // A fake id is the clock's; anything else is a real timer the code under test did not start here.
  const clearTimeout = (id: unknown) => {
    if (typeof id === "number" && timers.delete(id)) return;
    realClearTimeout(id as Parameters<typeof realClearTimeout>[0]);
  };
  const clearInterval = (id: unknown) => {
    if (typeof id === "number" && timers.delete(id)) return;
    realClearInterval(id as Parameters<typeof realClearInterval>[0]);
  };

  const fakeWindow = Object.create(globalThis) as typeof globalThis;
  Object.assign(fakeWindow, { setTimeout, clearTimeout, setInterval, clearInterval });
  Date.now = () => now;
  globalThis.clearTimeout = clearTimeout as typeof globalThis.clearTimeout;
  globalThis.clearInterval = clearInterval as typeof globalThis.clearInterval;
  setQueryTimeoutProvider({
    setTimeout: (run, delay) => setTimeout(run, delay) as unknown as ReturnType<typeof globalThis.setTimeout>,
    clearTimeout,
    setInterval: (run, delay) => setInterval(run, delay) as unknown as ReturnType<typeof globalThis.setInterval>,
    clearInterval,
  });

  return {
    window: fakeWindow,
    async advance(ms) {
      const target = now + ms;
      await turn();
      for (;;) {
        let due: [number, Timer] | undefined;
        for (const entry of timers) {
          const [, timer] = entry;
          if (
            timer.at <= target &&
            (!due || timer.at < due[1].at || (timer.at === due[1].at && timer.seq < due[1].seq))
          )
            due = entry;
        }
        if (!due) break;
        const [id, timer] = due;
        now = timer.at;
        if (timer.every === undefined) timers.delete(id);
        else timers.set(id, { ...timer, at: timer.at + timer.every, seq: seq++ });
        timer.run();
        await turn();
      }
      now = target;
      await turn();
    },
    uninstall() {
      timers.clear();
      Date.now = realNow;
      globalThis.clearTimeout = realClearTimeout;
      globalThis.clearInterval = realClearInterval;
      setQueryTimeoutProvider({
        setTimeout: (run, delay) => realSetTimeout(run, delay),
        clearTimeout,
        setInterval: (run, delay) => globalThis.setInterval(run, delay),
        clearInterval,
      });
    },
  };
}
