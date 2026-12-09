import {
  createInstallationToken,
  getAppOwner,
  getOwnerInstallation,
  getRepository,
  listAppInstallations,
  listInstallationRepositories,
} from "./github";
import { loadInstanceGitHubApp } from "./github-app";

/**
 * The instance's connected repos (ADR 0018): repos the instance GitHub App is
 * installed on. D1 holds only which repos these are, never any card data.
 * Arrays go in as one JSON parameter and are unpacked with `json_each`, because
 * D1 caps bound parameters per statement at 100 and an install can hold hundreds.
 */
export type ConnectedRepo = { id: number; fullName: string; private: boolean };
/** A repo as GitHub listed it just now: `updatedAt` is its `updated_at`, when the source carried one. */
type ListedRepo = ConnectedRepo & { updatedAt?: string };

export async function listConnectedRepos(env: Env): Promise<ConnectedRepo[]> {
  const { results } = await env.DB.prepare(
    "SELECT repo_id AS id, full_name AS fullName, is_private AS private FROM github_repos ORDER BY full_name COLLATE NOCASE",
  ).all<{ id: number; fullName: string; private: number }>();
  return results.map((repo) => ({ ...repo, private: repo.private === 1 }));
}

/** A connected repo with the installation that reads it: `by` is its id or its `owner/name` (any letter case). */
export function findConnectedRepo(env: Env, by: { id: number } | { fullName: string }) {
  return env.DB.prepare(
    `SELECT repo_id AS id, full_name AS fullName, installation_id AS installationId FROM github_repos
      WHERE ${"id" in by ? "repo_id = ?" : "full_name = ? COLLATE NOCASE"}`,
  )
    .bind("id" in by ? by.id : by.fullName)
    .first<{ id: number; fullName: string; installationId: number }>();
}

/**
 * Keeps a connected repo's stored name current: a rename sends no installation event, only a name on its next webhook.
 * `updatedAt` is the payload's `repository.updated_at`, which a rename moves forward: a late or redelivered event older
 * than the stored name leaves it alone. Without one, the name is taken as before.
 */
export async function renameRepo(env: Env, repoId: number, fullName: string, updatedAt?: string): Promise<void> {
  if (updatedAt === undefined) {
    await env.DB.prepare("UPDATE github_repos SET full_name = ?2 WHERE repo_id = ?1 AND full_name <> ?2")
      .bind(repoId, fullName)
      .run();
    return;
  }
  // ISO 8601 UTC strings in GitHub's one format compare in time order.
  await env.DB.prepare(
    `UPDATE github_repos SET full_name = ?2, name_at = ?3
      WHERE repo_id = ?1 AND (name_at IS NULL OR name_at <= ?3) AND (full_name <> ?2 OR name_at IS NOT ?3)`,
  )
    .bind(repoId, fullName, updatedAt)
    .run();
}

/**
 * A connected repo as GitHub names it now, read by id: a token scoped to this repo still reads any public
 * repo, so a stale `storedName` (renamed, and a public repo took the name) would reach another repo. A changed name is saved.
 */
export async function readLiveRepo(env: Env, token: string, id: number, storedName: string) {
  const live = await getRepository(env.GITHUB_API_BASE, token, id);
  if (live.fullName !== storedName) await renameRepo(env, id, live.fullName, live.updatedAt);
  return live;
}

/** Drops every repo of an installation (it was uninstalled or suspended). */
export async function disconnectInstallation(env: Env, installationId: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM github_backfill_queue WHERE repo_id IN (SELECT repo_id FROM github_repos WHERE installation_id = ?)",
    ).bind(installationId),
    env.DB.prepare("DELETE FROM github_repos WHERE installation_id = ?").bind(installationId),
  ]);
}

/** Drops the named repos, but only ones this installation connected. */
export async function disconnectRepos(env: Env, installationId: number, repoIds: number[]): Promise<void> {
  if (repoIds.length === 0) return;
  const ids = JSON.stringify(repoIds);
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM github_backfill_queue WHERE repo_id IN (SELECT repo_id FROM github_repos WHERE installation_id = ?1 AND repo_id IN (SELECT value FROM json_each(?2)))",
    ).bind(installationId, ids),
    env.DB.prepare(
      "DELETE FROM github_repos WHERE installation_id = ?1 AND repo_id IN (SELECT value FROM json_each(?2))",
    ).bind(installationId, ids),
  ]);
}

/**
 * Adds the repos, or refreshes the ones already connected (a repo can move between installations), and queues the
 * `queue` ones for backfill in the same batch: saved apart, a failed enqueue left a connected repo that nothing backfills.
 */
export async function connectRepos(
  env: Env,
  installationId: number,
  repos: ListedRepo[],
  queue: number[] = [],
): Promise<void> {
  if (repos.length === 0) return;
  const connect = env.DB.prepare(
    // `WHERE true` keeps SQLite from reading ON CONFLICT as part of the SELECT's join.
    // The name is read fresh here, so it is stored with that read's `updated_at`. Without one, an unchanged name keeps its
    // stored date (else a late event from before a rename could restore the old name), and a changed one gets NULL.
    `INSERT INTO github_repos (repo_id, installation_id, full_name, is_private, connected_at, name_at)
     SELECT json_extract(value, '$.id'), ?1, json_extract(value, '$.fullName'), json_extract(value, '$.private'), ?2, json_extract(value, '$.updatedAt')
     FROM json_each(?3) WHERE true
     ON CONFLICT(repo_id) DO UPDATE SET installation_id = excluded.installation_id, full_name = excluded.full_name, is_private = excluded.is_private, connected_at = excluded.connected_at,
       name_at = CASE WHEN excluded.name_at IS NULL AND github_repos.full_name = excluded.full_name THEN github_repos.name_at ELSE excluded.name_at END`,
  ).bind(installationId, Date.now(), JSON.stringify(repos));
  await env.DB.batch(queue.length > 0 ? [connect, enqueueStatement(env, queue)] : [connect]);
}

/**
 * Queues repos for backfill (ADR 0018): the backfill drain loads their existing PRs and
 * branches onto cards. A repo already queued keeps its place and its hold-off; disconnecting a repo drops its row, so a reconnect starts over. Lives here,
 * next to `connectRepos`, which queues the repos it connects in the same batch.
 * Every call moves `requested_at` forward (strictly, even within one millisecond), so a run that was already going
 * when this was asked does not delete the row when it finishes (github-backfill.ts `finish`): the repo runs again. It also clears a saved resume point, so the repo is read from the start.
 */
export async function enqueueBackfill(env: Env, repoIds: number[]): Promise<void> {
  if (repoIds.length > 0) await enqueueStatement(env, repoIds).run();
}
const enqueueStatement = (env: Env, repoIds: number[]) =>
  env.DB.prepare(
    `INSERT INTO github_backfill_queue (repo_id, queued_at, run_after, requested_at) SELECT value, ?1, 0, ?1 FROM json_each(?2) WHERE true
     ON CONFLICT(repo_id) DO UPDATE SET requested_at = max(?1, requested_at + 1), cursor = NULL`,
  ).bind(Date.now(), JSON.stringify(repoIds));

/** The free plan's outbound subrequests per invocation; every GitHub call is one. */
const GITHUB_SUBREQUESTS = 50;

/**
 * Re-reads the connected repos from GitHub and makes the table match: what GitHub
 * lists is added, what it no longer lists is dropped. This heals missed webhooks,
 * since GitHub does not retry them, so a repo that is new here (or reinstalled) is queued for backfill
 * as its missed `installation` event would have done (the two-minute backfill cron drains it).
 * Only the App owner's active installation counts, and it is asked for directly: the list of every installation is
 * capped, and a public App can pass the cap. That list only names the others as `ignoredAccounts`, so the Admin page
 * can say why their repos are missing; a cut-short list leaves some unnamed but never stops the drop below.
 * Returns null (changing nothing) when GitHub cannot be asked, so a caller shows the last known list.
 * A repo list GitHub paged past our cap is partial: what it shows is still connected, but nothing is dropped,
 * and `complete` is false so a caller relying on the drop knows it did not happen. `queued` says whether any repo was
 * queued for backfill, so a webhook knows to start the drain.
 * Only rows connected before the re-read started are dropped, so a repo a webhook adds meanwhile survives.
 * The free plan allows 50 outbound subrequests per invocation and past them `fetch` throws, so the re-read never makes more
 * GitHub calls than are left after `callsBefore` (the ones its caller already made): the repo list stops early and counts as
 * partial, as one past the page cap does, so a big installation still connects what it saw instead of failing every time.
 * With fewer calls left than the owner, owner-installation and token lookups need, it asks GitHub nothing and returns null.
 */
export async function refreshConnectedRepos(
  env: Env,
  callsBefore = 0,
): Promise<{
  owner: string;
  ownerIsOrganization: boolean;
  ignoredAccounts: string[];
  complete: boolean;
  queued: boolean;
} | null> {
  // connectRepos stamps every write, so a row stamped at or after this was written during the re-read.
  const startedAt = Date.now();
  const calls = { made: callsBefore };
  const left = () => GITHUB_SUBREQUESTS - calls.made;
  // The app owner, the owner's installation and its token: without room for all three, nothing can be decided.
  if (!(left() >= 3)) return null;
  try {
    const app = await loadInstanceGitHubApp(env);
    if (!app) return null;
    calls.made += 1;
    const appOwner = await getAppOwner(env.GITHUB_API_BASE, app.appId, app.privateKey);
    // Without a known owner, an empty answer would wrongly drop everything.
    if (!appOwner) return null;
    const owner = appOwner.login;
    calls.made += 1;
    const ownerInstallation = await getOwnerInstallation(env.GITHUB_API_BASE, app.appId, app.privateKey, appOwner);
    // Not installed, or suspended: the owner has no repos, so every connected one is dropped.
    const installations = ownerInstallation && !ownerInstallation.suspended ? [ownerInstallation] : [];
    // Only names the strangers for the Admin page, so a failure here must not abort the re-read (a failed removal delivery is never redelivered).
    // It leaves room for the token and at least one repo page, which decide what is connected and dropped.
    const listed = await listAppInstallations(env.GITHUB_API_BASE, app.appId, app.privateKey, left() - 2, calls).catch(
      () => ({ installations: [] }),
    );
    const ignoredAccounts = listed.installations
      .filter((installation) => !installation.suspended && installation.account.toLowerCase() !== owner.toLowerCase())
      .map((installation) => installation.account);
    let truncated = false;
    let queued = false;
    // A repo stored under another installation was reinstalled: events since then were dropped, so it is read again too.
    const { results: stored } = await env.DB.prepare(
      "SELECT repo_id AS id, installation_id AS installationId FROM github_repos",
    ).all<{ id: number; installationId: number }>();
    const installationOf = new Map(stored.map((repo) => [repo.id, repo.installationId]));
    const kept: number[] = [];
    for (const { id } of installations) {
      calls.made += 1;
      const token = await createInstallationToken(env.GITHUB_API_BASE, app.appId, app.privateKey, id);
      const { repos, truncated: reposTruncated } = await listInstallationRepositories(
        env.GITHUB_API_BASE,
        token,
        left(),
        calls,
      );
      truncated ||= reposTruncated;
      // shortcut: a "removed" webhook landing between the list above and this upsert is undone (a removal leaves no row to
      // compare against); the window is one GitHub list call and the next re-read drops the repo. Keep a removal tombstone if that ever bites.
      const queue = repos.filter((repo) => installationOf.get(repo.id) !== id).map((repo) => repo.id);
      await connectRepos(env, id, repos, queue);
      queued ||= queue.length > 0;
      kept.push(...repos.map((repo) => repo.id));
    }
    if (truncated) {
      console.warn(
        "[github-repos] GitHub listed more repos than the page cap or call budget reads; connected repos not seen were kept",
      );
    } else {
      await env.DB.batch([
        env.DB.prepare(
          "DELETE FROM github_repos WHERE repo_id NOT IN (SELECT value FROM json_each(?1)) AND connected_at < ?2",
        ).bind(JSON.stringify(kept), startedAt),
        // The queue follows the repos: a repo kept above (listed, or added meanwhile) keeps its queued backfill.
        env.DB.prepare("DELETE FROM github_backfill_queue WHERE repo_id NOT IN (SELECT repo_id FROM github_repos)"),
      ]);
    }
    return { owner, ownerIsOrganization: appOwner.isOrganization, ignoredAccounts, complete: !truncated, queued };
  } catch (error) {
    console.warn("[github-repos] re-read failed:", error instanceof Error ? error.message : error);
    return null;
  }
}
