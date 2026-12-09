import { z } from "zod";
import {
  GitHubApiError,
  createInstallationToken,
  getBranchHead,
  listBranchNamesPage,
  listPullRequestsPage,
} from "./github";
import { loadInstanceGitHubApp } from "./github-app";
import { branchNameFits, writeBranch } from "./github-branches";
import { handlePullRequestEvent, keyedBoards, namedBoards } from "./github-development";
import { findConnectedRepo, readLiveRepo } from "./github-repos";
import { extractTaskKeys } from "./task-keys";

/**
 * Backfill on connect (ADR 0018): when repos are connected, their existing open PRs,
 * all their branches and the PRs closed in the last 30 days are loaded onto cards,
 * through the same matcher and board writes as webhooks, so running it again changes
 * nothing.
 *
 * How it runs. The repo is the unit of work and a row in `github_backfill_queue` is the
 * work: the webhook that connects repos enqueues them (`enqueueBackfill`, in github-repos.ts)
 * and drains the queue in `ctx.waitUntil` (never inside the 10 s GitHub allows the delivery),
 * and the two-minute backfill cron drains whatever is left, including repos the Admin page's re-read
 * enqueued after a missed webhook. A drain claims one due repo at a time with
 * a lease (`run_after`), and stops claiming when it has used up its wall-clock,
 * subrequest, GitHub-call or parsed-bytes budget (time, GitHub calls and bytes are also checked before each list page and branch read, saving where the repo stopped, so the next drain resumes it), so one Worker invocation stays far under the 1000-subrequest limit
 * however many repos wait. A GitHub rate limit holds every queued repo of the same installation, and stops the drain, until
 * `Retry-After` has passed; any other failure, and a repo too big for one drain's subrequests,
 * retries with growing delay and then gives up. Re-running a repo after a partial run is safe because every write is idempotent.
 */
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Branch names are tiny, so they page at 100. A page of 100 PRs can pass the 2 MiB response cap (measured 2.28 MB), so PRs page at 30. */
const PER_PAGE = 100;
const PR_PER_PAGE = 30;
const LEASE_MS = 2 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;
/** A drain stops claiming repos, and a repo's run pauses before its next list page, after this long (waitUntil work is cut off around 30 s). */
const TIME_BUDGET_MS = 20_000;
/** ...or after this many subrequests (GitHub calls, D1 queries, board writes), counted roughly; the limit is 1000. */
const OPS_BUDGET = 300;
/**
 * No single repo may spend more than this (the real limit is 1000). A repo that would cross it stops and is held with the
 * same growing delay as any failure, so the rest of the queue gets its turns; the claim counted an attempt, so one that never fits is dropped after MAX_ATTEMPTS.
 */
export const OPS_CEILING = 900;
/** Worst case for one PR: a board call for each of the up to 20 boards its keys name (the run reads the boards and routes once, up front). */
const MAX_PR_COST = 20;
/** Hard caps per repo run (pages per list, and keyed PRs loaded), so one repo's worst case stays inside the budget's headroom. shortcut: past these the oldest items are skipped; raise the caps (the cursor already spreads a run across drains) if real repos hit them. */
const MAX_PAGES = 10;
/** About 1000 PRs per list, at 30 per page. */
const MAX_PR_PAGES = 34;
const MAX_KEYED = 100;
/**
 * A drain stops before its next GitHub call once it has made this many: the free plan allows 50 outbound subrequests per
 * invocation (D1 and board calls are not outbound), and past them `fetch` throws, so without this cap a repo with many keyed branches would fail at the same point every run.
 */
const GITHUB_CALLS = 40;

/**
 * A drain stops before its next list page once it has parsed this much GitHub JSON: on the free plan's 10 ms CPU limit
 * a repo with ~150 PRs (~3.5 MB) killed every run. The page is the unit, so a run always reads at least one, however big,
 * and a resumed one no more than one before it checks again (see backfillPullRequests).
 */
const BYTE_BUDGET = 1024 * 1024;

/**
 * A drain's running subrequest count and its ceiling, and the GitHub JSON it has parsed and its cap
 * (parameters of `drainBackfill` so a test can make them small), its GitHub calls (for GITHUB_CALLS), and when the drain started (for TIME_BUDGET_MS).
 */
type Budget = { ops: number; ceiling: number; bytes: number; byteCap: number; github: number; started: number };
/** Thrown inside a repo's run when its next step could cross the ceiling. */
class BudgetSpent extends Error {}
/**
 * Where a repo's run resumes: the list and the page to read next (stored in `github_backfill_queue.cursor` as `open:3`),
 * and in the branch phase the last branch read (`branches:1:FOX-1-login`; branches are read in name order). On a PR list,
 * `after` is OVERLAP_READ (`open:3:overlap-read`) when the page before it was already re-read (see backfillPullRequests).
 */
type Cursor = { list: "open" | "closed" | "branches"; page: number; after?: string };
const OVERLAP_READ = "overlap-read";
/**
 * Thrown before a list page or branch read once the drain's parsed bytes or GitHub calls reached their cap or its time is up: the run saves `cursor`
 * and the next drain resumes there. A run's first new page (its resume page, unless it re-read the page before it first)
 * and its first branch read are never checked, so every drain moves on (a resume page only for the drain's first repo: see backfillPullRequests).
 */
class DrainSpent extends Error {
  constructor(readonly cursor: Cursor) {
    super("drain budget spent");
  }
}
function checkDrain(budget: Budget, cursor: Cursor): void {
  if (budget.bytes >= budget.byteCap || budget.github >= GITHUB_CALLS || Date.now() - budget.started > TIME_BUDGET_MS)
    throw new DrainSpent(cursor);
}
function parseCursor(stored: string | null): Cursor | null {
  const match = /^(open|closed|branches):([1-9]\d{0,3})(?::(.+))?$/s.exec(stored ?? "");
  return match ? { list: match[1] as Cursor["list"], page: Number(match[2]), after: match[3] } : null;
}

/** The free plan's per-invocation subrequest cap: `fetch` throws a plain Error once it is hit. Same meaning as `BudgetSpent`. */
function isSubrequestCap(error: unknown): boolean {
  return error instanceof Error && !(error instanceof GitHubApiError) && /too many subrequests/i.test(error.message);
}
function reserve(budget: Budget, worst: number): void {
  if (budget.ops + worst > budget.ceiling) throw new BudgetSpent();
}

/** `requestedAt` is the row's `requested_at` as the claim read it: an enqueue after the claim moves it (see `finish`). */
type Claimed =
  | {
      repoId: number;
      attempts: number;
      requestedAt: number;
      cursor: Cursor | null;
      fullName: string;
      installationId: number;
    }
  | "gone"
  | null;

/**
 * Takes the oldest due repo and leases it. The claim itself counts as an attempt (`attempts` is the new count).
 * A run that is killed (time limit, hung fetch) never reaches `afterFailure`, so the claim is also where a repo
 * gives up: a due row that already used `MAX_ATTEMPTS` claims is dropped, never claimed again. (A row whose lease
 * is still running is not due, so its last attempt is not cut short.) "gone" means it was disconnected since it was queued (and is dropped). */
async function claim(env: Env, now: number): Promise<Claimed> {
  const spent = await env.DB.prepare(
    "DELETE FROM github_backfill_queue WHERE run_after <= ?1 AND attempts >= ?2 RETURNING repo_id AS repoId",
  )
    .bind(now, MAX_ATTEMPTS)
    .all<{ repoId: number }>();
  for (const { repoId } of spent.results)
    console.warn(`[github-backfill] repo ${repoId} dropped after ${MAX_ATTEMPTS} attempts`);
  const row = await env.DB.prepare(
    `UPDATE github_backfill_queue SET run_after = ?2, attempts = attempts + 1
      WHERE repo_id = (SELECT repo_id FROM github_backfill_queue WHERE run_after <= ?1 ORDER BY queued_at, repo_id LIMIT 1)
      RETURNING repo_id AS repoId, attempts, requested_at AS requestedAt, cursor`,
  )
    .bind(now, now + LEASE_MS)
    .first<{ repoId: number; attempts: number; requestedAt: number; cursor: string | null }>();
  if (!row) return null;
  const repo = await findConnectedRepo(env, { id: row.repoId });
  if (!repo) {
    await finish(env, row.repoId, row.requestedAt);
    return "gone";
  }
  return { ...row, cursor: parseCursor(row.cursor), fullName: repo.fullName, installationId: repo.installationId };
}

/**
 * Ends the claimed run: deletes the row, unless the repo was queued again after the claim (a webhook's `repairLater`
 * while this run was reading, say), so this run may have read GitHub before what that request is about. Then the row
 * is due again as fresh work (no attempts, at the back of the queue), so the next claim that reaches it redoes the repo.
 */
const finish = (env: Env, repoId: number, requestedAt: number) =>
  env.DB.batch([
    env.DB.prepare("DELETE FROM github_backfill_queue WHERE repo_id = ?1 AND requested_at = ?2").bind(
      repoId,
      requestedAt,
    ),
    env.DB.prepare(
      "UPDATE github_backfill_queue SET run_after = 0, attempts = 0, queued_at = ?2, cursor = NULL WHERE repo_id = ?1",
    ).bind(repoId, Date.now()),
  ]);
/**
 * Ends a run that spent the drain's bytes or time: due again now but at the back of the queue (so one big repo does not
 * hold every drain while the others wait), its attempt refunded (not a failure), resuming at `cursor`,
 * unless the repo was queued again since the claim (then from the start, as `finish` would redo it).
 */
const pause = (env: Env, repoId: number, requestedAt: number, cursor: Cursor) =>
  env.DB.prepare(
    "UPDATE github_backfill_queue SET run_after = ?2, queued_at = ?2, attempts = attempts - 1, cursor = CASE WHEN requested_at = ?3 THEN ?4 END WHERE repo_id = ?1",
  )
    .bind(
      repoId,
      Date.now(),
      requestedAt,
      `${cursor.list}:${cursor.page}${cursor.after === undefined ? "" : `:${cursor.after}`}`,
    )
    .run();
/** Makes the repo due again at `at`; `refund` takes back the attempt its claim counted (a rate limit is not a failure). */
const holdUntil = (env: Env, repoId: number, at: number, refund = false) =>
  env.DB.prepare("UPDATE github_backfill_queue SET run_after = ?2, attempts = attempts - ?3 WHERE repo_id = ?1")
    .bind(repoId, at, refund ? 1 : 0)
    .run();

/** The few fields of a list item that decide whether it is in the window or names a key; the rest is the event matcher's. */
const ListedPullRequestSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string().nullish(),
  updated_at: z.string(),
  closed_at: z.string().nullish(),
  head: z.object({ ref: z.string(), repo: z.object({ id: z.number().int() }).nullish() }),
});

/** Every board with a key (`keyedBoards`), read once per repo run. */
type Boards = Array<{ id: string; boardKey: string }>;

async function backfillPullRequests(
  env: Env,
  token: string,
  repo: { id: number; fullName: string },
  boards: Boards,
  cutoff: number,
  budget: Budget,
  from: Cursor | null,
  fresh: boolean,
): Promise<void> {
  const boardKeys = new Set(boards.map((board) => board.boardKey));
  // PRs linked by hand have no key in their text: the routing table is how the webhook finds them, so it is how the repair does (one read for the repo).
  reserve(budget, 1);
  const { results: routes } = await env.DB.prepare(
    "SELECT r.pr_number AS number, r.board_id AS boardId FROM github_pr_routes r JOIN boards b ON b.id = r.board_id WHERE r.repo_id = ?",
  )
    .bind(repo.id)
    .all<{ number: number; boardId: string }>();
  budget.ops += 1;
  // PR number to the boards that link it, handed to the event matcher with `boards` so it reads neither again.
  const routed = new Map<number, string[]>();
  for (const { number, boardId } of routes) routed.set(number, [...(routed.get(number) ?? []), boardId]);
  // A resumed run skips the lists and pages an earlier run finished (MAX_KEYED then counts from this run).
  const states = from?.list === "closed" ? (["closed"] as const) : (["open", "closed"] as const);
  // Routed PRs (repair targets) and key-named ones share MAX_KEYED half and half across both lists: key-named ones
  // cannot crowd routed ones out, and the run reads no more PRs in all than one cap, so it still fits OPS_CEILING.
  let keyed = 0;
  let routedRead = 0;
  for (const state of states) {
    let pastWindow = false;
    // A resumed list starts one page early: PRs that closed (or, on the closed list, were updated) since shift the
    // rest up a place, and writes are idempotent. A drain spent before that early page saves the resume page, so a run
    // claimed late keeps its place rather than moving back one. A drain spent by the early page itself (one near the byte
    // cap, or a slow GitHub) saves the resume page marked OVERLAP_READ, and the next drain starts there, unchecked:
    // otherwise every drain would parse two big pages (past the CPU limit), or re-read the same page forever.
    // Trade-off: the overlap then covers shifts up to its re-read, not between the re-read and the next drain.
    // That unchecked resume page is only for a repo claimed first in a fresh drain (so every drain moves on): one claimed
    // after others would parse a page, however big, on top of theirs. It waits for a fresh drain as a spent budget does
    // (attempt refunded, stored cursor and place in the queue kept, so it runs first there), like the branch phase below.
    const resumed = from?.list === state ? from : null;
    const resumeAt = resumed?.page ?? 0;
    const first = Math.max(1, resumed?.after === OVERLAP_READ ? resumeAt : resumeAt - 1);
    if (resumed && first === resumeAt && !fresh) throw new BudgetSpent();
    for (let page = first; page <= MAX_PR_PAGES && !pastWindow; page++) {
      if (page < resumeAt) checkDrain(budget, { list: state, page: resumeAt });
      else if (page > resumeAt) checkDrain(budget, { list: state, page });
      else if (page > first) checkDrain(budget, { list: state, page, after: OVERLAP_READ });
      reserve(budget, 1);
      const items = await listPullRequestsPage(
        env.GITHUB_API_BASE,
        token,
        repo.fullName,
        state,
        page,
        PR_PER_PAGE,
        budget,
      );
      budget.ops += 1;
      budget.github += 1;
      for (const item of items) {
        const listed = ListedPullRequestSchema.safeParse(item);
        if (!listed.success) continue;
        const pr = listed.data;
        if (state === "closed") {
          // Newest update first, and a PR closes no later than it was last updated: nothing from here on is in the window.
          if (Date.parse(pr.updated_at) < cutoff) {
            pastWindow = true;
            break;
          }
          if (!(Date.parse(pr.closed_at ?? "") >= cutoff)) continue;
        }
        // A fork's PR names no card by key, so only a routed one is worth the write. Key-shaped noise (UTF-8, SHA-256) names no board and does not count.
        const namesKey =
          pr.head.repo?.id === repo.id && extractTaskKeys([pr.head.ref, pr.title, pr.body], boardKeys).length > 0;
        // A routed PR is a repair target, counted apart from those found by key.
        if (routed.has(pr.number) ? ++routedRead > MAX_KEYED / 2 : !namesKey || ++keyed > MAX_KEYED / 2) continue;
        reserve(budget, MAX_PR_COST);
        try {
          await handlePullRequestEvent(
            env,
            { repository: { id: repo.id, full_name: repo.fullName }, pull_request: item },
            budget,
            { boards, routes: routed },
          );
        } catch (error) {
          // A list item the matcher cannot read is skipped, not fatal.
          if (!(error instanceof z.ZodError)) throw error;
        }
      }
      if (items.length < PR_PER_PAGE) break;
    }
  }
}

async function backfillBranches(
  env: Env,
  token: string,
  repo: { id: number; fullName: string },
  boards: Boards,
  budget: Budget,
  from: Cursor | null,
): Promise<void> {
  const boardKeys = new Set(boards.map((board) => board.boardKey));
  // The branch names are gathered in one go each run (they are small: 30 pages of names stay far under the byte cap and,
  // with the token, under GITHUB_CALLS). Like a list's resume page, a run resumed in this phase does not check them, so it moves on;
  // it first makes sure all 30 pages fit what is left. They always do for a drain's first repo; one resumed after others waits
  // for a fresh drain as a spent budget does (attempt refunded, stored cursor and place in the queue kept, so it runs first there).
  const resumed = from?.list === "branches";
  if (resumed && budget.github + MAX_PAGES * 3 > GITHUB_CALLS) throw new BudgetSpent();
  const names: string[] = [];
  for (let page = 1; page <= MAX_PAGES * 3; page++) {
    if (!resumed) checkDrain(budget, { list: "branches", page: 1 });
    reserve(budget, 1);
    const listed = await listBranchNamesPage(env.GITHUB_API_BASE, token, repo.fullName, page, PER_PAGE, budget);
    budget.ops += 1;
    budget.github += 1;
    names.push(...listed);
    if (listed.length < PER_PAGE) break;
  }
  // A linked branch keeps its board even when its name holds no key, or the key of another board (a transferred card): the routing table, as for webhooks.
  const { results: routes } = await env.DB.prepare(
    "SELECT r.branch_name AS name, r.board_id AS boardId FROM github_branch_routes r JOIN boards b ON b.id = r.board_id WHERE r.repo_id = ?",
  )
    .bind(repo.id)
    .all<{ name: string; boardId: string }>();
  budget.ops += 1;
  const routed = new Map<string, string[]>();
  for (const { name, boardId } of routes) routed.set(name, [...(routed.get(name) ?? []), boardId]);
  // Names are matched against the run's board keys, not one D1 read per branch.
  // A routed branch GitHub no longer lists is still read: a lost delete webhook leaves it on the card, and the 404 clears it.
  // Read in name order, not routed first: a read adds routes (and a 404 drops them), so only the name order stays put
  // between drains, and a resumed run skips every name up to the one it stopped after. Each drain reads up to GITHUB_CALLS.
  const mentions = [...new Set([...routed.keys(), ...names])]
    .sort()
    .filter((name) => from?.after === undefined || name > from.after)
    .map((name) => ({ name, keys: extractTaskKeys([name], boardKeys) }))
    .filter(({ name, keys }) => branchNameFits(name) && (keys.length > 0 || routed.has(name)));
  let last: string | undefined;
  for (const { name, keys } of mentions) {
    const named = namedBoards(
      boards.filter((board) => keys.some((key) => key.boardKey === board.boardKey)),
      keys,
    );
    for (const boardId of routed.get(name) ?? []) if (!named.has(boardId)) named.set(boardId, []);
    if (named.size === 0) continue;
    if (last !== undefined) checkDrain(budget, { list: "branches", page: 1, after: last });
    // One read of the branch, then one call to each board.
    reserve(budget, 1 + named.size);
    budget.ops += 1 + named.size;
    budget.github += 1;
    const observedAt = Date.now();
    await writeBranch(
      env,
      repo,
      name,
      await getBranchHead(env.GITHUB_API_BASE, token, repo.fullName, name),
      observedAt,
      named,
    );
    last = name;
  }
}

/** Why a repo's run did not finish, and so when it may run again. `attempts` already counts this run (see `claim`). */
async function afterFailure(
  env: Env,
  claimed: { repoId: number; attempts: number; requestedAt: number; installationId: number },
  opsAtClaim: number,
  error: unknown,
): Promise<"stop" | "next"> {
  const { repoId, attempts, requestedAt } = claimed;
  if (error instanceof DrainSpent) {
    // This drain parsed its share of JSON or used its time: not a failure, and the next drain picks up where this one stopped.
    await pause(env, repoId, requestedAt, error.cursor);
    return "stop";
  }
  const spent = error instanceof BudgetSpent || isSubrequestCap(error);
  if (spent && opsAtClaim > 0) {
    // Earlier repos in this drain spent the budget, so this repo may fit a fresh drain: not its failure, so refund the attempt.
    await holdUntil(env, repoId, Date.now(), true);
    return "stop";
  }
  if (spent) {
    // Out of subrequests: this drain is over, but the repo is held like any failure, so a repo too big to fit cannot starve the others and is dropped at MAX_ATTEMPTS.
    console.warn(`[github-backfill] repo ${repoId} needs more subrequests than one drain has (attempt ${attempts})`);
    if (attempts >= MAX_ATTEMPTS) await finish(env, repoId, requestedAt);
    else await holdUntil(env, repoId, Date.now() + RETRY_MS * attempts);
    return "stop";
  }
  if (error instanceof GitHubApiError && error.isRateLimited) {
    // The limit is GitHub's to name: wait out `Retry-After` (or the primary limit's reset), and ask for nothing else meanwhile,
    // so every queued repo of the same installation waits too (its token shares the limit, so the next drain would only be
    // refused again); their attempts are untouched. Other installations have their own limits and keep running.
    const at = Date.now() + (error.retryAfterMs ?? 60_000);
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE github_backfill_queue SET run_after = ?2, attempts = attempts - 1 WHERE repo_id = ?1",
      ).bind(repoId, at),
      env.DB.prepare(
        "UPDATE github_backfill_queue SET run_after = max(run_after, ?1) WHERE repo_id IN (SELECT repo_id FROM github_repos WHERE installation_id = ?2)",
      ).bind(at, claimed.installationId),
    ]);
    return "stop";
  }
  console.warn(
    `[github-backfill] repo ${repoId} failed (attempt ${attempts}):`,
    error instanceof Error ? error.message : error,
  );
  if (attempts >= MAX_ATTEMPTS) await finish(env, repoId, requestedAt);
  else await holdUntil(env, repoId, Date.now() + RETRY_MS * attempts);
  return "next";
}

/**
 * A drain claims at most this many repos. The other budgets count subrequests, GitHub calls, bytes and time, but the free
 * plan also allows only 50 D1 queries per invocation, and past it every D1 call throws, the one that would end the run included.
 * A repo costs up to 9: three to claim it, a rename, the board keys, the two route reads, and the write that ends its run
 * (two after a failure). Four repos and the App read are 37, which leaves room for the webhook delivery a drain may share
 * its invocation with. The rest of the queue waits for the next drain, two minutes on.
 */
const REPOS_PER_DRAIN = 4;

/**
 * Runs due repos from the queue until it is empty or this invocation's budget is spent. Never throws.
 * `githubUsed` is how many GitHub calls this invocation made before the drain (a webhook delivery's): they share the
 * free plan's 50 outbound subrequests, so they count toward GITHUB_CALLS and the subrequest budget. A drain that starts
 * with calls spent runs no repo as its first (`fresh`), so a repo that does not fit what is left waits, attempt refunded.
 */
export async function drainBackfill(
  env: Env,
  ceiling = OPS_CEILING,
  byteCap = BYTE_BUDGET,
  githubUsed = 0,
): Promise<void> {
  // Not even a token and the repo read would fit: leave the queue to the cron's own invocation.
  if (githubUsed >= GITHUB_CALLS - 2) return;
  try {
    const app = await loadInstanceGitHubApp(env);
    if (!app) return;
    const started = Date.now();
    const budget: Budget = { ops: githubUsed, ceiling, bytes: 0, byteCap, github: githubUsed, started };
    for (
      let claims = 0;
      claims < REPOS_PER_DRAIN &&
      Date.now() - started < TIME_BUDGET_MS &&
      budget.ops < OPS_BUDGET &&
      budget.bytes < byteCap &&
      budget.github < GITHUB_CALLS - 2;
      claims++
    ) {
      const claimed = await claim(env, Date.now());
      if (claimed === null) return;
      if (claimed === "gone") continue;
      const opsAtClaim = budget.ops;
      try {
        const token = await createInstallationToken(
          env.GITHUB_API_BASE,
          app.appId,
          app.privateKey,
          claimed.installationId,
          [claimed.repoId],
        );
        budget.ops += 1;
        budget.github += 1;
        // The repo's current name, read by id: the token is scoped to this repo, but it still reads any public repo, so a
        // stale stored name (renamed, and a public repo took the name) would list another repo's PRs under this repo's id.
        // Worst case a read and a rename write.
        reserve(budget, 2);
        const live = await readLiveRepo(env, token, claimed.repoId, claimed.fullName);
        budget.ops += live.fullName === claimed.fullName ? 1 : 2;
        budget.github += 1;
        const repo = { id: claimed.repoId, fullName: live.fullName };
        // One read of every board key for the run: a PR counts toward MAX_KEYED, and a PR's or branch's keys toward MAX_TASK_KEYS, only for keys of real boards.
        reserve(budget, 1);
        const boards = await keyedBoards(env);
        budget.ops += 1;
        // `fresh` matches afterFailure's refund: only a repo claimed after others (opsAtClaim > 0) waits for a fresh drain.
        if (claimed.cursor?.list !== "branches")
          await backfillPullRequests(
            env,
            token,
            repo,
            boards,
            Date.now() - WINDOW_MS,
            budget,
            claimed.cursor,
            opsAtClaim === 0,
          );
        // Only a branches cursor resumes the branch phase: a PR cursor's `after` (`overlap-read`) is no branch name.
        await backfillBranches(
          env,
          token,
          repo,
          boards,
          budget,
          claimed.cursor?.list === "branches" ? claimed.cursor : null,
        );
        await finish(env, claimed.repoId, claimed.requestedAt);
      } catch (error) {
        if ((await afterFailure(env, claimed, opsAtClaim, error)) === "stop") return;
      }
    }
  } catch (error) {
    console.warn("[github-backfill] drain failed:", error instanceof Error ? error.message : error);
  }
}
