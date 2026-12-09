import { z } from "zod";
import { readBoundedBody } from "./bounded-body";
import { loadInstanceGitHubApp, type InstanceApp } from "./github-app";
import { GitHubApiError, createInstallationToken, getAppOwner } from "./github";
import { drainBackfill } from "./github-backfill";
import { handleBranchEvent } from "./github-branches";
import { handlePullRequestEvent } from "./github-development";
import {
  connectRepos,
  disconnectInstallation,
  disconnectRepos,
  enqueueBackfill,
  findConnectedRepo,
  refreshConnectedRepos,
  renameRepo,
} from "./github-repos";

/** Checks GitHub's `X-Hub-Signature-256` (`sha256=` + hex HMAC-SHA256 of the raw body); the compare is constant-time. */
async function verifySignature(secret: string, body: Uint8Array<ArrayBuffer>, header: string | null): Promise<boolean> {
  const hex = /^sha256=([0-9a-f]{64})$/.exec(header ?? "")?.[1];
  if (!hex) return false;
  const mac = Uint8Array.from(hex.match(/../g)!, (byte) => Number.parseInt(byte, 16));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, mac, body);
}

const RepoSchema = z
  .object({ id: z.number().int(), full_name: z.string().min(1), private: z.boolean().optional() })
  .transform((repo) => ({ id: repo.id, fullName: repo.full_name, private: repo.private === true }));

/** `installation` carries `repositories`; `installation_repositories` carries what was added and removed. */
const InstallationEventSchema = z.object({
  action: z.string(),
  installation: z.object({ id: z.number().int(), account: z.object({ login: z.string() }) }),
  repositories: z.array(RepoSchema).default([]),
  repositories_added: z.array(RepoSchema).default([]),
  repositories_removed: z.array(RepoSchema).default([]),
});

/**
 * Read before the signature is checked, so kept small. GitHub's own cap is 25 MB, and a push can pass 5 MB: that delivery gets
 * a 413 and is not redelivered, so the branch tip refreshes on the next event or the backfill.
 */
const BODY_LIMIT = 5 * 1024 * 1024;

type WebhookResult = "applied" | "ignored" | "accepted" | "dropped";
/** What a delivery did. `queued` when it queued backfill work: only then does the drain start right away. */
type Handled = { result: WebhookResult; queued?: boolean };
/**
 * The GitHub calls a delivery has made, handed to the drain it starts: the drain shares its invocation, so the free plan's
 * 50 outbound subrequests. A re-read (`refreshConnectedRepos`) is handed the calls made so far and pages through the repos
 * only while the 50 last; it counts as all of them (`spentByReRead`), since it also spends D1 queries the drain budgets
 * for, and the cron drains what it queued.
 */
type GitHubCalls = { made: number };
const spentByReRead = (calls: GitHubCalls) => void (calls.made = Number.POSITIVE_INFINITY);

/**
 * The App is public, so anyone can install it; only installations on the owner's
 * account count. A GitHub error here propagates: the delivery fails and the Admin page re-read heals it.
 */
async function ownsInstallation(env: Env, app: InstanceApp, account: string, calls: GitHubCalls): Promise<boolean> {
  calls.made += 1;
  const owner = await getAppOwner(env.GITHUB_API_BASE, app.appId, app.privateKey);
  return owner !== null && owner.login.toLowerCase() === account.toLowerCase();
}

/**
 * A "removed" can arrive after a later "added" for the same repo (deselected, then reselected): drop the repos only
 * when GitHub says the installation can no longer reach them. A scoped token is refused (404/422) if any one is gone,
 * so then a re-read decides which are still reachable, as the add path does (and the delivery fails if it cannot read GitHub). Only repos this
 * installation connected are checked, so a stranger's installation costs no GitHub call. GitHub does not redeliver a
 * failed delivery, so when the mint fails for another reason, or the re-read was partial (page cap) and so dropped
 * nothing, the removal is applied as delivered rather than lost. True when a re-read queued backfill work.
 */
async function applyRemoved(
  env: Env,
  app: InstanceApp,
  installationId: number,
  removedIds: number[],
  calls: GitHubCalls,
): Promise<boolean> {
  const { results } = await env.DB.prepare(
    "SELECT repo_id AS id FROM github_repos WHERE installation_id = ?1 AND repo_id IN (SELECT value FROM json_each(?2))",
  )
    .bind(installationId, JSON.stringify(removedIds))
    .all<{ id: number }>();
  const repoIds = results.map((row) => row.id);
  if (repoIds.length === 0) return false;
  try {
    calls.made += 1;
    await createInstallationToken(env.GITHUB_API_BASE, app.appId, app.privateKey, installationId, repoIds);
    return false;
  } catch (error) {
    const refused = error instanceof GitHubApiError && (error.status === 404 || error.status === 422);
    if (refused && repoIds.length > 1) {
      // The re-read drops the repos GitHub no longer lists and keeps the reachable ones; when it cannot read GitHub,
      // fail before dropping anything, so a repo reselected since is not left disconnected with no redelivery to heal it.
      const made = calls.made;
      spentByReRead(calls);
      const refresh = await refreshConnectedRepos(env, made);
      if (refresh === null) throw error;
      if (refresh.complete) return refresh.queued;
      await disconnectRepos(env, installationId, repoIds);
      return refresh.queued;
    }
    await disconnectRepos(env, installationId, repoIds);
    return false;
  }
}

async function handleInstallation(
  env: Env,
  app: InstanceApp,
  event: "installation" | "installation_repositories",
  payload: unknown,
  calls: GitHubCalls,
): Promise<Handled> {
  const { action, installation, repositories, repositories_added, repositories_removed } =
    InstallationEventSchema.parse(payload);
  // Only an owned installation was ever connected, so removing needs no ownership proof (and an uninstall no GitHub call).
  if (event === "installation" && action === "deleted") {
    await disconnectInstallation(env, installation.id);
    return { result: "applied" };
  }
  if (event === "installation" && action === "suspend") {
    // A late "suspend" (delivered after the "unsuspend") would disconnect a live installation: GitHub refuses a suspended
    // one's token (403), so a token that mints means the event is stale. A rate limit or outage fails the delivery instead.
    try {
      await createInstallationToken(env.GITHUB_API_BASE, app.appId, app.privateKey, installation.id);
      return { result: "ignored" };
    } catch (error) {
      if (!(
        error instanceof GitHubApiError &&
        (error.status === 404 || (error.status === 403 && !error.isRateLimited))
      ))
        throw error;
    }
    await disconnectInstallation(env, installation.id);
    return { result: "applied" };
  }
  const queuedByRemoval =
    repositories_removed.length > 0 &&
    (await applyRemoved(
      env,
      app,
      installation.id,
      repositories_removed.map((repo) => repo.id),
      calls,
    ));
  // Every other `installation` action (created, unsuspend, new_permissions_accepted) lists the repos it can reach.
  const added = event === "installation" ? repositories : repositories_added;
  if (added.length === 0) return { result: "applied", queued: queuedByRemoval };
  if (!(await ownsInstallation(env, app, installation.account.login, calls)))
    return { result: "ignored", queued: queuedByRemoval };
  // Deliveries can arrive late or out of order, so an add may be stale: an "added" for a repo removed since, or an old
  // `installation` "created" for an installation since deleted, which would move its repos back onto a dead installation.
  // Connect only repos this installation can still reach.
  try {
    calls.made += 1;
    await createInstallationToken(
      env.GITHUB_API_BASE,
      app.appId,
      app.privateKey,
      installation.id,
      added.map((repo) => repo.id),
    );
  } catch (error) {
    if (!(error instanceof GitHubApiError && (error.status === 404 || error.status === 422))) throw error;
    // A refresh that could not read GitHub would leave the still-reachable repos unconnected: fail so the delivery is retried or repaired.
    const made = calls.made;
    spentByReRead(calls);
    const refresh = await refreshConnectedRepos(env, made);
    if (refresh === null) throw error;
    return { result: "applied", queued: queuedByRemoval || refresh.queued };
  }
  await connectRepos(
    env,
    installation.id,
    added,
    added.map((repo) => repo.id),
  );
  return { result: "applied", queued: true };
}

/**
 * Branch, tag and pull request events name one repo; only a connected repo's are kept, and only when they come from the
 * installation that connected it: after a repo moves to another account, a stale row would otherwise put that account's
 * PR text on private cards (and branch events would mint for the old installation, read a 404 and drop the branch).
 * Pull request and branch events (push, create, delete) become development info on the boards that hold them.
 */
async function handleRepositoryEvent(
  env: Env,
  app: InstanceApp,
  event: string,
  payload: unknown,
): Promise<WebhookResult> {
  const { repository, installation } = z
    .object({
      // Any other shape (none is documented) is read as absent, so the name is taken as before.
      repository: z.object({
        id: z.number().int(),
        full_name: z.string().min(1),
        updated_at: z.string().optional().catch(undefined),
      }),
      installation: z.object({ id: z.number().int() }).optional(),
    })
    .parse(payload);
  const connected = await findConnectedRepo(env, { id: repository.id });
  if (!connected || connected.installationId !== installation?.id) return "dropped";
  await renameRepo(env, repository.id, repository.full_name, repository.updated_at);
  if (event === "pull_request") return (await handlePullRequestEvent(env, payload)) ? "applied" : "dropped";
  return (await handleBranchEvent(env, app, event, payload, connected.installationId)) ? "applied" : "dropped";
}

async function dispatch(
  env: Env,
  app: InstanceApp,
  event: string | null,
  payload: unknown,
  calls: GitHubCalls,
): Promise<Handled> {
  switch (event) {
    case "installation":
    case "installation_repositories":
      return handleInstallation(env, app, event, payload, calls);
    case "pull_request":
    case "push":
    case "create":
    case "delete":
      return { result: await handleRepositoryEvent(env, app, event, payload) };
    default:
      return { result: "ignored" };
  }
}

/**
 * GitHub does not retry a failed delivery, so when a repo event fails mid-way its card
 * would stay stale. Queue the repo for a backfill instead: the two-minute backfill cron re-reads it
 * (writes are idempotent). Only a connected repo is queued, and a failure here never
 * hides the original error.
 */
async function repairLater(env: Env, event: string | null, payload: unknown): Promise<void> {
  if (event !== "pull_request" && event !== "push" && event !== "create" && event !== "delete") return;
  const parsed = z
    .object({ repository: z.object({ id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }) })
    .safeParse(payload);
  if (!parsed.success) return;
  const repoId = parsed.data.repository.id;
  try {
    if (await findConnectedRepo(env, { id: repoId })) await enqueueBackfill(env, [repoId]);
  } catch (error) {
    console.warn("[github-webhook] could not queue a repair backfill:", error instanceof Error ? error.message : error);
  }
}

/**
 * The public webhook route (ADR 0018). Nothing is parsed until the signature
 * over the raw body matches the decrypted webhook secret; an event that needs
 * no action still answers 2xx, because GitHub does not retry failed deliveries.
 */
export async function handleGitHubWebhook(
  env: Env,
  request: Request,
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  const app = await loadInstanceGitHubApp(env);
  if (!app) return Response.json({ error: "no GitHub App" }, { status: 404 });
  const body = await readBoundedBody(request, BODY_LIMIT);
  if (body === null) return Response.json({ error: "payload too large" }, { status: 413 });
  if (!(await verifySignature(app.webhookSecret, body, request.headers.get("x-hub-signature-256")))) {
    return Response.json({ error: "bad signature" }, { status: 401 });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return Response.json({ error: "body is not JSON" }, { status: 400 });
  }
  const event = request.headers.get("x-github-event");
  try {
    // A branch event reads GitHub up to three times in a row, which can pass the 10 s GitHub waits. It then hangs up,
    // and the runtime would cancel the unfinished writes and the repair; both are inside the promise held open here,
    // so both still run. `repairLater` never throws, so the answer below is the same either way.
    const calls: GitHubCalls = { made: 0 };
    const work = (async () => {
      try {
        return await dispatch(env, app, event, payload, calls);
      } catch (error) {
        if (!(error instanceof z.ZodError)) await repairLater(env, event, payload);
        throw error;
      }
    })();
    ctx.waitUntil(
      work.then(
        () => undefined,
        () => undefined,
      ),
    );
    const { result, queued } = await work;
    // Connecting repos queued their backfill; it runs after the answer (GitHub allows 10 s), and the cron finishes what does not fit.
    // A delivery that queued nothing (a stranger's install, an uninstall, a removal) starts no drain: a run killed for CPU
    // time still spends one of a repo's attempts, and the two-minute cron drains whatever else waits.
    // The drain counts the calls this delivery made, so the two stay under the free plan's 50 outbound subrequests.
    if (queued) ctx.waitUntil(drainBackfill(env, undefined, undefined, calls.made));
    return Response.json({ result });
  } catch (error) {
    if (error instanceof z.ZodError) return Response.json({ error: "unexpected payload" }, { status: 400 });
    if (error instanceof GitHubApiError) return Response.json({ error: "could not reach GitHub" }, { status: 502 });
    throw error;
  }
}
