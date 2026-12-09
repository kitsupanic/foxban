import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { firstWorkspaceId } from "./first-workspace";
import { ORIGIN, OWNER, adminSession, deliver, installApp, installation, repo, useFakeGitHub } from "./github-test-kit";
import { post, request, startInFreshRateWindow } from "./http-kit";

/**
 * Creating a workspace invite, moving or deleting a board and editing a profile, board or workspace are rate limited (a
 * move's replay is not), an unchanged edit writes no row, an avatar is
 * at most 1 MiB, a GitHub sign-in callback whose state does not match leaves the flow's cookies alone, and a pasted
 * pull request URL naming no connected repo's stored name asks for the repository while any repo is connected.
 */
useFakeGitHub();
beforeEach(installApp);

const IP = { "CF-Connecting-IP": "198.51.100.250" };

/** A fresh board key: a letter, then hex digits. */
const freshKey = () => `A${crypto.randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`;

const userId = async (cookie: string) =>
  (await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>()).id;

/**
 * Spends `key` on the auth limiter, right before the request it should refuse. Starts in a fresh fixed window first, so
 * a window boundary cannot fall between the spending and that request.
 */
async function spend(key: string): Promise<void> {
  await startInFreshRateWindow(5_000);
  for (let i = 0; i < 200 && (await env.AUTH_RATE_LIMITER.limit({ key })).success; i++);
}

describe("creating a workspace invite", () => {
  it("answers 429 once the user's create limit is spent", async () => {
    const cookie = await adminSession();
    const workspaceId = await firstWorkspaceId(cookie);
    expect((await post(`/workspaces/${workspaceId}/invites`, {}, cookie, IP)).status).toBe(201);
    await spend(`create:${await userId(cookie)}`);
    const limited = await post(`/workspaces/${workspaceId}/invites`, {}, cookie, IP);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "too many requests" });
  });
});

describe("moving a board to another workspace", () => {
  it("answers 429 once the user's access-change limit is spent, and still answers a replay", async () => {
    const cookie = await adminSession();
    const from = await firstWorkspaceId(cookie);
    const created = await post("/workspaces", { name: "Destination" }, cookie);
    expect(created.status).toBe(201);
    const to = (await created.json<{ workspace: { id: string } }>()).workspace.id;
    const board = await post("/boards", { name: "Moving", key: freshKey(), workspaceId: from }, cookie);
    expect(board.status).toBe(200);
    const boardId = (await board.json<{ id: string }>()).id;
    const version = (await env.DB.prepare("SELECT access_version AS v FROM boards WHERE id=?")
      .bind(boardId)
      .first<{ v: number }>())!.v;
    const move = {
      operationId: crypto.randomUUID(),
      destinationWorkspaceId: to,
      expectedWorkspaceId: from,
      expectedAccessVersion: version,
    };
    expect((await post(`/boards/${boardId}/move-workspace`, move, cookie)).status).toBe(200);

    await spend(`access:${await userId(cookie)}`);
    // The exact replay is answered from the journal, without spending the limit.
    const replay = await post(`/boards/${boardId}/move-workspace`, move, cookie, IP);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ state: "completed" });
    const back = {
      operationId: crypto.randomUUID(),
      destinationWorkspaceId: from,
      expectedWorkspaceId: to,
      expectedAccessVersion: version + 1,
    };
    const limited = await post(`/boards/${boardId}/move-workspace`, back, cookie, IP);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "too many requests" });
    expect(await env.DB.prepare("SELECT workspace_id AS w FROM boards WHERE id=?").bind(boardId).first()).toEqual({
      w: to,
    });
  });
});

describe("deleting a board", () => {
  it("answers 429 once the user's access-change limit is spent and keeps the board", async () => {
    const cookie = await adminSession();
    const workspaceId = await firstWorkspaceId(cookie);
    const board = await post("/boards", { name: "Doomed", key: freshKey(), workspaceId }, cookie);
    expect(board.status).toBe(200);
    const boardId = (await board.json<{ id: string }>()).id;

    await spend(`access:${await userId(cookie)}`);
    const limited = await request(
      `/boards/${boardId}?operationId=${crypto.randomUUID()}`,
      "DELETE",
      undefined,
      cookie,
      IP,
    );
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "too many requests" });
    expect(await env.DB.prepare("SELECT id FROM boards WHERE id=?").bind(boardId).first()).toEqual({ id: boardId });
  });
});

describe("editing a profile, a board or a workspace", () => {
  /** Counts row updates on `table` from here on, through a trigger the test drops again. */
  async function countUpdates(table: string): Promise<{ count: () => Promise<number>; done: () => Promise<void> }> {
    await env.DB.exec("CREATE TABLE IF NOT EXISTS test_row_updates (t TEXT)");
    await env.DB.exec(
      `CREATE TRIGGER test_count_${table} AFTER UPDATE ON ${table} BEGIN INSERT INTO test_row_updates VALUES ('${table}'); END`,
    );
    return {
      count: async () =>
        (await env.DB.prepare("SELECT COUNT(*) AS n FROM test_row_updates WHERE t=?")
          .bind(table)
          .first<{ n: number }>())!.n,
      done: async () => {
        await env.DB.exec(`DROP TRIGGER test_count_${table}`);
        await env.DB.exec("DELETE FROM test_row_updates");
      },
    };
  }

  it("answers 429 once each route's per-user limit is spent", async () => {
    const cookie = await adminSession();
    const id = await userId(cookie);
    const workspaceId = await firstWorkspaceId(cookie);
    const board = await post("/boards", { name: "Edited", key: freshKey(), workspaceId }, cookie);
    const boardId = (await board.json<{ id: string }>()).id;

    for (const [key, path, body] of [
      [`profile:${id}`, "/me", { name: "Renamed" }],
      [`board-edit:${id}`, `/boards/${boardId}`, { name: "Renamed" }],
      [`workspace-edit:${id}`, `/workspaces/${workspaceId}`, { name: "Renamed" }],
    ] as const) {
      expect((await request(path, "PATCH", body, cookie, IP)).status).toBe(200);
      await spend(key);
      const limited = await request(path, "PATCH", { name: "Again" }, cookie, IP);
      expect(limited.status).toBe(429);
      expect(await limited.json()).toEqual({ error: "too many requests" });
    }
  });

  it("writes no row when every value is already there, and still answers the current state", async () => {
    const cookie = await adminSession();
    const workspaceId = await firstWorkspaceId(cookie);
    const key = freshKey();
    const board = await post("/boards", { name: "Same", key, workspaceId }, cookie);
    const boardId = (await board.json<{ id: string }>()).id;

    const users = await countUpdates("users");
    expect((await request("/me", "PATCH", { name: "Same name", timezone: "Europe/Berlin" }, cookie)).status).toBe(200);
    expect(await users.count()).toBe(1);
    const same = await request("/me", "PATCH", { name: "Same name", timezone: "Europe/Berlin" }, cookie);
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ name: "Same name", timezone: "Europe/Berlin" });
    expect(await users.count()).toBe(1);
    await users.done();

    const boards = await countUpdates("boards");
    const unchanged = await request(`/boards/${boardId}`, "PATCH", { name: "Same", key }, cookie);
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).toMatchObject({ id: boardId, name: "Same", key });
    expect(await boards.count()).toBe(0);
    expect((await request(`/boards/${boardId}`, "PATCH", { name: "Changed" }, cookie)).status).toBe(200);
    expect(await boards.count()).toBe(1);
    await boards.done();

    const updatedAt = () =>
      env.DB.prepare("SELECT name, updated_at AS at FROM workspaces WHERE id=?")
        .bind(workspaceId)
        .first<{ name: string; at: number }>();
    const before = (await updatedAt())!;
    const workspace = await request(`/workspaces/${workspaceId}`, "PATCH", { name: before.name }, cookie);
    expect(workspace.status).toBe(200);
    expect(await workspace.json()).toMatchObject({ workspace: { id: workspaceId, name: before.name } });
    expect(await updatedAt()).toEqual(before);
  });
});

describe("uploading an avatar", () => {
  const upload = (cookie: string, body: Uint8Array) =>
    SELF.fetch(`${ORIGIN}/me/avatar`, { method: "POST", headers: { "content-type": "image/webp", cookie }, body });

  it("refuses a body past 1 MiB with 413 and takes one of exactly 1 MiB", async () => {
    const cookie = await adminSession();
    const big = await upload(cookie, new Uint8Array(1024 * 1024 + 1));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: "file exceeds maximum size of 1 MB" });
    expect((await upload(cookie, new Uint8Array(1024 * 1024).fill(1))).status).toBe(200);
  });
});

describe("the GitHub sign-in callback", () => {
  const FLOW = ["__Host-github_login_state", "__Host-github_login_invite", "__Host-github_login_workspace_invite"];
  const CONTINUATION = "ws-case25.token25";

  /** Begins a sign-in carrying an invite and a workspace invitation; answers its state and the cookies it set. */
  async function begin(): Promise<{ state: string; cookie: string }> {
    const start = await SELF.fetch(
      `${ORIGIN}/auth/github/login/start?invite=invite25&workspaceInvite=${CONTINUATION}`,
      { redirect: "manual" },
    );
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const cookie = start.headers
      .getSetCookie()
      .map((header) => header.split(";")[0])
      .join("; ");
    expect(FLOW.every((name) => cookie.includes(`${name}=`))).toBe(true);
    return { state, cookie };
  }
  const callback = (query: string, cookie: string, extra?: Record<string, string>) =>
    SELF.fetch(`${ORIGIN}/auth/github/login/callback${query}`, { headers: { cookie, ...extra }, redirect: "manual" });
  const touched = (response: Response) =>
    response.headers.getSetCookie().filter((header) => FLOW.some((name) => header.startsWith(`${name}=`)));

  it("leaves the flow's cookies alone on a made-up or missing state and when rate limited, and spends them once the state matches", async () => {
    const admin = await adminSession();
    await env.DB.prepare("UPDATE users SET github_user_id = ?, github_login = ? WHERE id = ?")
      .bind(2025_0025, "case25", await userId(admin))
      .run();
    const { state, cookie } = await begin();

    for (const query of ["?code=x&state=made-up", "?code=x"]) {
      const forged = await callback(query, cookie);
      expect(forged.status).toBe(302);
      expect(forged.headers.get("location")).toContain("github=error");
      expect(touched(forged)).toEqual([]);
    }
    const ip = "198.51.100.251";
    await spend(ip);
    const limited = await callback(`?code=x&state=${state}`, cookie, { "CF-Connecting-IP": ip });
    expect(limited.headers.get("location")).toContain("github=rate-limited");
    expect(touched(limited)).toEqual([]);

    const kitFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === "https://github.example" && url.pathname === "/login/oauth/access_token") {
        return Response.json({ access_token: "ghu_case25", token_type: "bearer" });
      }
      if (url.origin === "https://api.github.example" && url.pathname === "/user")
        return Response.json({ id: 2025_0025, login: "case25" });
      return kitFetch(input, init);
    }) as typeof fetch;
    let real: Response;
    try {
      real = await callback(`?code=x&state=${state}`, cookie);
    } finally {
      globalThis.fetch = kitFetch;
    }
    expect(real.headers.get("location")).toBe(`https://app.example/join-workspace/ws-case25#invite=token25`);
    expect(
      touched(real)
        .map((header) => header.split("=")[0])
        .sort(),
    ).toEqual([...FLOW].sort());
    expect(touched(real).every((header) => /^[^=]+=;/.test(header))).toBe(true);
  });
});

describe("linking a pull request by its URL", () => {
  const link = async (cookie: string, pullRequest: string) => {
    const created = await post(
      "/boards",
      { name: "Links", key: freshKey(), workspaceId: await firstWorkspaceId(cookie) },
      cookie,
    );
    expect(created.status).toBe(200);
    const { id } = await created.json<{ id: string }>();
    const response = await post(
      `/boards/${id}/cards/${crypto.randomUUID()}/development/pull-requests`,
      { pullRequest },
      cookie,
    );
    return [response.status, (await response.json<{ code: string }>()).code] as const;
  };

  it("asks for the repository when the URL's name matches no connected repo's stored name, as after a rename", async () => {
    await env.DB.exec("DELETE FROM github_repos");
    const cookie = await adminSession();
    expect(await link(cookie, `https://github.com/${OWNER}/renamed/pull/5`)).toEqual([409, "repo_not_connected"]);

    expect(
      (
        await deliver("installation", {
          action: "created",
          installation: installation(),
          repositories: [repo(101, `${OWNER}/api`)],
        })
      ).status,
    ).toBe(200);
    expect(await link(cookie, `https://github.com/${OWNER}/renamed/pull/5`)).toEqual([400, "repository_required"]);
  });
});
