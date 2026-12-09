import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { loadInstanceGitHubApp } from "../src/github-app";
import { refreshConnectedRepos } from "../src/github-repos";
import { OWNER, adminSession, github, installApp, repo, request, useFakeGitHub } from "./github-test-kit";

/**
 * Deliveries signed with a regenerated webhook secret fail until the Admin pastes it here, and GitHub does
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
  request("PATCH", "/github-app", {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", cookie },
  });

const queued = async () =>
  (
    await env.DB.prepare("SELECT repo_id AS id FROM github_backfill_queue ORDER BY repo_id").all<{ id: number }>()
  ).results.map((row) => row.id);

describe("replacing the webhook secret", () => {
  it("queues every connected repo for backfill", async () => {
    expect((await patch(await adminSession(), { webhookSecret: "a freshly regenerated secret" })).status).toBe(200);
    expect(await queued()).toEqual([501, 502]);
  });

  // While the key was dead, the repairs its failures queued ran out of attempts and were dropped.
  it("queues them too when the private key is replaced", async () => {
    const pem = (await loadInstanceGitHubApp(env))!.privateKey;
    expect((await patch(await adminSession(), { privateKey: pem })).status).toBe(200);
    expect(await queued()).toEqual([501, 502]);
  });

  it("queues nothing when only the client secret changes", async () => {
    expect((await patch(await adminSession(), { clientSecret: "another client secret" })).status).toBe(200);
    expect(await queued()).toEqual([]);
  });
});

describe("re-reading the connected repos", () => {
  // Events of a reinstalled App were dropped until this re-read learned its new installation.
  it("queues the repos listed under another installation, not the ones already under it", async () => {
    await env.DB.exec("UPDATE github_repos SET installation_id = 8 WHERE repo_id = 502");
    github.installations = [{ id: 8, account: OWNER, repos: [repo(501, "Fork-Org/one"), repo(502, "Fork-Org/two")] }];
    expect(await refreshConnectedRepos(env)).not.toBeNull();
    expect(await queued()).toEqual([501]);
  });

  // The calls its caller (a webhook delivery) already made share the invocation's 50 outbound subrequests.
  it("makes no more GitHub calls than the caller has left, and then drops nothing", async () => {
    const many = Array.from({ length: 5000 }, (_, i) => repo(10_000 + i, `Fork-Org/repo-${i}`));
    github.installations = [{ id: 7, account: OWNER, repos: many }];
    github.calls = [];
    const refresh = await refreshConnectedRepos(env, 30);
    expect(refresh?.complete).toBe(false);
    expect(github.calls.length).toBe(20);
    const { results } = await env.DB.prepare(
      "SELECT repo_id AS id FROM github_repos WHERE repo_id IN (501, 502)",
    ).all();
    expect(results).toHaveLength(2);
  });

  it("asks GitHub nothing and returns null when fewer calls are left than it needs to decide anything", async () => {
    github.calls = [];
    expect(await refreshConnectedRepos(env, 48)).toBeNull();
    expect(await refreshConnectedRepos(env, Infinity)).toBeNull();
    expect(github.calls).toEqual([]);
    const { results } = await env.DB.prepare(
      "SELECT repo_id AS id FROM github_repos WHERE repo_id IN (501, 502)",
    ).all();
    expect(results).toHaveLength(2);
  });
});
