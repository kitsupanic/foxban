import { SELF, applyD1Migrations, createExecutionContext, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import worker from "../src/index";
import { ORIGIN, PASSWORD } from "./http-kit";

/**
 * Revoking a workspace invite while a scope is held changes no row. If the scope is released before the
 * follow-up reads, the answer must not claim the link is revoked while it still works.
 */

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const request = (path: string, method: string, cookie: string, body?: unknown) =>
  SELF.fetch(ORIGIN + path, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function setup() {
  const email = `case31-admin-${crypto.randomUUID()}@foxban.test`;
  const signup = await SELF.fetch(`${ORIGIN}/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, name: "Tester", password: PASSWORD }),
  });
  expect(signup.status).toBe(200);
  const admin = signup.headers.get("set-cookie")!.split(";")[0]!;
  const workspace = (
    await (await request("/workspaces", "POST", admin, { name: "Case31" })).json<{ workspace: { id: string } }>()
  ).workspace.id;
  const issued = await request(`/workspaces/${workspace}/invites`, "POST", admin, { role: "member" });
  expect(issued.status).toBe(201);
  const invite = (await issued.json<{ invite: { id: string } }>()).invite.id;
  return { admin, workspace, invite };
}

const revokedAt = async (invite: string) =>
  (
    await env.DB.prepare("SELECT revoked_at AS revokedAt FROM workspace_invites WHERE id=?")
      .bind(invite)
      .first<{ revokedAt: number | null }>()
  )?.revokedAt;

describe("revoking a workspace invite while a scope is held", () => {
  it("answers a conflict, not ok, when the scope is released after the update changed nothing", async () => {
    const { admin, workspace, invite } = await setup();
    await env.DB.prepare("INSERT INTO access_change_scopes(workspace_id,operation_id) VALUES(?,?)")
      .bind(workspace, "case31-held")
      .run();
    // The held scope makes the guarded update change no row; the scope is released right after, so the follow-up
    // scope check finds none.
    const releasing = new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare") {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.startsWith("UPDATE workspace_invites SET revoked_at")) return statement;
            return {
              bind: (...values: unknown[]) => {
                const bound = statement.bind(...values);
                return {
                  run: async () => {
                    const result = await bound.run();
                    await target
                      .prepare("DELETE FROM access_change_scopes WHERE operation_id=?")
                      .bind("case31-held")
                      .run();
                    return result;
                  },
                };
              },
            };
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const response = await worker.fetch!(
      new Request(`${ORIGIN}/workspaces/${workspace}/invites/${invite}`, {
        method: "DELETE",
        headers: { cookie: admin },
      }) as never,
      { ...env, DB: releasing } as unknown as typeof env,
      createExecutionContext(),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "access_change_conflict" });
    expect(await revokedAt(invite)).toBeNull();
    // The retry the client makes then revokes it for real.
    expect((await request(`/workspaces/${workspace}/invites/${invite}`, "DELETE", admin)).status).toBe(200);
    expect(await revokedAt(invite)).not.toBeNull();
  });

  it("answers ok for an already revoked invite and not found for an unknown one", async () => {
    const { admin, workspace, invite } = await setup();
    expect((await request(`/workspaces/${workspace}/invites/${invite}`, "DELETE", admin)).status).toBe(200);
    expect((await request(`/workspaces/${workspace}/invites/${invite}`, "DELETE", admin)).status).toBe(200);
    expect((await request(`/workspaces/${workspace}/invites/${crypto.randomUUID()}`, "DELETE", admin)).status).toBe(
      404,
    );
  });
});
