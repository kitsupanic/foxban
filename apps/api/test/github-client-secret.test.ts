import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchGitHubUser } from "../src/auth";
import { loadInstanceGitHubApp } from "../src/github-app";
import { ORIGIN, adminSession, installApp, request, useFakeGitHub } from "./github-test-kit";

/**
 * The App's client secret (what signing in and linking with GitHub exchange a code with) can be replaced after
 * it is regenerated on GitHub, like the webhook secret and private key; and a refused exchange says why in the log.
 */
useFakeGitHub();
beforeEach(installApp);

const patch = (cookie: string, body: unknown) =>
  request("PATCH", "/github-app", {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", cookie },
  });

const sealed = () =>
  env.DB.prepare(
    "SELECT webhook_secret_enc AS webhook, private_key_enc AS key, client_secret_enc AS client FROM github_app WHERE id = 1",
  ).first<{
    webhook: string;
    key: string;
    client: string;
  }>();

describe("replacing the GitHub App's client secret", () => {
  it("lets an Admin replace the client secret alone, sealing it again", async () => {
    const before = await sealed();
    // A paste with a stray space at either end saves the secret GitHub checks, as for the webhook secret.
    expect((await patch(await adminSession(), { clientSecret: " a regenerated client secret \n" })).status).toBe(200);

    expect((await loadInstanceGitHubApp(env))!.clientSecret).toBe("a regenerated client secret");
    const after = await sealed();
    expect(after!.client).not.toBe(before!.client);
    expect(after!.webhook).toBe(before!.webhook);
    expect(after!.key).toBe(before!.key);
  });
});

describe("a refused code exchange", () => {
  it("logs GitHub's error code, never the secret or the code", async () => {
    const realFetch = globalThis.fetch;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // GitHub answers a stale client secret with 200 and an error field.
    globalThis.fetch = (async () =>
      Response.json({
        error: "incorrect_client_credentials",
        error_description: "The client_id and/or client_secret passed are incorrect.",
      })) as typeof fetch;
    let logged: string;
    try {
      expect(
        await fetchGitHubUser(
          env,
          { clientId: "Iv1.fake", clientSecret: "stale-secret-value" },
          "one-time-code",
          `${ORIGIN}/auth/github/login/callback`,
        ),
      ).toBeNull();
      logged = warn.mock.calls.map((call) => call.join(" ")).join("\n");
    } finally {
      globalThis.fetch = realFetch;
      warn.mockRestore();
    }
    expect(logged).toContain("incorrect_client_credentials");
    expect(logged).not.toContain("stale-secret-value");
    expect(logged).not.toContain("one-time-code");
  });
});
