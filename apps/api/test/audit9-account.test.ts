import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { scheduler } from "node:timers/promises";
import { beforeAll, describe, expect, it } from "vitest";
import { REALTIME_PROTOCOL_VERSION } from "@foxban/shared";

import { firstWorkspaceId } from "./first-workspace";

/**
 * Account routes. PATCH /me { githubLogin: null } ends the other sessions, revokes the agent credentials and closes
 * the other sessions' sockets only when it really unlinks a GitHub id (ADR 0065, 0090): with nothing linked it changes
 * nothing (the linked case is in agent-credentials.test.ts and session-revocation.test.ts). POST /me/agent-credentials
 * bounds and validates its body as the other JSON routes do.
 */
const ORIGIN = "https://foxban.test";
const PASSWORD = "correct horse battery";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

function request(path: string, method: string, body?: unknown, cookie?: string) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;

/** An account that never linked GitHub, with two sessions, a board and an agent credential for it. */
async function unlinkedAccount() {
  const email = `unlinked-${crypto.randomUUID()}@foxban.test`;
  const signup = await request("/auth/signup", "POST", { email, name: "Unlinked", password: PASSWORD });
  expect(signup.status).toBe(200);
  const cookie = cookieOf(signup);
  const login = await request("/auth/login", "POST", { email, password: PASSWORD });
  expect(login.status).toBe(200);
  const other = cookieOf(login);
  const { id } = await (await request("/me", "GET", undefined, cookie)).json<{ id: string }>();
  const board = await request("/boards", "POST", {
    name: "Unlinked board",
    key: `U${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
    workspaceId: await firstWorkspaceId(cookie),
  }, cookie);
  expect(board.status).toBe(200);
  const issued = await request("/me/agent-credentials", "POST", {
    name: "Unlinked agent", boardIds: [(await board.json<{ id: string }>()).id], scopes: ["boards:read"], currentPassword: PASSWORD,
  }, cookie);
  expect(issued.status).toBe(201);
  const { token } = await issued.json<{ token: string }>();
  return { id, cookie, other, token };
}

/** A presence socket, and its close code or "open" if it is still open after `ms`. */
async function openPresence(cookie: string) {
  const response = await SELF.fetch(`${ORIGIN}/presence/ws?realtimeVersion=${REALTIME_PROTOCOL_VERSION}`, {
    headers: { Upgrade: "websocket", cookie },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
  socket.accept();
  return (ms: number) => Promise.race([closed, scheduler.wait(ms).then(() => "open" as const)]);
}

const callMcp = (token: string) =>
  SELF.fetch(`${ORIGIN}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });

describe("disconnecting GitHub with nothing linked", () => {
  it("leaves the other sessions, their sockets and the agent credentials alone", async () => {
    const account = await unlinkedAccount();
    const presence = await openPresence(account.other);

    const disconnected = await request("/me", "PATCH", { githubLogin: null }, account.cookie);
    expect(disconnected.status).toBe(200);
    expect(await disconnected.json()).toMatchObject({ id: account.id, githubLogin: null });

    expect((await request("/me", "GET", undefined, account.other)).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id=?").bind(account.id).first()).toEqual({ n: 2 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_credentials WHERE user_id=? AND revoked_at IS NULL").bind(account.id).first()).toEqual({ n: 1 });
    expect((await callMcp(account.token)).status).not.toBe(401);
    expect(await presence(300)).toBe("open");
  });

  it("still applies the name sent with it", async () => {
    const account = await unlinkedAccount();
    const renamed = await request("/me", "PATCH", { name: "Renamed", githubLogin: null }, account.cookie);
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({ name: "Renamed", githubLogin: null });
    expect(await env.DB.prepare("SELECT name FROM users WHERE id=?").bind(account.id).first()).toEqual({ name: "Renamed" });
    expect((await request("/me", "GET", undefined, account.other)).status).toBe(200);
  });
});

describe("issuing an agent credential", () => {
  it("refuses a body past 16 KiB with 413, and a malformed or invalid one with 400, storing nothing", async () => {
    const account = await unlinkedAccount();
    const count = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_credentials WHERE user_id=?").bind(account.id).first<{ n: number }>())!.n;
    const before = await count();

    const oversized = await request("/me/agent-credentials", "POST", {
      name: "Too big", boardIds: ["x".repeat(17_000)], scopes: ["boards:read"], currentPassword: PASSWORD,
    }, account.cookie);
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ error: "request too large" });

    const malformed = await SELF.fetch(`${ORIGIN}/me/agent-credentials`, {
      method: "POST", headers: { "content-type": "application/json", cookie: account.cookie }, body: "{",
    });
    expect(malformed.status).toBe(400);
    const invalid = await request("/me/agent-credentials", "POST", { name: "", boardIds: [], scopes: [] }, account.cookie);
    expect(invalid.status).toBe(400);

    expect(await count()).toBe(before);
  });
});
