import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import {
  CREATED_BOARD_CAP,
  LIVE_WORKSPACE_INVITE_CAP,
  OWNED_WORKSPACE_CAP,
  TOTAL_WORKSPACE_INVITE_CAP,
} from "../src/workspaces";
import { firstWorkspaceId } from "./first-workspace";
import { request, signup } from "./http-kit";

/**
 * Per-user totals on what an account can create: the shared `create:` rate limit counts
 * per Cloudflare location, so without these one account scripting creates could fill D1 and spend
 * the Free plan's daily writes. Rows up to the cap are seeded straight into D1.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const DAY = 86_400_000;
const userIdOf = async (cookie: string) =>
  (await (await request("/me", "GET", undefined, cookie)).json<{ id: string }>()).id;
const boardKey = () => `C${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;

describe("workspaces one account owns", () => {
  it("are capped, the first workspace included, and deleting one frees room", async () => {
    const cookie = await signup(`caps-workspaces-${crypto.randomUUID()}@foxban.test`);
    const userId = await userIdOf(cookie);
    const now = Date.now();
    // The first workspace is one; seed up to one short of the cap.
    await env.DB.batch(
      Array.from({ length: OWNED_WORKSPACE_CAP - 2 }, (_, i) =>
        env.DB.prepare(
          "INSERT INTO workspaces(id,name,owner_id,default_board_access,created_at,updated_at) VALUES(?,?,?,'workspace',?,?)",
        ).bind(crypto.randomUUID(), `Seeded ${i}`, userId, now, now),
      ),
    );

    const last = await request("/workspaces", "POST", { name: "Last" }, cookie);
    expect(last.status).toBe(201);
    const refused = await request("/workspaces", "POST", { name: "One too many" }, cookie);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      code: "workspace_limit",
      error: `You can own at most ${OWNED_WORKSPACE_CAP} workspaces. Delete one you no longer need first.`,
    });
    expect(
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE owner_id=?")
          .bind(userId)
          .first<{ n: number }>()
      )?.n,
    ).toBe(OWNED_WORKSPACE_CAP);

    const { workspace } = await last.json<{ workspace: { id: string } }>();
    expect((await request(`/workspaces/${workspace.id}`, "DELETE", undefined, cookie)).status).toBe(200);
    expect((await request("/workspaces", "POST", { name: "Room again" }, cookie)).status).toBe(201);
  });
});

describe("boards one account creates", () => {
  it("are capped across every workspace, and a refusal writes nothing", async () => {
    const cookie = await signup(`caps-boards-${crypto.randomUUID()}@foxban.test`);
    const userId = await userIdOf(cookie);
    const workspaceId = await firstWorkspaceId(cookie);
    const now = Date.now();
    await env.DB.batch(
      Array.from({ length: CREATED_BOARD_CAP - 1 }, (_, i) =>
        env.DB.prepare(
          "INSERT INTO boards(id,name,board_key,owner_id,workspace_id,access_mode,created_at) VALUES(?,?,?,?,?,'restricted',?)",
        ).bind(crypto.randomUUID(), `Seeded ${i}`, boardKey(), userId, workspaceId, now),
      ),
    );

    const lastBody = { name: "Last", key: boardKey(), workspaceId };
    const last = await request("/boards", "POST", lastBody, cookie);
    expect(last.status).toBe(200);
    // A retry after a lost response, now at the cap, still gets the board its first try made.
    const retried = await request("/boards", "POST", lastBody, cookie);
    expect(retried.status).toBe(200);
    expect((await retried.json<{ id: string }>()).id).toBe((await last.json<{ id: string }>()).id);
    const other = (
      await (await request("/workspaces", "POST", { name: "Elsewhere" }, cookie)).json<{ workspace: { id: string } }>()
    ).workspace;
    const refused = await request(
      "/boards",
      "POST",
      { name: "One too many", key: boardKey(), workspaceId: other.id },
      cookie,
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      code: "board_limit",
      error: `You can create at most ${CREATED_BOARD_CAP} boards. Delete one you no longer need first.`,
    });
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM boards WHERE owner_id=?").bind(userId).first<{ n: number }>())
        ?.n,
    ).toBe(CREATED_BOARD_CAP);
  });
});

describe("invite links of one workspace", () => {
  const seedInvites = (workspaceId: string, by: string, count: number, revokedAt: number | null) => {
    const now = Date.now();
    return env.DB.batch(
      Array.from({ length: count }, () =>
        env.DB.prepare(
          "INSERT INTO workspace_invites(id,workspace_id,role,token_hash,invited_by,created_at,expires_at,revoked_at) VALUES(?,?,'member',?,?,?,?,?)",
        ).bind(crypto.randomUUID(), workspaceId, crypto.randomUUID(), by, now, now + DAY, revokedAt),
      ),
    );
  };
  const newWorkspace = async (name: string) => {
    const cookie = await signup(`caps-invites-${crypto.randomUUID()}@foxban.test`);
    const workspace = (
      await (await request("/workspaces", "POST", { name }, cookie)).json<{ workspace: { id: string } }>()
    ).workspace;
    return { cookie, userId: await userIdOf(cookie), workspaceId: workspace.id };
  };

  it("are capped while live, and revoking one frees room", async () => {
    const { cookie, userId, workspaceId } = await newWorkspace("Live invites");
    await seedInvites(workspaceId, userId, LIVE_WORKSPACE_INVITE_CAP - 1, null);

    const last = await request(`/workspaces/${workspaceId}/invites`, "POST", { role: "member" }, cookie);
    expect(last.status).toBe(201);
    const refused = await request(`/workspaces/${workspaceId}/invites`, "POST", { role: "member" }, cookie);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      code: "workspace_invite_limit",
      error: `A workspace can have at most ${LIVE_WORKSPACE_INVITE_CAP} open invite links. Revoke one first.`,
    });

    const { invite } = await last.json<{ invite: { id: string } }>();
    expect((await request(`/workspaces/${workspaceId}/invites/${invite.id}`, "DELETE", undefined, cookie)).status).toBe(
      200,
    );
    expect((await request(`/workspaces/${workspaceId}/invites`, "POST", { role: "member" }, cookie)).status).toBe(201);
  });

  it("are capped in total, ended ones not yet pruned included, so creating and revoking in a loop cannot grow the table", async () => {
    const { cookie, userId, workspaceId } = await newWorkspace("Invite churn");
    await seedInvites(workspaceId, userId, TOTAL_WORKSPACE_INVITE_CAP - 1, Date.now());

    expect((await request(`/workspaces/${workspaceId}/invites`, "POST", { role: "member" }, cookie)).status).toBe(201);
    const refused = await request(`/workspaces/${workspaceId}/invites`, "POST", { role: "member" }, cookie);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      code: "workspace_invite_churn_limit",
      error: "Too many invite links were created for this workspace recently. Try again later.",
    });
    expect(
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM workspace_invites WHERE workspace_id=?")
          .bind(workspaceId)
          .first<{ n: number }>()
      )?.n,
    ).toBe(TOTAL_WORKSPACE_INVITE_CAP);
  });
});
