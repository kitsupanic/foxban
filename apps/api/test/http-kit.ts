import { SELF, env } from "cloudflare:test";
import { expect } from "vitest";

/**
 * The HTTP helpers most suites share: requests to the Worker through `SELF`, the session
 * cookie, a password signup and a board's Durable Object. `SELF` here is the one
 * admin-signups.ts wraps, so a signup on `@foxban.test` through these is an admin.
 * A suite whose helper differs (another return shape, a direct `worker.fetch`) keeps its own.
 */
export const ORIGIN = "https://foxban.test";
export const PASSWORD = "correct horse battery";

/** A request to the Worker: JSON body when given, the session cookie when given, then any extra headers. */
export function request(path: string, method: string, body?: unknown, cookie?: string, extra?: HeadersInit) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookie ? { cookie } : {}),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** `POST` a JSON body. */
export const post = (path: string, body: unknown, cookie?: string, extra?: HeadersInit) =>
  request(path, "POST", body, cookie, extra);

/** `GET` a path. */
export const get = (path: string, cookie?: string, extra?: HeadersInit) =>
  request(path, "GET", undefined, cookie, extra);

/** The `name=value` part of the response's `Set-Cookie`; throws when it set none. */
export function cookieOf(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("response carried no Set-Cookie header");
  return header.split(";")[0]!;
}

/** Signs up with `PASSWORD` (and the invite, when given), named after the address; returns the session cookie. */
export async function signup(email: string, invite?: string): Promise<string> {
  const response = await post("/auth/signup", {
    email,
    name: email.split("@")[0],
    password: PASSWORD,
    ...(invite ? { invite } : {}),
  });
  expect(response.status).toBe(200);
  return cookieOf(response);
}

/** The board's Durable Object stub. */
export const stub = (board: string) => env.BOARD_DO.get(env.BOARD_DO.idFromName(board));

/**
 * The local rate limiter counts in fixed windows aligned to the wall clock (miniflare: `floor(now / period)`), so a
 * test that spends a limit and then expects a 429 fails when a window boundary falls inside it. Waits for the next
 * window when the current one has less than `needMs` left. The tests that call it set a timeout above the longest wait.
 */
export async function startInFreshRateWindow(needMs = 15_000): Promise<void> {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < needMs) await new Promise((resolve) => setTimeout(resolve, left + 100));
}
