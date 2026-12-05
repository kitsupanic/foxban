import type { ComponentType } from "react";

/** What the app shell does differently in the demo build (ADR 0132). */
export type DemoShell = {
  /** The one board there is: every other route redirects to it. */
  boardKey: string;
  /** The thin banner above every page. */
  Banner: ComponentType;
};

/** Null in the normal build; `vite --mode demo` aliases this module to `src/demo/shell.tsx`. */
export const demoShell: DemoShell | null = null;
