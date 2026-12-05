import { hc } from "hono/client";
import type { AppType } from "@foxban/api";
import { demoServer } from "./instance";

/**
 * The demo build's `src/lib/api.ts` (aliased in by `vite --mode demo`, ADR 0132): the same typed
 * client, answered by the in-browser demo server instead of the Worker. Only types come from the
 * real module, so none of its code is loaded.
 */
export type { Member, MemberCandidate } from "../lib/api";

/** The paths the Worker serves (the dev proxy's list); everything else, like the built assets, is a real file. */
const INSTANCE_PATHS = /^\/(me|boards|workspaces|users|invites|auth|presence|mcp|github-app|access-changes)(\/|$)/;

const platformFetch = globalThis.fetch.bind(globalThis);

function demoFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input instanceof Request ? input : new URL(String(input), location.href), init);
  const url = new URL(request.url);
  if (url.origin !== location.origin || !INSTANCE_PATHS.test(url.pathname)) return platformFetch(input, init);
  return demoServer.fetch(request);
}

// Some reads call `fetch` directly instead of through the typed client; they reach the demo server too.
globalThis.fetch = demoFetch;

export const api = hc<AppType>("/", { fetch: demoFetch });
