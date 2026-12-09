import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { DemoShell } from "../lib/demo-shell";
import { boardReplaced, demoServer } from "./instance";
import { DEMO_BOARD_KEY, DEMO_UNAVAILABLE } from "./rest";

/** The project's own repository, whose README explains self-hosting: a project link, not instance config (ADR 0021). */
const RUN_YOUR_OWN_URL = "https://github.com/kitsupanic/foxban#readme";

function DemoBanner() {
  const ref = useRef<HTMLDivElement>(null);
  // The app's pages are viewport-tall: they fit under the banner, whatever its height, so the page never scrolls.
  useLayoutEffect(() => {
    const banner = ref.current;
    if (!banner) return;
    const root = document.documentElement.style;
    const observer = new ResizeObserver(() =>
      root.setProperty("--app-viewport", `calc(100dvh - ${banner.offsetHeight}px)`),
    );
    observer.observe(banner);
    return () => {
      observer.disconnect();
      root.removeProperty("--app-viewport");
    };
  }, []);
  const [startOverFailed, setStartOverFailed] = useState(false);
  const replaced = useSyncExternalStore(boardReplaced.subscribe, boardReplaced.get);
  const startOver = () => {
    if (!demoServer.startOver()) {
      setStartOverFailed(true);
      return;
    }
    // This page shows the fresh board now, even if the reload below is cancelled (a card draft open).
    boardReplaced.set(false);
    setStartOverFailed(false);
    // A fresh page drops every cache of the old board (comments, history) along with it.
    window.location.reload();
  };
  return (
    <div
      ref={ref}
      role="region"
      aria-label="Demo"
      className="flex items-center justify-center gap-3 bg-secondary px-3 py-1 text-xs text-secondary-foreground"
    >
      <p>
        This is a demo. Changes stay in this browser.{" "}
        <a
          href={RUN_YOUR_OWN_URL}
          className="font-medium underline underline-offset-2"
          target="_blank"
          rel="noreferrer"
        >
          Run your own →
        </a>
      </p>
      <button
        type="button"
        onClick={startOver}
        className="rounded-md border border-input bg-background px-2 py-0.5 font-medium hover:bg-accent"
      >
        Start over
      </button>
      {startOverFailed && (
        <p role="alert">
          Could not start over: this browser's storage refused it. Clearing this site's data starts over too.
        </p>
      )}
      {replaced && (
        <p role="alert">
          This demo board was replaced in another tab or by clearing site data.{" "}
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-md border border-input bg-background px-2 py-0.5 font-medium hover:bg-accent"
          >
            Reload
          </button>
        </p>
      )}
    </div>
  );
}

/** The demo build's `src/lib/demo-shell.ts` (aliased in by `vite --mode demo`). */
export const demoShell: DemoShell = { boardKey: DEMO_BOARD_KEY, Banner: DemoBanner, unavailable: DEMO_UNAVAILABLE };

// Every value the real module exports, this one exports too: one added there fails `pnpm typecheck` here, not only the demo build.
({ demoShell }) satisfies Record<keyof typeof import("../lib/demo-shell"), unknown>;
