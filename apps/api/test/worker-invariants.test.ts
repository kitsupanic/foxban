import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { recoverAccessChanges } from "../src/access-changes";
import { hashPassword, verifyPassword } from "../src/auth";
import { cutDevelopmentText } from "../src/github-development";
import worker from "../src/index";
import { pausedD1 } from "./paused-d1";
import { PASSWORD, post, request } from "./http-kit";

/**
 * One access-change recovery pass stays under the free plan's 50 D1 queries and leaves
 * the operations it did not reach first in line; a create repeated after a lost response answers with what the first
 * made; the stored password format is pinned; every configured cron has a handler; GitHub text is cut on a character;
 * a display name of only invisible characters is refused.
 */

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

/** A signup on `@foxban.test` is listed as an admin (admin-signups.ts), so it needs no invite. */
async function signup(name = "Tester"): Promise<{ cookie: string; id: string }> {
  const response = await post("/auth/signup", {
    email: `case42-${crypto.randomUUID()}@foxban.test`,
    name,
    password: PASSWORD,
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  const { id } = await (await request("/me", "GET", undefined, cookie)).json<{ id: string }>();
  return { cookie, id };
}

async function createWorkspace(cookie: string, name = `W ${crypto.randomUUID().slice(0, 8)}`): Promise<string> {
  const response = await post("/workspaces", { name }, cookie);
  expect(response.status).toBe(201);
  return (await response.json<{ workspace: { id: string } }>()).workspace.id;
}

const boardKey = () => `A${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;

async function createBoard(cookie: string, workspaceId: string): Promise<{ id: string }> {
  const response = await post("/boards", { name: "Recovery", key: boardKey(), workspaceId }, cookie);
  expect(response.status).toBe(200);
  return response.json<{ id: string }>();
}

type Scheduled = { waitUntil: Array<Promise<unknown>>; settle: () => Promise<void> };

/** Calls the Worker's `scheduled` for `cron` with a context that keeps what it schedules, and a way to let all of it finish. */
function runScheduled(cron: string, runEnv: typeof env = env): Scheduled {
  const waitUntil: Array<Promise<unknown>> = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => void waitUntil.push(promise),
    passThroughOnException() {},
    props: {},
  };
  worker.scheduled!(
    { cron, scheduledTime: Date.now(), noRetry() {} } as ScheduledController,
    runEnv,
    ctx as unknown as ExecutionContext,
  );
  return {
    waitUntil,
    // Scheduled work may schedule more (the session sweep's revocation), so this waits until nothing new appears.
    settle: async () => {
      for (let settled = 0; settled < waitUntil.length;) {
        const batch = waitUntil.slice(settled);
        settled = waitUntil.length;
        await Promise.allSettled(batch);
      }
    },
  };
}

const operationOf = (id: string) =>
  env.DB.prepare("SELECT phase,notified,updated_at AS updatedAt FROM access_change_operations WHERE id=?")
    .bind(id)
    .first<{ phase: string; notified: number; updatedAt: number }>();

describe("access-change recovery", () => {
  it(
    "drives at most two operations a pass, inside the minute invocation's 50 D1 queries, and leaves the rest first in line",
    { timeout: 60_000 },
    async () => {
      const admin = await signup();
      const member = await signup();
      const workspaceId = await createWorkspace(admin.cookie);
      // Five reservations a crash left behind (a board-member add each, on its own board), oldest first. Each is driven all
      // the way: prepare, commit, release, completion, and a notification with a recipient, so the visibility read runs.
      const base = Date.now() - 60_000;
      const operations: string[] = [];
      for (let index = 0; index < 5; index++) {
        const board = await createBoard(admin.cookie, workspaceId);
        const id = crypto.randomUUID();
        operations.push(id);
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO access_change_operations(id,actor_id,kind,payload_json,payload_hash,phase,notify_user_ids_json,notified,created_at,updated_at)
           VALUES(?,?,'board-member-add',?,'hash','preparing',?,0,?,?)`,
          ).bind(
            id,
            admin.id,
            JSON.stringify({ boardId: board.id, userId: member.id }),
            JSON.stringify([{ id: admin.id, workspaces: [], boards: [board.id] }]),
            base + index,
            base + index,
          ),
          env.DB.prepare(
            `INSERT INTO access_change_boards(operation_id,board_id,expected_version,next_version,prepared,released) VALUES(?,?,0,1,0,0)`,
          ).bind(id, board.id),
          env.DB.prepare("UPDATE boards SET pending_access_operation_id=? WHERE id=?").bind(id, board.id),
        ]);
      }
      // An expired session, so the same invocation's sweep deletes it and reads the user's boards to close its sockets.
      await env.DB.prepare("INSERT INTO sessions(id,user_id,expires_at) VALUES(?,?,?)")
        .bind(crypto.randomUUID(), member.id, Date.now() - 1)
        .run();

      const counted = pausedD1(async () => {});
      await runScheduled("* * * * *", { ...env, DB: counted.db }).settle();
      // Two full drives (14 queries each) plus the select, the prunes, the sweep and its reads, and the credential prune.
      expect(counted.queries()).toBeGreaterThanOrEqual(2 * 14);
      expect(counted.queries()).toBeLessThanOrEqual(50);
      expect(await operationOf(operations[0]!)).toMatchObject({ phase: "completed", notified: 1 });
      expect(await operationOf(operations[1]!)).toMatchObject({ phase: "completed", notified: 1 });
      // Not read, so not sent to the back: still where they were, oldest first.
      for (const [index, id] of operations.slice(2).entries()) {
        expect(await operationOf(id)).toEqual({ phase: "preparing", notified: 0, updatedAt: base + 2 + index });
      }

      await recoverAccessChanges(env);
      expect(await operationOf(operations[2]!)).toMatchObject({ phase: "completed", notified: 1 });
      expect(await operationOf(operations[3]!)).toMatchObject({ phase: "completed", notified: 1 });
      expect(await operationOf(operations[4]!)).toEqual({ phase: "preparing", notified: 0, updatedAt: base + 4 });

      await recoverAccessChanges(env);
      expect(await operationOf(operations[4]!)).toMatchObject({ phase: "completed", notified: 1 });
    },
  );
});

describe("a create repeated after a lost response", () => {
  it("answers a workspace the caller just made with that name, and makes a new one otherwise", async () => {
    const admin = await signup();
    const name = `Retry ${crypto.randomUUID().slice(0, 8)}`;
    const first = await post("/workspaces", { name }, admin.cookie);
    expect(first.status).toBe(201);
    const made = await first.json<{ workspace: { id: string } }>();
    const again = await post("/workspaces", { name }, admin.cookie);
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(made);
    const owned = () =>
      env.DB.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE owner_id=? AND name=?")
        .bind(admin.id, name)
        .first<{ n: number }>();
    expect(await owned()).toEqual({ n: 1 });

    // Another name is another workspace.
    const other = await createWorkspace(admin.cookie, `${name} 2`);
    expect(other).not.toBe(made.workspace.id);

    // One made over two minutes ago is not a retry.
    await env.DB.prepare("UPDATE workspaces SET created_at=created_at-180000 WHERE id=?").bind(made.workspace.id).run();
    const later = await createWorkspace(admin.cookie, name);
    expect(later).not.toBe(made.workspace.id);

    // Nor is one the caller no longer administers.
    const peer = await signup();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO workspace_members(workspace_id,user_id,role,created_at,updated_at) VALUES(?,?,'admin',0,0)",
      ).bind(later, peer.id),
      env.DB.prepare("UPDATE workspace_members SET role='member' WHERE workspace_id=? AND user_id=?").bind(
        later,
        admin.id,
      ),
    ]);
    expect(await createWorkspace(admin.cookie, name)).not.toBe(later);
    expect(await owned()).toEqual({ n: 3 });
  });

  it("answers a board the caller just made with that key, name and workspace from its row, and 409 otherwise", async () => {
    const admin = await signup();
    const workspaceId = await createWorkspace(admin.cookie);
    const key = boardKey();
    const body = { name: "Retried board", key, workspaceId, color: "rose", accessMode: "restricted" };
    const first = await post("/boards", body, admin.cookie);
    expect(first.status).toBe(200);
    const made = await first.json<{ id: string }>();
    // Built from the row: a retry that somehow asks for another colour or mode still gets what was made.
    const again = await post("/boards", { ...body, color: "amber", accessMode: "workspace" }, admin.cookie);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(made);
    expect(made).toMatchObject({ key, color: "rose", accessMode: "restricted", accessVersion: 0, workspaceId });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM boards WHERE board_key=?").bind(key).first()).toEqual({
      n: 1,
    });

    // Another name with that key is a real collision.
    expect((await post("/boards", { ...body, name: "Something else" }, admin.cookie)).status).toBe(409);
    // So is another account's board with that key, in its own workspace or in this one.
    const stranger = await signup();
    expect(
      (await post("/boards", { ...body, workspaceId: await createWorkspace(stranger.cookie) }, stranger.cookie)).status,
    ).toBe(409);
    await env.DB.prepare(
      "INSERT INTO workspace_members(workspace_id,user_id,role,created_at,updated_at) VALUES(?,?,'member',0,0)",
    )
      .bind(workspaceId, stranger.id)
      .run();
    expect((await post("/boards", body, stranger.cookie)).status).toBe(409);
    // And the caller's own board once two minutes have passed.
    await env.DB.prepare("UPDATE boards SET created_at=created_at-180000 WHERE id=?").bind(made.id).run();
    const late = await post("/boards", body, admin.cookie);
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: "board key already exists" });
  });
});

describe("stored password hashes", () => {
  it("writes PBKDF2 with 100,000 rounds", async () => {
    const stored = await hashPassword(PASSWORD);
    expect(stored).toMatch(/^pbkdf2:100000:[A-Za-z0-9+/]+=*:[A-Za-z0-9+/]+=*$/);
    expect(await verifyPassword(PASSWORD, stored)).toBe(true);
  });

  it("verifies with the rounds a hash was stored with, not the current count", async () => {
    // PBKDF2-SHA256 of "correct horse battery", salt "foxban-audit-42!", 1,000 rounds, computed outside the Worker.
    const salt = "Zm94YmFuLWF1ZGl0LTQyIQ==";
    const hash = "SJ1rXRfaxuOcUQpTQYFQnzvEVnOzrPbOk/RqXEilpY4=";
    expect(await verifyPassword(PASSWORD, `pbkdf2:1000:${salt}:${hash}`)).toBe(true);
    expect(await verifyPassword("correct horse battery!", `pbkdf2:1000:${salt}:${hash}`)).toBe(false);
    expect(await verifyPassword(PASSWORD, `pbkdf2:100000:${salt}:${hash}`)).toBe(false);
  });
});

describe("the cron dispatcher", () => {
  it(
    "schedules work for every cron wrangler.jsonc configures, and logs one it does not know",
    { timeout: 60_000 },
    async () => {
      expect(env.TEST_CRONS.length).toBeGreaterThan(0);
      for (const cron of env.TEST_CRONS) {
        const run = runScheduled(cron);
        expect(run.waitUntil.length, cron).toBeGreaterThan(0);
        await run.settle();
      }
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const run = runScheduled("5 4 * * *");
        expect(run.waitUntil).toEqual([]);
        expect(error).toHaveBeenCalledWith(expect.stringContaining('"5 4 * * *"'));
      } finally {
        error.mockRestore();
      }
    },
  );
});

describe("GitHub text cut to its limit", () => {
  it("drops the half of an emoji the cut would leave", () => {
    const short = "a".repeat(299);
    expect(cutDevelopmentText(`${short}😀 more`)).toBe(short);
    expect(cutDevelopmentText(`${"a".repeat(298)}😀 more`)).toBe(`${"a".repeat(298)}😀`);
    expect(cutDevelopmentText("Fix 😀")).toBe("Fix 😀");
    expect(cutDevelopmentText("a".repeat(400))).toBe("a".repeat(300));
  });
});

describe("display names", () => {
  const invisible = ["​", "⁠‍", "\u3164", "\u2800"];
  const visible = ["Ada", "علی‌رضا", "👩‍💻 Dev"];

  it("refuses a name of only invisible characters at signup and on the profile", async () => {
    const { cookie } = await signup();
    for (const name of invisible) {
      const signed = await post("/auth/signup", {
        email: `case42-${crypto.randomUUID()}@foxban.test`,
        name,
        password: PASSWORD,
      });
      expect(signed.status, JSON.stringify(name)).toBe(400);
      expect((await request("/me", "PATCH", { name }, cookie)).status, JSON.stringify(name)).toBe(400);
    }
  });

  it("keeps a joiner inside a visible name as it was sent", async () => {
    for (const name of visible) {
      const response = await post("/auth/signup", {
        email: `case42-${crypto.randomUUID()}@foxban.test`,
        name,
        password: PASSWORD,
      });
      expect(response.status, name).toBe(200);
      const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
      expect((await (await request("/me", "GET", undefined, cookie)).json<{ name: string }>()).name).toBe(name);
      expect((await request("/me", "PATCH", { name: `${name} 2` }, cookie)).status, name).toBe(200);
      expect((await (await request("/me", "GET", undefined, cookie)).json<{ name: string }>()).name).toBe(`${name} 2`);
    }
  });
});
