import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * Audit 26: a signup with an invite for a listed admin address that already has an account claims and inserts
 * nothing. Audit 32: it is refused as any taken address is, 409 with a spendable invite and 403 with a bad one.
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
  it("answers as a taken address does and changes no user or invite", async () => {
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

    // Audit 32: a spendable invite answers as any taken address does (409), a bad one as a bad invite does (403).
    for (const [invite, status, body] of [
      [token, 409, { error: "email already registered" }],
      ["not-an-invite", 403, { error: "a valid invite is required to sign up" }],
    ] as const) {
      const refused = await signup({ email, invite });
      expect(refused.status).toBe(status);
      expect(await refused.json()).toEqual(body);
    }
    expect(await state()).toEqual(before);
  });
});
