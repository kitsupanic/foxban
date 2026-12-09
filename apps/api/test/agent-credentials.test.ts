import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { firstWorkspaceId } from "./first-workspace";
import { beforeAll, describe, expect, it } from "vitest";
import {
  LIVE_CREDENTIAL_CAP,
  TOTAL_CREDENTIAL_CAP,
  listAuthorizedBoards,
  pruneAgentCredentials,
} from "../src/agent-credentials";
import { sha256Hex, type SessionUser } from "../src/auth";
import { queriesOf, workerWithPausedD1 } from "./paused-d1";
import { ORIGIN, PASSWORD, cookieOf as sessionCookie } from "./http-kit";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

async function signup(email: string): Promise<string> {
  const response = await SELF.fetch(`${ORIGIN}/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, name: email, password: PASSWORD }),
  });
  expect(response.status).toBe(200);
  return sessionCookie(response);
}

async function createBoard(cookie: string): Promise<string> {
  const response = await SELF.fetch(`${ORIGIN}/boards`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({
      name: "Agent board",
      key: `A${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
      workspaceId: await firstWorkspaceId(cookie),
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json<{ id: string }>()).id;
}

describe("agent credentials", () => {
  it("issues once, lists metadata, stores only a digest, and revokes idempotently", async () => {
    const cookie = await signup(`credential-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const issue = await SELF.fetch(`${ORIGIN}/me/agent-credentials`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "Harness",
        boardIds: [boardId],
        scopes: ["boards:read"],
        expiresInDays: 1,
        currentPassword: PASSWORD,
      }),
    });
    expect(issue.status).toBe(201);
    expect(issue.headers.get("cache-control")).toBe("no-store");
    const issued = await issue.json<{ credential: { id: string }; token: string }>();
    expect(issued.token).toMatch(/^foxban_mcp_[A-Za-z0-9_-]{43}$/);
    const stored = await env.DB.prepare("SELECT token_hash AS tokenHash FROM agent_credentials WHERE id = ?")
      .bind(issued.credential.id)
      .first<{ tokenHash: string }>();
    expect(stored?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored?.tokenHash).not.toContain(issued.token);

    const list = await SELF.fetch(`${ORIGIN}/me/agent-credentials`, { headers: { cookie } });
    expect(list.status).toBe(200);
    const listed = await list.json<{ credentials: Array<Record<string, unknown>>; nextCursor: string | null }>();
    expect(listed.credentials).toHaveLength(1);
    expect(listed.credentials[0]).not.toHaveProperty("token");
    expect(listed.credentials[0]).not.toHaveProperty("tokenHash");

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const revoked = await SELF.fetch(`${ORIGIN}/me/agent-credentials/${issued.credential.id}`, {
        method: "DELETE",
        headers: { cookie },
      });
      expect(revoked.status).toBe(204);
    }
    const denied = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${issued.token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(denied.status).toBe(401);
  });

  it("refuses an expired token, as it does a revoked one", async () => {
    const cookie = await signup(`credential-expiry-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const issue = await SELF.fetch(`${ORIGIN}/me/agent-credentials`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "Short lived",
        boardIds: [boardId],
        scopes: ["boards:read"],
        expiresInDays: 1,
        currentPassword: PASSWORD,
      }),
    });
    const issued = await issue.json<{ credential: { id: string }; token: string }>();
    const call = () =>
      SELF.fetch(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${issued.token}`, "content-type": "application/json" },
        body: "{}",
      });
    expect((await call()).status).not.toBe(401);

    await env.DB.prepare("UPDATE agent_credentials SET created_at = ?1 - 1000, expires_at = ?1 WHERE id = ?2")
      .bind(Date.now() - 1000, issued.credential.id)
      .run();
    expect((await call()).status).toBe(401);
  });

  it("issues and lists a credential for the full 100 boards", async () => {
    const cookie = await signup(`credential-many-${crypto.randomUUID()}@foxban.test`);
    const boardIds: string[] = [];
    for (let i = 0; i < 100; i += 1) boardIds.push(await createBoard(cookie));
    const issue = (ids: string[]) =>
      SELF.fetch(`${ORIGIN}/me/agent-credentials`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "Many", boardIds: ids, scopes: ["boards:read"], currentPassword: PASSWORD }),
      });
    expect((await issue(boardIds)).status).toBe(201);
    // The MCP board list reads the same 100 ids; D1 refuses a query with more than 100 bound parameters.
    const user = await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<SessionUser>();
    expect(await listAuthorizedBoards(env, { user, boardIds })).toHaveLength(100);
    // One board the user cannot open still refuses the whole batch.
    expect((await issue([...boardIds.slice(1), crypto.randomUUID()])).status).toBe(403);
  });

  it("keeps bearer tokens exclusive to MCP and rejects inaccessible board batches", async () => {
    const anonymous = await SELF.fetch(`${ORIGIN}/me/agent-credentials`);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("cache-control")).toBe("no-store");
    const owner = await signup(`credential-owner-${crypto.randomUUID()}@foxban.test`);
    const other = await signup(`credential-other-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(owner);
    const mixed = await SELF.fetch(`${ORIGIN}/me/agent-credentials`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: other },
      body: JSON.stringify({
        name: "No access",
        boardIds: [boardId, crypto.randomUUID()],
        scopes: ["boards:read"],
        currentPassword: PASSWORD,
      }),
    });
    expect(mixed.status).toBe(403);
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM agent_credentials WHERE name = 'No access'",
    ).first<{ count: number }>();
    expect(count?.count).toBe(0);
  });

  it("lists and revokes only the caller's own credentials", async () => {
    const a = await signup(`credential-a-${crypto.randomUUID()}@foxban.test`);
    const b = await signup(`credential-b-${crypto.randomUUID()}@foxban.test`);
    const issued = await issue(a, {
      name: "A's",
      boardIds: [await createBoard(a)],
      scopes: ["boards:read"],
      currentPassword: PASSWORD,
    });
    expect(issued.status).toBe(201);
    const { credential, token } = await issued.json<{ credential: { id: string }; token: string }>();

    const listed = await SELF.fetch(`${ORIGIN}/me/agent-credentials`, { headers: { cookie: b } });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ credentials: [], nextCursor: null });
    // B naming A's id answers like any revoke, and revokes nothing.
    expect(
      (
        await SELF.fetch(`${ORIGIN}/me/agent-credentials/${credential.id}`, {
          method: "DELETE",
          headers: { cookie: b },
        })
      ).status,
    ).toBe(204);
    expect(await activeCount(a)).toBe(1);
    expect((await callMcp(token)).status).not.toBe(401);
  });

  it("refuses a cross-origin browser write with the app-wide origin check", async () => {
    const cookie = await signup(`credential-origin-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const hostile = await issue(
      cookie,
      { name: "Hostile", boardIds: [boardId], scopes: ["boards:read"], currentPassword: PASSWORD },
      { origin: "https://evil.test" },
    );
    expect(hostile.status).toBe(403);
    // The app's own origin, and a non-browser caller that states none, are not refused.
    expect(
      (
        await issue(
          cookie,
          { name: "Own origin", boardIds: [boardId], scopes: ["boards:read"], currentPassword: PASSWORD },
          { origin: ORIGIN },
        )
      ).status,
    ).toBe(201);
    expect(await countNamed(cookie, "Hostile")).toBe(0);
  });

  it("needs the current password to issue, and stores nothing without it", async () => {
    const cookie = await signup(`credential-password-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const body = { name: "Unproven", boardIds: [boardId], scopes: ["boards:read"] };
    for (const attempt of [body, { ...body, currentPassword: "wrong horse battery" }]) {
      const refused = await issue(cookie, attempt);
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: "invalid credentials" });
    }
    // A board the user cannot open is not even looked at before the password is proved.
    expect((await issue(cookie, { ...body, boardIds: [crypto.randomUUID()] })).status).toBe(401);
    expect(await countNamed(cookie, "Unproven")).toBe(0);
  });

  it("issues for an account with no password only on this session's GitHub confirmation, and spends it on one credential", async () => {
    const cookie = await signup(`credential-no-password-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const { id } = await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>();
    await env.DB.prepare("UPDATE users SET password_hash = '*' WHERE id = ?").bind(id).run();
    const sessionHash = await sha256Hex(cookie.slice(cookie.indexOf("=") + 1));
    const confirmUntil = (until: number) =>
      env.DB.prepare("UPDATE sessions SET github_reauth_until = ? WHERE id = ?").bind(until, sessionHash).run();
    const body = { name: "GitHub only", boardIds: [boardId], scopes: ["boards:read"] };

    // The session alone mints nothing, and a board is not looked at before the proof.
    for (const attempt of [body, { ...body, boardIds: [crypto.randomUUID()] }]) {
      const refused = await issue(cookie, attempt);
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: "confirm with GitHub first", code: "GITHUB_REAUTH_REQUIRED" });
    }
    // A confirmation that ran out proves nothing either.
    await confirmUntil(Date.now() - 1);
    expect((await issue(cookie, body)).status).toBe(401);
    expect(await countNamed(cookie, "GitHub only")).toBe(0);

    // What the GitHub callback leaves issues one credential and is spent with it.
    await confirmUntil(Date.now() + 600_000);
    expect((await issue(cookie, body)).status).toBe(201);
    expect(
      await env.DB.prepare("SELECT github_reauth_until AS until FROM sessions WHERE id = ?").bind(sessionHash).first(),
    ).toEqual({ until: null });
    const again = await issue(cookie, body);
    expect(again.status).toBe(401);
    expect(await again.json()).toMatchObject({ code: "GITHUB_REAUTH_REQUIRED" });
    expect(await countNamed(cookie, "GitHub only")).toBe(1);
  });

  it("writes nothing for an account with no password when its GitHub confirmation is spent after the check", async () => {
    const cookie = await signup(`credential-no-password-race-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const { id } = await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>();
    await env.DB.prepare("UPDATE users SET password_hash = '*' WHERE id = ?").bind(id).run();
    const sessionHash = await sha256Hex(cookie.slice(cookie.indexOf("=") + 1));
    const confirm = () =>
      env.DB.prepare("UPDATE sessions SET github_reauth_until = ? WHERE id = ?")
        .bind(Date.now() + 600_000, sessionHash)
        .run();
    const body = { name: "Counted", boardIds: [boardId], scopes: ["boards:read"] };
    await confirm();
    const total = await queriesOf((worker) => worker.fetch("/me/agent-credentials", "POST", { cookie }, body));
    expect(await countNamed(cookie, "Counted")).toBe(1);

    // The insert is the last query: the confirmation is spent just before it, as a first password set from this session spends it.
    await confirm();
    const late = await workerWithPausedD1(async (n) => {
      if (n === total - 1)
        await env.DB.prepare("UPDATE sessions SET github_reauth_until = NULL WHERE id = ?").bind(sessionHash).run();
    }).fetch("/me/agent-credentials", "POST", { cookie }, { ...body, name: "Late" });
    expect(late.status).toBe(401);
    expect(await countNamed(cookie, "Late")).toBe(0);
  });

  it("revokes every credential of the account when the password changes", async () => {
    const cookie = await signup(`credential-rotate-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const first = await issueToken(cookie, boardId);
    const second = await issueToken(cookie, boardId);
    expect((await callMcp(first)).status).not.toBe(401);

    const changed = await SELF.fetch(`${ORIGIN}/auth/password`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ currentPassword: PASSWORD, newPassword: "new horse battery staple" }),
    });
    expect(changed.status).toBe(200);

    expect((await callMcp(first)).status).toBe(401);
    expect((await callMcp(second)).status).toBe(401);
    expect(await activeCount(cookie)).toBe(0);
    // The old password no longer issues one; the new one does.
    expect(
      (await issue(cookie, { name: "After", boardIds: [boardId], scopes: ["boards:read"], currentPassword: PASSWORD }))
        .status,
    ).toBe(401);
    expect(
      (
        await issue(cookie, {
          name: "After",
          boardIds: [boardId],
          scopes: ["boards:read"],
          currentPassword: "new horse battery staple",
        })
      ).status,
    ).toBe(201);
  });

  it("keeps the credentials when a password change is refused", async () => {
    const cookie = await signup(`credential-rotate-refused-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const token = await issueToken(cookie, boardId);
    const refused = await SELF.fetch(`${ORIGIN}/auth/password`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ currentPassword: "wrong horse battery", newPassword: "new horse battery staple" }),
    });
    expect(refused.status).toBe(401);
    expect((await callMcp(token)).status).not.toBe(401);
  });

  it("revokes every credential of the account when GitHub is disconnected", async () => {
    const cookie = await signup(`credential-disconnect-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const token = await issueToken(cookie, boardId);
    const { id } = await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>();
    await env.DB.prepare("UPDATE users SET github_login = 'octo', github_user_id = ? WHERE id = ?")
      .bind(Math.floor(Math.random() * 1e9), id)
      .run();

    const disconnected = await SELF.fetch(`${ORIGIN}/me`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ githubLogin: null }),
    });
    expect(disconnected.status).toBe(200);
    expect((await callMcp(token)).status).toBe(401);
    expect(await activeCount(cookie)).toBe(0);
  });

  it("writes nothing for a session deleted after requireAuth checked it", async () => {
    const cookie = await signup(`credential-session-gone-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const { id } = await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>();
    const body = { name: "Counted", boardIds: [boardId], scopes: ["boards:read"], currentPassword: PASSWORD };
    const total = await queriesOf((worker) => worker.fetch("/me/agent-credentials", "POST", { cookie }, body));
    // The insert is the last query: the session row goes just before it, as another session's password change deletes it.
    const sessionHash = await sha256Hex(cookie.slice(cookie.indexOf("=") + 1));
    const late = await workerWithPausedD1(async (n) => {
      if (n === total - 1) await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionHash).run();
    }).fetch("/me/agent-credentials", "POST", { cookie }, { ...body, name: "Late" });
    expect(late.status).toBe(401);
    expect(
      await env.DB.prepare("SELECT name FROM agent_credentials WHERE user_id = ? ORDER BY name").bind(id).all(),
    ).toMatchObject({ results: [{ name: "Counted" }] });
  });

  it("refuses a credential past the live cap with a 409, counting neither revoked nor expired ones", async () => {
    const cookie = await signup(`credential-cap-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const { id } = await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>();
    const now = Date.now();
    await seedCredentials(id, LIVE_CREDENTIAL_CAP - 1, { expiresAt: now + DAY });
    await seedCredentials(id, 5, { expiresAt: now + DAY, revokedAt: now - 1 });
    await seedCredentials(id, 5, { expiresAt: now - 1 });
    const body = { name: "Capped", boardIds: [boardId], scopes: ["boards:read"], currentPassword: PASSWORD };

    expect((await issue(cookie, body)).status).toBe(201);
    const refused = await issue(cookie, body);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "AGENT_CREDENTIAL_LIMIT" });
    expect(await countNamed(cookie, "Capped")).toBe(1);

    // Revoking one makes room for one.
    const live = await env.DB.prepare("SELECT id FROM agent_credentials WHERE user_id = ? AND name = 'Capped'")
      .bind(id)
      .first<{ id: string }>();
    expect(
      (await SELF.fetch(`${ORIGIN}/me/agent-credentials/${live!.id}`, { method: "DELETE", headers: { cookie } }))
        .status,
    ).toBe(204);
    expect((await issue(cookie, body)).status).toBe(201);
    expect((await issue(cookie, body)).status).toBe(409);
  });

  it("refuses a credential past the total cap with a 409, counting the ended ones still kept", async () => {
    const cookie = await signup(`credential-total-cap-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const { id } = await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>();
    const now = Date.now();
    await seedCredentials(id, TOTAL_CREDENTIAL_CAP - 2, { expiresAt: now + DAY, revokedAt: now - 1 });
    await seedCredentials(id, 1, { expiresAt: now - 1 });
    const body = { name: "Churned", boardIds: [boardId], scopes: ["boards:read"], currentPassword: PASSWORD };

    expect((await issue(cookie, body)).status).toBe(201);
    const refused = await issue(cookie, body);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "AGENT_CREDENTIAL_CHURN_LIMIT" });
    expect(await countNamed(cookie, "Churned")).toBe(1);
  });

  it("keeps a password-less account's GitHub confirmation when the cap refuses the credential", async () => {
    const cookie = await signup(`credential-cap-no-password-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const { id } = await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>();
    await env.DB.prepare("UPDATE users SET password_hash = '*' WHERE id = ?").bind(id).run();
    const sessionHash = await sha256Hex(cookie.slice(cookie.indexOf("=") + 1));
    const until = Date.now() + 600_000;
    await env.DB.prepare("UPDATE sessions SET github_reauth_until = ? WHERE id = ?").bind(until, sessionHash).run();
    await seedCredentials(id, LIVE_CREDENTIAL_CAP, { expiresAt: Date.now() + DAY });
    const body = { name: "Over", boardIds: [boardId], scopes: ["boards:read"] };
    const confirmation = () =>
      env.DB.prepare("SELECT github_reauth_until AS until FROM sessions WHERE id = ?").bind(sessionHash).first();

    expect((await issue(cookie, body)).status).toBe(409);
    expect(await confirmation()).toEqual({ until });
    await env.DB.prepare(
      "UPDATE agent_credentials SET revoked_at = ? WHERE id = (SELECT id FROM agent_credentials WHERE user_id = ? LIMIT 1)",
    )
      .bind(Date.now(), id)
      .run();
    expect((await issue(cookie, body)).status).toBe(201);
    expect(await confirmation()).toEqual({ until: null });
  });
});

describe("pruning ended agent credentials", () => {
  it("deletes credentials revoked or expired past the retention window, and MCP refuses a deleted one as it did the revoked one", async () => {
    const cookie = await signup(`credential-prune-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const { id } = await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>();
    const now = Date.now();
    // The only credential so far: revoked 31 days ago.
    const token = await issueToken(cookie, boardId);
    await env.DB.prepare("UPDATE agent_credentials SET created_at = ?1 - 1, revoked_at = ?1 WHERE user_id = ?2")
      .bind(now - 31 * DAY, id)
      .run();
    await seedCredentials(id, 1, { name: "live", expiresAt: now + DAY });
    await seedCredentials(id, 1, { name: "revoked-recently", expiresAt: now + DAY, revokedAt: now - DAY });
    await seedCredentials(id, 1, { name: "expired-recently", expiresAt: now - DAY });
    await seedCredentials(id, 1, { name: "expired-long-ago", expiresAt: now - 31 * DAY });
    expect((await callMcp(token)).status).toBe(401);

    await pruneAgentCredentials(env, now);
    const { results } = await env.DB.prepare("SELECT name FROM agent_credentials WHERE user_id = ? ORDER BY name")
      .bind(id)
      .all<{ name: string }>();
    expect(results.map((row) => row.name)).toEqual(["expired-recently", "live", "revoked-recently"]);
    expect((await callMcp(token)).status).toBe(401);
  });

  it("writes no row when revoking a credential already revoked, and keeps its first revocation time", async () => {
    const cookie = await signup(`credential-${crypto.randomUUID()}@foxban.test`);
    const boardId = await createBoard(cookie);
    const issue = await SELF.fetch(`${ORIGIN}/me/agent-credentials`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "Revoked twice",
        boardIds: [boardId],
        scopes: ["boards:read"],
        expiresInDays: 1,
        currentPassword: PASSWORD,
      }),
    });
    expect(issue.status).toBe(201);
    const { credential } = await issue.json<{ credential: { id: string } }>();
    const revoke = () =>
      SELF.fetch(`${ORIGIN}/me/agent-credentials/${credential.id}`, { method: "DELETE", headers: { cookie } });
    const revokedAt = async () =>
      (await env.DB.prepare("SELECT revoked_at AS at FROM agent_credentials WHERE id = ?")
        .bind(credential.id)
        .first<{ at: number | null }>())!.at;
    expect((await revoke()).status).toBe(204);
    const first = await revokedAt();
    expect(first).not.toBeNull();

    await env.DB.exec("CREATE TABLE IF NOT EXISTS test_credential_updates (n INTEGER)");
    await env.DB.exec(
      "CREATE TRIGGER test_count_credentials AFTER UPDATE ON agent_credentials BEGIN INSERT INTO test_credential_updates VALUES (1); END",
    );
    try {
      expect((await revoke()).status).toBe(204);
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM test_credential_updates").first<{ n: number }>()).toEqual({
        n: 0,
      });
    } finally {
      await env.DB.exec("DROP TRIGGER test_count_credentials");
      await env.DB.exec("DROP TABLE test_credential_updates");
    }
    expect(await revokedAt()).toBe(first);
  });

  it("finds them through the revoked_at and expires_at indexes, not by reading the whole table every minute", async () => {
    // The statements the prune runs, with their binds, so the plan asked for is the real one.
    const statements: Array<{ sql: string; binds: unknown[] }> = [];
    const recording = new Proxy(env.DB, {
      get(target, property) {
        if (property !== "prepare") {
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          const entry = { sql, binds: [] as unknown[] };
          statements.push(entry);
          return new Proxy(target.prepare(sql), {
            get(statement, key) {
              if (key === "bind") return (...values: unknown[]) => ((entry.binds = values), statement.bind(...values));
              const value = Reflect.get(statement, key);
              return typeof value === "function" ? value.bind(statement) : value;
            },
          });
        };
      },
    });
    await pruneAgentCredentials({ ...env, DB: recording } as typeof env);
    expect(statements).toHaveLength(1);
    const { sql, binds } = statements[0]!;
    const plan = (
      await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...binds)
        .all<{ detail: string }>()
    ).results
      .map((row) => row.detail)
      .join("\n");
    // Without the indexes the inner SELECT is `SCAN agent_credentials`.
    expect(plan, plan).not.toMatch(/\bSCAN agent_credentials\b/);
    expect(plan, plan).toContain("USING INDEX agent_credentials_revoked (revoked_at<?)");
    expect(plan, plan).toContain("USING INDEX agent_credentials_expires (expires_at<?)");
  });
});

const DAY = 24 * 60 * 60 * 1000;

/** Writes `count` credentials straight to D1 for `userId`, with made-up tokens. */
async function seedCredentials(
  userId: string,
  count: number,
  { name = "Seeded", expiresAt, revokedAt = null }: { name?: string; expiresAt: number; revokedAt?: number | null },
) {
  const createdAt = Math.min(expiresAt, revokedAt ?? expiresAt) - DAY;
  await env.DB.prepare(
    `INSERT INTO agent_credentials (id, user_id, name, token_hash, board_ids_json, scopes_json, created_at, expires_at, revoked_at)
     SELECT ?1 || value, ?2, ?3, ?1 || value, '["seeded"]', '["boards:read"]', ?4, ?5, ?6 FROM json_each(?7)`,
  )
    .bind(
      crypto.randomUUID(),
      userId,
      name,
      createdAt,
      expiresAt,
      revokedAt,
      JSON.stringify(Array.from({ length: count }, (_, i) => i)),
    )
    .run();
}

async function issue(cookie: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/me/agent-credentials`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, ...headers },
    body: JSON.stringify(body),
  });
}

async function issueToken(cookie: string, boardId: string): Promise<string> {
  const response = await issue(cookie, {
    name: "Rotating",
    boardIds: [boardId],
    scopes: ["boards:read"],
    currentPassword: PASSWORD,
  });
  expect(response.status).toBe(201);
  return (await response.json<{ token: string }>()).token;
}

function callMcp(token: string): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  });
}

async function countNamed(cookie: string, name: string): Promise<number> {
  const { id } = await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>();
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM agent_credentials WHERE user_id = ? AND name = ?")
    .bind(id, name)
    .first<{ count: number }>();
  return row?.count ?? -1;
}

async function activeCount(cookie: string): Promise<number> {
  const { id } = await (await SELF.fetch(`${ORIGIN}/me`, { headers: { cookie } })).json<{ id: string }>();
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM agent_credentials WHERE user_id = ? AND revoked_at IS NULL",
  )
    .bind(id)
    .first<{ count: number }>();
  return row?.count ?? -1;
}
