import { SELF, env } from "cloudflare:test";
import { scheduler } from "node:timers/promises";
import { beforeEach, describe, expect, it } from "vitest";
import { REALTIME_PROTOCOL_VERSION, SESSION_REVOKED_CLOSE } from "@foxban/shared";
import { sha256Hex } from "../src/auth";
import { firstWorkspaceId } from "./first-workspace";
import { ORIGIN, PASSWORD, adminSession, installApp, request, useFakeGitHub } from "./github-test-kit";

/**
 * Audit 23: creating workspaces and boards is rate limited per user, only an admin's email change remembers the
 * address it left, a user keeps at most 50 sessions, and a GitHub callback whose state matches nothing leaves the
 * flow in progress alone.
 */
useFakeGitHub();
beforeEach(installApp);

function post(path: string, body: unknown, cookie: string, extra?: Record<string, string>): Promise<Response> {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, ...extra },
    body: JSON.stringify(body),
  });
}

/** Signs up `email`; an address off `@foxban.test` is no admin, so an admin's invite lets it in. */
async function signup(email: string): Promise<{ cookie: string; id: string }> {
  const invite = email.endsWith("@foxban.test")
    ? undefined
    : (await (await post("/invites", {}, await adminSession())).json<{ token: string }>()).token;
  const response = await SELF.fetch(`${ORIGIN}/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, name: "Audit", password: PASSWORD, invite }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  const id = (await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>()).id;
  return { cookie, id };
}

/** The local limiter counts in wall-clock minute windows: waits for a fresh one when this one is nearly over. */
async function startInFreshRateWindow(needMs = 15_000): Promise<void> {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < needMs) await new Promise((resolve) => setTimeout(resolve, left + 100));
}

describe("creating workspaces and boards", () => {
  it("shares one per-user limit of 30 a minute", { timeout: 60_000 }, async () => {
    await startInFreshRateWindow();
    const cookie = await adminSession();
    const workspaceId = await firstWorkspaceId(cookie);
    const ip = { "CF-Connecting-IP": "198.51.100.230" };
    const statuses: number[] = [];
    for (let i = 0; i < 15; i++) statuses.push((await post("/workspaces", { name: `W${i}` }, cookie, ip)).status);
    for (let i = 0; i < 15; i++) statuses.push((await post("/boards", { name: `B${i}`, key: `AUDB${i}`, workspaceId }, cookie, ip)).status);
    expect(statuses.slice(0, 15).every((status) => status === 201)).toBe(true);
    expect(statuses.slice(15).every((status) => status === 200)).toBe(true);
    expect((await post("/workspaces", { name: "Over" }, cookie, ip)).status).toBe(429);
    expect((await post("/boards", { name: "Over", key: "AUDOVER", workspaceId }, cookie, ip)).status).toBe(429);
    // Per user: another account is still under it.
    expect((await post("/workspaces", { name: "Other" }, await adminSession(), ip)).status).toBe(201);
  });
});

describe("changing email", () => {
  const released = (email: string) => env.DB.prepare("SELECT 1 AS present FROM released_emails WHERE email = ?").bind(email).first();

  it("remembers the address left only when it is a listed admin's", async () => {
    const plain = await signup("audit23-plain@user.test");
    expect((await post("/auth/email", { email: "audit23-plain-new@user.test", currentPassword: PASSWORD }, plain.cookie)).status).toBe(200);
    expect(await released("audit23-plain@user.test")).toBeNull();

    const admin = await signup("audit23-admin@foxban.test");
    env.ADMIN_EMAILS += ",audit23-admin-new@foxban.test";
    expect((await post("/auth/email", { email: "audit23-admin-new@foxban.test", currentPassword: PASSWORD }, admin.cookie)).status).toBe(200);
    expect(await released("audit23-admin@foxban.test")).toEqual({ present: 1 });
  });
});

describe("sessions per user", () => {
  const login = (email: string) =>
    SELF.fetch(`${ORIGIN}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
  const count = async (userId: string) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").bind(userId).first<{ n: number }>())!.n;
  const present = (rowId: string) => env.DB.prepare("SELECT 1 AS present FROM sessions WHERE id = ?").bind(rowId).first();

  /** `n` older live sessions beside the signup's own, the oldest first: each a raw cookie id and its row id. */
  async function seedOlder(userId: string, n: number): Promise<Array<{ raw: string; rowId: string }>> {
    const now = Date.now();
    const sessions = await Promise.all(
      Array.from({ length: n }, async () => {
        const raw = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
        return { raw, rowId: await sha256Hex(raw) };
      }),
    );
    await env.DB.batch(
      sessions.map(({ rowId }, i) =>
        env.DB.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)").bind(rowId, userId, now + 60_000 + i),
      ),
    );
    return sessions;
  }

  /** A presence socket held by the session whose cookie id is `raw`; resolves its close code, or "open" after `ms`. */
  async function presenceSocket(raw: string): Promise<(ms?: number) => Promise<number | "open">> {
    const response = await SELF.fetch(`${ORIGIN}/presence/ws?realtimeVersion=${REALTIME_PROTOCOL_VERSION}`, {
      headers: { Upgrade: "websocket", cookie: `__Host-session=${raw}` },
    });
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
    socket.accept();
    return (ms = 5_000) => Promise.race([closed, scheduler.wait(ms).then(() => "open" as const)]);
  }

  it("keeps the newest 50: a sign-in past them ends the oldest and closes its sockets", async () => {
    const { id } = await signup("audit23-sessions@user.test");
    const older = await seedOlder(id, 49);
    expect(await count(id)).toBe(50);
    const oldestSocket = await presenceSocket(older[0]!.raw);
    const nextSocket = await presenceSocket(older[1]!.raw);

    const response = await login("audit23-sessions@user.test");
    expect(response.status).toBe(200);
    const fresh = await sha256Hex(response.headers.get("set-cookie")!.split(";")[0]!.slice("__Host-session=".length));
    expect(await count(id)).toBe(50);
    expect(await present(older[0]!.rowId)).toBeNull();
    expect(await present(older[1]!.rowId)).toEqual({ present: 1 });
    expect(await present(fresh)).toEqual({ present: 1 });
    // The trimmed row's socket is told (ADR 0082); a kept one is not.
    expect(await oldestSocket()).toBe(SESSION_REVOKED_CLOSE);
    expect(await nextSocket(300)).toBe("open");
  });

  it("ends at most 100 per sign-in, the most one revocation names; the next sign-in trims the rest", async () => {
    const { id } = await signup("audit23-many@user.test");
    await seedOlder(id, 160);
    expect(await count(id)).toBe(161);

    // 162 with this sign-in's row, 112 past the cap: 100 go now.
    expect((await login("audit23-many@user.test")).status).toBe(200);
    expect(await count(id)).toBe(62);

    expect((await login("audit23-many@user.test")).status).toBe(200);
    expect(await count(id)).toBe(50);
  });
});

describe("the GitHub link callback", () => {
  it("leaves the flow in progress alone when the state matches nothing", async () => {
    const cookie = await adminSession();
    const start = await request("POST", "/auth/github/link", {
      body: JSON.stringify({ currentPassword: PASSWORD }),
      headers: { "content-type": "application/json", cookie },
    });
    expect(start.status).toBe(200);
    const state = new URL((await start.json<{ url: string }>()).url).searchParams.get("state")!;
    const storedFlow = async () =>
      env.DB.prepare("SELECT github_link_state_hash AS hash, github_link_purpose AS purpose FROM sessions WHERE id = ?")
        .bind(await sha256Hex(cookie.slice("__Host-session=".length)))
        .first<{ hash: string | null; purpose: string | null }>();
    expect(await storedFlow()).toEqual({ hash: await sha256Hex(state), purpose: "link" });

    // A cross-site navigation with a made-up state: the usual error, and nothing cleared, the cookie included.
    const bogus = await request("GET", "/auth/github/callback?code=x&state=made-up", {
      headers: { cookie: `${cookie}; __Host-github_oauth_state=${state}` },
    });
    expect(bogus.status).toBe(302);
    expect(new URL(bogus.headers.get("location")!).searchParams.get("github")).toBe("error");
    expect(bogus.headers.get("set-cookie") ?? "").not.toContain("github_oauth_state");
    expect(await storedFlow()).toEqual({ hash: await sha256Hex(state), purpose: "link" });

    // The real callback still finishes it, and spends it.
    const kitFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === "https://github.example" && url.pathname === "/login/oauth/access_token") {
        return Response.json({ access_token: "ghu_audit23", token_type: "bearer" });
      }
      if (url.origin === "https://api.github.example" && url.pathname === "/user") return Response.json({ id: 2023_0001, login: "audit23" });
      return kitFetch(input, init);
    }) as typeof fetch;
    let real: Response;
    try {
      real = await request("GET", `/auth/github/callback?code=x&state=${state}`, {
        headers: { cookie: `${cookie}; __Host-github_oauth_state=${state}` },
      });
    } finally {
      globalThis.fetch = kitFetch;
    }
    expect(real.headers.get("location")).toBe("https://app.example/profile");
    expect(real.headers.get("set-cookie") ?? "").toContain("github_oauth_state=;");
    expect(await storedFlow()).toEqual({ hash: null, purpose: null });
  });
});
