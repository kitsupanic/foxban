import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { TRANSFER_TERMINAL_CODE } from "@foxban/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { ACCESS_CHANGE_ABORT, runAccessChange } from "../src/access-changes";
import { sha256Hex, type SessionUser } from "../src/auth";
import type { PreparedCardTransferBundle } from "../src/board-do";
import { run, type DestinationParticipant, type Reply, type SourceParticipant } from "../src/card-transfer";
import { firstWorkspaceId } from "./first-workspace";
import { ORIGIN, PASSWORD } from "./http-kit";

/**
 * An admin invite accepted by a plain member is refused even when the route's settled
 * check is skipped, a destination deleted mid-transfer is a terminal 410, and an attachment download honours
 * only If-None-Match.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const request = (path: string, method: string, body?: unknown, cookie?: string, headers: Record<string, string> = {}) =>
  SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body:
      body === undefined
        ? undefined
        : typeof body === "string" || body instanceof Uint8Array
          ? body
          : JSON.stringify(body),
  });

async function signup(email: string, invite?: string): Promise<{ cookie: string; user: SessionUser }> {
  const response = await request("/auth/signup", "POST", {
    email,
    name: email.split("@")[0],
    password: PASSWORD,
    ...(invite ? { invite } : {}),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  const user = await env.DB.prepare(
    `SELECT id,email,name,github_login AS githubLogin,avatar_version AS avatarVersion,timezone FROM users WHERE email=?`,
  )
    .bind(email)
    .first<SessionUser>();
  return { cookie, user: user! };
}

describe("an admin invite accepted by a plain member", () => {
  it("is refused at commit when the route's settled-member check did not catch it", async () => {
    const admin = await signup(`a15-admin-${crypto.randomUUID()}@foxban.test`);
    const accountInvite = (await (await request("/invites", "POST", {}, admin.cookie)).json<{ token: string }>()).token;
    const member = await signup(`a15-member-${crypto.randomUUID()}@example.test`, accountInvite);
    const workspace = (
      await (await request("/workspaces", "POST", { name: "Race" }, admin.cookie)).json<{ workspace: { id: string } }>()
    ).workspace.id;
    const invite = async (role: string) =>
      await (
        await request(`/workspaces/${workspace}/invites`, "POST", { role }, admin.cookie)
      ).json<{ invite: { id: string }; token: string }>();
    const joined = await request(
      `/workspaces/${workspace}/invites/accept`,
      "POST",
      { token: (await invite("member")).token, operationId: crypto.randomUUID() },
      member.cookie,
    );
    expect(joined.status).toBe(200);

    // The route's settled check reads false while any other change holds the workspace; the change it then
    // runs is what this drives directly, as the route would once the other change let go.
    const adminInvite = await invite("admin");
    const operationId = crypto.randomUUID();
    const result = await runAccessChange(env, member.user, {
      operationId,
      kind: "workspace-invite-accept",
      payload: {
        workspaceId: workspace,
        inviteId: adminInvite.invite.id,
        inviteHash: await sha256Hex(adminInvite.token),
      },
      workspaceIds: [workspace],
      inheritWorkspaceBoards: true,
    });
    expect(result).toMatchObject({
      state: "completed",
      outcome: "aborted",
      result: ACCESS_CHANGE_ABORT.memberNotPromoted,
    });
    const role = await env.DB.prepare("SELECT role FROM workspace_members WHERE workspace_id=? AND user_id=?")
      .bind(workspace, member.user.id)
      .first<{ role: string }>();
    expect(role?.role).toBe("member");

    // The route replays that attempt as the same 409 its settled check answers.
    const replayed = await request(
      `/workspaces/${workspace}/invites/accept`,
      "POST",
      { token: adminInvite.token, operationId },
      member.cookie,
    );
    expect(replayed.status).toBe(409);
    expect(await replayed.json()).toMatchObject({
      error: expect.stringContaining("Ask an admin to make you an admin"),
    });
  });
});

describe("a transfer whose destination board is deleted mid-transfer", () => {
  const ids = { transferId: "t1", sourceBoardId: "src", cardId: "c1", destinationBoardId: "dst" };
  const receipt = { transferId: "t1", sourceBoardId: "src", cardId: "c1", taskNumber: 7 };
  const r = (status: number, body: object = {}): Reply<any> => ({ status, body });
  const participants = (stage: Reply<any>, imported: Reply<any>) => {
    const bundle = {
      card: { description: "", assigneeId: null },
      comments: [],
      attachments: [{ id: "a1", contentType: "image/png", size: 1, objectKey: "src/a1" }],
    } as unknown as PreparedCardTransferBundle;
    const source: SourceParticipant = {
      prepare: async () => r(200, { bundle }),
      finalize: async () => r(200),
      release: async () => r(200),
      development: async () => ({ pullRequests: [], branches: [] }),
    };
    const destination: DestinationParticipant = {
      development: async () => ({ pullRequests: [], branches: [] }),
      writePullRequest: async () => true,
      writeBranch: async () => true,
      columnIds: async () => ["col"],
      checkBounds: async () => r(204),
      receipt: async () => r(404),
      abort: async () => r(200, { aborted: true, receipt: { ...receipt, taskNumber: -1 } }),
      stageAttachment: async () => stage,
      copyAttachment: async () => true,
      import: async () => imported,
    };
    return { source, destination };
  };
  const gone = { kind: "refused", status: 410, error: "destination board was deleted", code: TRANSFER_TERMINAL_CODE };

  it("answers a terminal 410 from import, not a 500", async () => {
    const { source, destination } = participants(r(200), r(410));
    expect(await run(ids, source, destination, "col", new Set())).toEqual(gone);
  });

  it("answers a terminal 410 from staging an attachment, not a 500", async () => {
    const { source, destination } = participants(r(410), r(200, { receipt }));
    expect(await run(ids, source, destination, "col", new Set())).toEqual(gone);
  });
});

describe("attachment download preconditions", () => {
  it("serves the body when If-Match fails, and 304 only on an If-None-Match match", async () => {
    const owner = await signup(`a15-download-${crypto.randomUUID()}@foxban.test`);
    const key = `D${crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
    const board = await request(
      "/boards",
      "POST",
      { name: "Download", key, workspaceId: await firstWorkspaceId(owner.cookie) },
      owner.cookie,
    );
    expect(board.status).toBe(200);
    const boardId = (await board.json<{ id: string }>()).id;
    const uploaded = await request(`/boards/${boardId}/attachments`, "POST", Uint8Array.of(1, 2, 3), owner.cookie, {
      "content-type": "text/plain",
    });
    expect(uploaded.status).toBe(201);
    const { id } = await uploaded.json<{ id: string }>();
    const path = `/boards/${boardId}/attachments/${id}`;

    const served = await request(path, "GET", undefined, owner.cookie);
    expect(served.status).toBe(200);
    const etag = served.headers.get("etag")!;
    await served.arrayBuffer();

    const mismatched = await request(path, "GET", undefined, owner.cookie, {
      "if-match": '"not-the-etag"',
      "if-unmodified-since": new Date(0).toUTCString(),
    });
    expect(mismatched.status).toBe(200);
    expect(new Uint8Array(await mismatched.arrayBuffer())).toEqual(Uint8Array.of(1, 2, 3));

    const revalidated = await request(path, "GET", undefined, owner.cookie, { "if-none-match": etag });
    expect([revalidated.status, await revalidated.text()]).toEqual([304, ""]);
  });
});
