import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * Audit 26: a signup with an invite for a listed admin address that already has an account is refused like a bad
 * invite and costs the same invite batch, which claims and inserts nothing.
 */
const ORIGIN = "https://foxban.test";
const PASSWORD = "correct horse battery";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const signup = (body: Record<string, unknown>) =>
  SELF.fetch(`${ORIGIN}/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.226" },
    body: JSON.stringify({ name: "Audit", password: PASSWORD, ...body }),
  });

describe("signing up a taken admin address with an invite", () => {
  it("answers invite-required and changes no user or invite", async () => {
    const email = `audit26-admin-${crypto.randomUUID()}@foxban.test`;
    const first = await signup({ email });
    expect(first.status).toBe(200);
    const cookie = first.headers.get("set-cookie")!.split(";")[0]!;
    const { token } = await (await SELF.fetch(`${ORIGIN}/invites`, { method: "POST", headers: { cookie } })).json<{ token: string }>();
    const state = async () => ({
      users: (await env.DB.prepare("SELECT id, password_hash AS hash FROM users ORDER BY id").all()).results,
      invites: (await env.DB.prepare("SELECT token_hash, used_by, used_at FROM invites ORDER BY token_hash").all()).results,
    });
    const before = await state();

    for (const invite of [token, "not-an-invite"]) {
      const refused = await signup({ email, invite });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: "a valid invite is required to sign up" });
    }
    expect(await state()).toEqual(before);
  });
});
