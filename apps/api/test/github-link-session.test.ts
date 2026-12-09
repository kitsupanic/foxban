import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { PASSWORD, adminSession, installApp, request, useFakeGitHub } from "./github-test-kit";

/**
 * Linking GitHub writes only while the session that started it still exists. A password change ends the
 * other sessions and unlinks GitHub; a callback already past its session read must not link afterwards.
 */
useFakeGitHub();
beforeEach(installApp);

describe("linking GitHub", () => {
  it("links nothing when the session ends while GitHub answers", async () => {
    const cookie = await adminSession();
    const userId = (await (await request("GET", "/me", { headers: { cookie } })).json<{ id: string }>()).id;
    const start = await request("POST", "/auth/github/link", {
      body: JSON.stringify({ currentPassword: PASSWORD }),
      headers: { "content-type": "application/json", cookie },
    });
    expect(start.status).toBe(200);
    const state = new URL((await start.json<{ url: string }>()).url).searchParams.get("state")!;

    // GitHub approves the code; while it answers `GET /user`, a password change elsewhere ends this session.
    const kitFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === "https://github.example" && url.pathname === "/login/oauth/access_token") {
        return Response.json({ access_token: "ghu_raced", token_type: "bearer" });
      }
      if (url.origin === "https://api.github.example" && url.pathname === "/user") {
        await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId).run();
        return Response.json({ id: 2020_0001, login: "raced-account" });
      }
      return kitFetch(input, init);
    }) as typeof fetch;
    let callback: Response;
    try {
      callback = await request("GET", `/auth/github/callback?code=raced&state=${state}`, {
        headers: { cookie: `${cookie}; __Host-github_oauth_state=${state}` },
      });
    } finally {
      globalThis.fetch = kitFetch;
    }

    expect(callback.status).toBe(302);
    expect(new URL(callback.headers.get("location")!).searchParams.get("github")).toBe("error");
    const user = await env.DB.prepare(
      "SELECT github_user_id AS githubUserId, github_login AS githubLogin FROM users WHERE id = ?",
    )
      .bind(userId)
      .first<{ githubUserId: number | null; githubLogin: string | null }>();
    expect(user).toEqual({ githubUserId: null, githubLogin: null });
  });

  it("writes no session row on a callback when no flow is in progress, however often it comes", async () => {
    const cookie = await adminSession();
    await env.DB.exec("CREATE TABLE IF NOT EXISTS test_session_updates (n INTEGER)");
    await env.DB.exec(
      "CREATE TRIGGER test_count_sessions AFTER UPDATE ON sessions BEGIN INSERT INTO test_session_updates VALUES (1); END",
    );
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const callback = await request("GET", "/auth/github/callback?code=x&state=made-up", { headers: { cookie } });
        expect(callback.status).toBe(302);
        expect(new URL(callback.headers.get("location")!).searchParams.get("github")).toBe("error");
      }
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM test_session_updates").first<{ n: number }>()).toEqual({
        n: 0,
      });
    } finally {
      await env.DB.exec("DROP TRIGGER test_count_sessions");
      await env.DB.exec("DROP TABLE test_session_updates");
    }
  });
});
