import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { loadInstanceGitHubApp } from "../src/github-app";
import {
  ORIGIN,
  PASSWORD,
  WEBHOOK_SECRET,
  adminSession,
  deliver,
  github,
  installApp,
  request,
  useFakeGitHub,
} from "./github-test-kit";

/**
 * The App's webhook secret and private key can be replaced after they are regenerated on GitHub,
 * without deleting and recreating the App. Only an Admin may, and a new key must be one GitHub accepts.
 */
useFakeGitHub();
beforeEach(installApp);

const NEW_SECRET = "a freshly regenerated secret";

const patch = (cookie: string, body: unknown) =>
  request("PATCH", "/github-app", {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", cookie },
  });

let counter = 0;
/** A regular user, signed up through an Admin's invite. */
async function userSession(admin: string): Promise<string> {
  const invite = await SELF.fetch(`${ORIGIN}/invites`, { method: "POST", headers: { cookie: admin } });
  const { token } = await invite.json<{ token: string }>();
  const response = await SELF.fetch(`${ORIGIN}/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: `rotate-user-${++counter}@user.test`,
      name: "User",
      password: PASSWORD,
      invite: token,
    }),
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")!.split(";")[0]!;
}

/** A well-formed RSA key GitHub does not know. */
async function strangerPem(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))
    .match(/.{1,64}/g)!
    .join("\n")}\n-----END PRIVATE KEY-----\n`;
}

const sealed = () =>
  env.DB.prepare("SELECT webhook_secret_enc AS secret, private_key_enc AS key FROM github_app WHERE id = 1").first<{
    secret: string;
    key: string;
  }>();

describe("replacing the GitHub App's secrets", () => {
  it("lets an Admin replace the webhook secret, after which only the new one verifies deliveries", async () => {
    const admin = await adminSession();
    const before = await sealed();
    // A paste with a stray space at either end saves the secret GitHub signs with, not one that fails every delivery.
    expect((await patch(admin, { webhookSecret: ` ${NEW_SECRET} \n` })).status).toBe(200);

    expect((await sealed())!.key).toBe(before!.key);
    expect((await loadInstanceGitHubApp(env))!.webhookSecret).toBe(NEW_SECRET);
    expect((await deliver("ping", { zen: "Keep it logically awesome." }, WEBHOOK_SECRET)).status).toBe(401);
    expect((await deliver("ping", { zen: "Keep it logically awesome." }, NEW_SECRET)).status).toBe(200);
  });

  it("checks a new private key with GitHub, then seals it again", async () => {
    const admin = await adminSession();
    const before = await sealed();
    const pem = (await loadInstanceGitHubApp(env))!.privateKey;
    github.calls = [];
    expect((await patch(admin, { privateKey: pem })).status).toBe(200);
    expect(github.calls).toContain("GET /app");
    const after = await sealed();
    // A fresh IV each time, so the same key seals differently; the secret is untouched.
    expect(after!.key).not.toBe(before!.key);
    expect(after!.secret).toBe(before!.secret);
    expect((await loadInstanceGitHubApp(env))!.privateKey).toBe(pem.trim());
  });

  it("refuses a key GitHub does not accept, and text that is not a key, keeping the old one", async () => {
    const admin = await adminSession();
    const before = await sealed();
    expect((await patch(admin, { privateKey: await strangerPem() })).status).toBe(400);
    expect((await patch(admin, { privateKey: "not a key" })).status).toBe(400);
    expect((await patch(admin, {})).status).toBe(400);
    // A refused key keeps the secret in the same request from being saved too.
    expect((await patch(admin, { webhookSecret: NEW_SECRET, privateKey: await strangerPem() })).status).toBe(400);
    expect(await sealed()).toEqual(before);
  });

  it("saves nothing when GitHub cannot be asked about the key", async () => {
    const admin = await adminSession();
    const before = await sealed();
    github.owner = null; // the fake answers GET /app with a 503
    expect((await patch(admin, { privateKey: (await loadInstanceGitHubApp(env))!.privateKey })).status).toBe(502);
    expect(await sealed()).toEqual(before);
  });

  it("is refused for regular users and signed-out visitors", async () => {
    const admin = await adminSession();
    const before = await sealed();
    expect((await patch(await userSession(admin), { webhookSecret: NEW_SECRET })).status).toBe(403);
    expect(
      (
        await request("PATCH", "/github-app", {
          body: JSON.stringify({ webhookSecret: NEW_SECRET }),
          headers: { "content-type": "application/json" },
        })
      ).status,
    ).toBe(401);
    expect(await sealed()).toEqual(before);
  });

  it("answers 404 when the instance has no App", async () => {
    const admin = await adminSession();
    await env.DB.exec("DELETE FROM github_app");
    expect((await patch(admin, { webhookSecret: NEW_SECRET })).status).toBe(404);
  });
});
