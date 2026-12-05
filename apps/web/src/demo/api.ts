import { hc } from "hono/client";
import type { AppType } from "@foxban/api";
import { isInstancePath } from "../lib/instance-paths";
import { demoServer } from "./instance";

/**
 * The demo build's `src/lib/api.ts` (aliased in by `vite --mode demo`, ADR 0132): the same typed
 * client, answered by the in-browser demo server instead of the Worker. Only types come from the
 * real module, so none of its code is loaded.
 */
export type { Member, MemberCandidate } from "../lib/api";

const platformFetch = globalThis.fetch.bind(globalThis);

function demoFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input instanceof Request ? input : new URL(String(input), location.href), init);
  const url = new URL(request.url);
  if (url.origin !== location.origin || !isInstancePath(url.pathname)) return platformFetch(input, init);
  return demoServer.fetch(request);
}

// Every request goes through the global `fetch`: the typed client's, which looks it up when it sends, and the reads
// that call `fetch` directly. Both reach the demo server.
globalThis.fetch = demoFetch;

export const api = hc<AppType>("/");

// Every value the real module exports, this one exports too: one added there fails `pnpm typecheck` here, not only the demo build.
({ api }) satisfies Record<keyof typeof import("../lib/api"), unknown>;
