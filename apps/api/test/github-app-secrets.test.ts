import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { loadInstanceGitHubApp } from "../src/github-app";
import { adminSession, installApp, request, useFakeGitHub } from "./github-test-kit";

/**
 * Audit 13: deliveries signed with a regenerated webhook secret fail until the Admin pastes it here, and GitHub does
 * not retry them, so saving a new secret queues every connected repo for a backfill that reads back what they carried.
 */
useFakeGitHub();
beforeEach(async () => {
  await installApp();
  await env.DB.exec("DELETE FROM github_backfill_queue");
  await env.DB.prepare(
    "INSERT INTO github_repos (repo_id, installation_id, full_name, connected_at) VALUES (501, 7, 'Fork-Org/one', 0), (502, 7, 'Fork-Org/two', 0)",
  ).run();
});

const patch = (cookie: string, body: unknown) =>
  request("PATCH", "/github-app", { body: JSON.stringify(body), headers: { "content-type": "application/json", cookie } });

const queued = async () =>
  (await env.DB.prepare("SELECT repo_id AS id FROM github_backfill_queue ORDER BY repo_id").all<{ id: number }>()).results.map((row) => row.id);

describe("replacing the webhook secret", () => {
  it("queues every connected repo for backfill", async () => {
    expect((await patch(await adminSession(), { webhookSecret: "a freshly regenerated secret" })).status).toBe(200);
    expect(await queued()).toEqual([501, 502]);
  });

  it("queues nothing when only the private key changes", async () => {
    const pem = (await loadInstanceGitHubApp(env))!.privateKey;
    expect((await patch(await adminSession(), { privateKey: pem })).status).toBe(200);
    expect(await queued()).toEqual([]);
  });
});
