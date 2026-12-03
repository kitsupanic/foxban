import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { firstWorkspaceId } from "./first-workspace";
import { ORIGIN, PASSWORD, adminSession, installApp, request, useFakeGitHub } from "./github-test-kit";
import { queriesOf, workerWithPausedD1 } from "./paused-d1";

/**
 * Audit 33, accounts: a GitHub link or an agent credential begun before a password change (or, for a link, a GitHub
 * disconnect) on the same session does not finish after it; and an email change answers a listed admin's taken
 * address as it answers any taken one.
 */
useFakeGitHub();
beforeEach(installApp);

const NEW_PASSWORD = "another horse battery";

function post(path: string, body: unknown, cookie?: string): Promise<Response> {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}
const changePassword = (cookie: string) => post("/auth/password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, cookie);
const userId = async (cookie: string) => (await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>()).id;
const linked = (id: string) => env.DB.prepare("SELECT github_user_id AS id FROM users WHERE id = ?").bind(id).first("id");
const stateOf = async (start: Response) => new URL((await start.json<{ url: string }>()).url).searchParams.get("state")!;

async function beginLink(cookie: string): Promise<string> {
  const start = await post("/auth/github/link", { currentPassword: PASSWORD }, cookie);
  expect(start.status).toBe(200);
  return stateOf(start);
}

/** The link callback, GitHub answering `account`; `during` runs while it answers. Resolves the `?github=` reason, null when it linked. */
async function finishLink(cookie: string, state: string, account: number, during?: () => Promise<unknown>): Promise<string | null> {
  const kitFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === "https://github.example" && url.pathname === "/login/oauth/access_token") {
      return Response.json({ access_token: "ghu_audit33", token_type: "bearer" });
    }
    if (url.origin === "https://api.github.example" && url.pathname === "/user") {
      await during?.();
      return Response.json({ id: account, login: `audit33-${account}` });
    }
    return kitFetch(input, init);
  }) as typeof fetch;
  try {
    const callback = await request("GET", `/auth/github/callback?code=x&state=${state}`, {
      headers: { cookie: `${cookie}; __Host-github_oauth_state=${state}` },
    });
    expect(callback.status).toBe(302);
    return new URL(callback.headers.get("location")!).searchParams.get("github");
  } finally {
    globalThis.fetch = kitFetch;
  }
}

describe("a GitHub link and a password change on the same session", () => {
  it("does not finish a link begun before the change", async () => {
    const cookie = await adminSession();
    const state = await beginLink(cookie);
    expect((await changePassword(cookie)).status).toBe(200);
    expect(await finishLink(cookie, state, 3300_0001)).toBe("error");
    expect(await linked(await userId(cookie))).toBeNull();
  });

  it("does not finish one whose callback waits on GitHub during the change", async () => {
    const cookie = await adminSession();
    const state = await beginLink(cookie);
    const reason = await finishLink(cookie, state, 3300_0002, async () => expect((await changePassword(cookie)).status).toBe(200));
    expect(reason).toBe("error");
    expect(await linked(await userId(cookie))).toBeNull();
  });

  it("does not finish one whose start had checked the old password when the change landed", async () => {
    const body = { currentPassword: PASSWORD };
    const steps = await queriesOf(async (hooked) => hooked.fetch("/auth/github/link", "POST", { cookie: await adminSession() }, body));
    const cookie = await adminSession();
    // The last query is the one that stores the flow.
    const raced = workerWithPausedD1(async (n) => {
      if (n === steps - 1) expect((await changePassword(cookie)).status).toBe(200);
    });
    const start = await raced.fetch("/auth/github/link", "POST", { cookie }, body);
    expect(start.status).toBe(200);
    expect(await finishLink(cookie, await stateOf(start), 3300_0003)).toBe("error");
    expect(await linked(await userId(cookie))).toBeNull();
  });

  it("leaves a link alone when the change is refused", async () => {
    const cookie = await adminSession();
    const state = await beginLink(cookie);
    expect((await post("/auth/password", { currentPassword: "wrong horse battery", newPassword: NEW_PASSWORD }, cookie)).status).toBe(401);
    expect(await finishLink(cookie, state, 3300_0004)).toBeNull();
    expect(await linked(await userId(cookie))).toBe(3300_0004);
  });
});

describe("a GitHub link and a disconnect on the same session", () => {
  const disconnect = (cookie: string) =>
    SELF.fetch(`${ORIGIN}/me`, { method: "PATCH", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ githubLogin: null }) });

  it("drops the link in progress, but only when there was something to disconnect", async () => {
    const cookie = await adminSession();
    const id = await userId(cookie);
    const first = await beginLink(cookie);
    // Nothing linked yet: the disconnect changes nothing, and the link finishes.
    expect((await disconnect(cookie)).status).toBe(200);
    expect(await finishLink(cookie, first, 3300_0005)).toBeNull();
    expect(await linked(id)).toBe(3300_0005);

    const second = await beginLink(cookie);
    expect((await disconnect(cookie)).status).toBe(200);
    expect(await linked(id)).toBeNull();
    expect(await finishLink(cookie, second, 3300_0005)).toBe("error");
    expect(await linked(id)).toBeNull();
  });
});

describe("issuing an agent credential during a password change on the same session", () => {
  it("issues none once the password it proved is replaced", async () => {
    const cookie = await adminSession();
    const board = await post("/boards", { name: "Agent board", key: `C${crypto.randomUUID().slice(0, 6).toUpperCase()}`, workspaceId: await firstWorkspaceId(cookie) }, cookie);
    expect(board.status).toBe(200);
    const body = { name: "Raced", boardIds: [(await board.json<{ id: string }>()).id], scopes: ["boards:read"], expiresInDays: 1, currentPassword: PASSWORD };
    const steps = await queriesOf(async (hooked) => expect((await hooked.fetch("/me/agent-credentials", "POST", { cookie }, body)).status).toBe(201));
    // The last query is the insert: by then the old password was checked.
    const raced = workerWithPausedD1(async (n) => {
      if (n === steps - 1) expect((await changePassword(cookie)).status).toBe(200);
    });
    expect((await raced.fetch("/me/agent-credentials", "POST", { cookie }, body)).status).toBe(401);
    const live = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_credentials WHERE user_id = ? AND revoked_at IS NULL").bind(await userId(cookie)).first("n");
    expect(live).toBe(0);
  });
});

describe("changing email to a taken address", () => {
  const TAKEN = { status: 409, body: { error: "email already registered" } };
  const REFUSED = { status: 403, body: { error: "email cannot change administrator access" } };

  /** Signs up `email`; an address off `@foxban.test` is no admin, so an admin's invite lets it in. */
  async function signup(email: string): Promise<string> {
    const invite = email.endsWith("@foxban.test") ? undefined : (await (await post("/invites", {}, await adminSession())).json<{ token: string }>()).token;
    const response = await post("/auth/signup", { email, name: "Audit", password: PASSWORD, invite });
    expect(response.status).toBe(200);
    return response.headers.get("set-cookie")!.split(";")[0]!;
  }
  async function change(cookie: string, email: string) {
    const response = await post("/auth/email", { email, currentPassword: PASSWORD }, cookie);
    return response.status === 200 ? { status: 200 } : { status: response.status, body: await response.json() };
  }

  it("answers alike for a listed admin's address, one an Admin moved off, and anyone else's", async () => {
    const tag = crypto.randomUUID();
    const admin = await signup(`audit33-admin-${tag}@foxban.test`);
    await signup(`audit33-other-${tag}@user.test`);
    const released = `audit33-released-${tag}@foxban.test`;
    const mover = await signup(released);
    env.ADMIN_EMAILS += `,audit33-moved-${tag}@foxban.test,audit33-free-${tag}@foxban.test`;
    expect(await change(mover, `audit33-moved-${tag}@foxban.test`)).toEqual({ status: 200 });

    const own = `audit33-plain-${tag}@user.test`;
    const plain = await signup(own);
    expect(await change(plain, `audit33-other-${tag}@user.test`)).toEqual(TAKEN);
    expect(await change(plain, `audit33-admin-${tag}@foxban.test`)).toEqual(TAKEN);
    expect(await change(plain, released)).toEqual(TAKEN);
    // A free listed address is still refused as one, and the account's own address still passes.
    expect(await change(plain, `audit33-free-${tag}@foxban.test`)).toEqual(REFUSED);
    expect(await change(plain, own)).toEqual({ status: 200 });

    // An Admin hears the same of a taken address, is refused a free one that would end their access, and may still take a released one.
    expect(await change(admin, own)).toEqual(TAKEN);
    expect(await change(admin, `audit33-unknown-${tag}@user.test`)).toEqual(REFUSED);
    expect(await change(admin, released)).toEqual({ status: 200 });
  });
});
