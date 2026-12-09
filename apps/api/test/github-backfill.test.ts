import { SELF, env } from "cloudflare:test";
import { firstWorkspaceId } from "./first-workspace";
import { REALTIME_PROTOCOL_VERSION, type ServerMessage } from "@foxban/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPS_CEILING, drainBackfill } from "../src/github-backfill";
import { connectRepos, disconnectRepos, enqueueBackfill } from "../src/github-repos";
import {
  API,
  ORIGIN,
  OWNER,
  adminSession,
  deliver,
  github,
  installApp,
  installation,
  repo,
  useFakeGitHub,
} from "./github-test-kit";

/**
 * Backfill on connect (ADR 0018): installing the App, or adding repos to it, loads
 * the repo's existing open PRs, its branches and the PRs closed in the last 30 days,
 * through the same matcher and board writes as webhooks. Driven by signed
 * `installation` and `installation_repositories` deliveries through the real Worker;
 * GitHub's list endpoints are faked on top of the shared fake, and every request the
 * Worker makes to them is recorded, so the window and the paging are asserted on the wire.
 */
useFakeGitHub();
beforeEach(installApp);

const REPO_ID = 101;
const REPO_NAME = `${OWNER}/api`;
const DAY = 24 * 60 * 60 * 1000;
// A branch's commit time is GitHub's, so it must not move between reads.
const COMMITTED = new Date(Date.now() - DAY).toISOString();
const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString();

/** `repo` limits a pull to one repo's lists; without it every repo lists it. */
type FakePull = {
  number: number;
  title: string;
  state: "open" | "closed";
  updated: string;
  closed?: string;
  merged?: boolean;
  draft?: boolean;
  head?: string;
  body?: string;
  repo?: string;
  fork?: boolean;
};
type FakeBranch = { name: string; sha: string; message?: string };

/**
 * What the fake GitHub lists for the repo, plus a record of what the Worker asked. `limit` answers list calls with a
 * secondary limit's 429 and `Retry-After`, or (`resetAt`, epoch seconds) the primary limit's 403, which names only its reset.
 */
const fake = {
  pulls: [] as FakePull[],
  branches: [] as FakeBranch[],
  pullRequests: [] as string[],
  branchLists: [] as string[],
  branchReads: [] as string[],
  limit: null as { retryAfter: number } | { resetAt: number } | null,
  /** `down` fails every PR list with a 500; `attemptsSeen` is the queue row's `attempts` at the moment each list was asked for. */
  down: false,
  attemptsSeen: [] as number[],
  /** Runs once, while a run asks for its branch list (its last list): something that happens during a backfill run. */
  duringRun: null as (() => Promise<void>) | null,
};

let kitFetch: typeof fetch;
beforeEach(() => {
  Object.assign(fake, {
    pulls: [],
    branches: [],
    pullRequests: [],
    branchLists: [],
    branchReads: [],
    limit: null,
    down: false,
    attemptsSeen: [],
    duringRun: null,
  });
  kitFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const match = url.origin === API && url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/(pulls|branches)(?:\/(.+))?$/);
    if (!match) return kitFetch(input, init);
    const [, full, kind, name] = match;
    const page = Number(url.searchParams.get("page") ?? "1");
    const perPage = Number(url.searchParams.get("per_page") ?? "30");
    if (fake.limit && "retryAfter" in fake.limit && !name)
      return Response.json(
        { message: "You have exceeded a secondary rate limit" },
        { status: 429, headers: { "retry-after": String(fake.limit.retryAfter) } },
      );
    if (fake.limit && "resetAt" in fake.limit && !name) {
      return Response.json(
        { message: "API rate limit exceeded" },
        { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(fake.limit.resetAt) } },
      );
    }
    if (kind === "pulls") {
      fake.attemptsSeen.push(
        (
          await env.DB.prepare("SELECT attempts FROM github_backfill_queue WHERE repo_id = ?")
            .bind(REPO_ID)
            .first<{ attempts: number }>()
        )?.attempts ?? -1,
      );
      if (fake.down) return Response.json({ message: "Server Error" }, { status: 500 });
      const state = url.searchParams.get("state");
      fake.pullRequests.push(
        `${state} page ${page} ${url.searchParams.get("sort")} ${url.searchParams.get("direction")}`,
      );
      const listed = fake.pulls
        .filter((pull) => pull.state === state && (!pull.repo || pull.repo === full))
        // PR numbers follow creation order, so `sort=created` is by number, in the direction asked for.
        .sort((a, b) =>
          url.searchParams.get("sort") === "created"
            ? url.searchParams.get("direction") === "asc"
              ? a.number - b.number
              : b.number - a.number
            : Date.parse(b.updated) - Date.parse(a.updated),
        )
        .slice((page - 1) * perPage, page * perPage);
      // A PR from the repo's own branch has its head in the repo asked about; a fork's has another.
      const repoId =
        (
          await env.DB.prepare("SELECT repo_id AS id FROM github_repos WHERE full_name = ? COLLATE NOCASE")
            .bind(full)
            .first<{ id: number }>()
        )?.id ?? REPO_ID;
      return Response.json(
        listed.map((pull) => ({
          number: pull.number,
          title: pull.title,
          body: pull.body ?? null,
          state: pull.state,
          draft: pull.draft ?? false,
          merged_at: pull.merged ? pull.closed : null,
          closed_at: pull.closed ?? null,
          html_url: `https://github.example/${REPO_NAME}/pull/${pull.number}`,
          updated_at: pull.updated,
          head: { ref: pull.head ?? "topic", repo: { id: pull.fork ? 999 : repoId } },
        })),
      );
    }
    if (!name) {
      fake.branchLists.push(`page ${page}`);
      const during = fake.duringRun;
      fake.duringRun = null;
      await during?.();
      return Response.json(
        fake.branches
          .slice((page - 1) * perPage, page * perPage)
          .map((branch) => ({ name: branch.name, commit: { sha: branch.sha } })),
      );
    }
    fake.branchReads.push(decodeURIComponent(name));
    const branch = fake.branches.find((candidate) => candidate.name === decodeURIComponent(name));
    if (!branch) return Response.json({ message: "Branch not found" }, { status: 404 });
    return Response.json({
      name: branch.name,
      commit: { sha: branch.sha, commit: { message: branch.message ?? "Work", committer: { date: COMMITTED } } },
      // GitHub percent-encodes the name in the link.
      _links: { html: `https://github.example/${REPO_NAME}/tree/${encodeURI(branch.name)}` },
    });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = kitFetch;
});

type BoardSocket = { frames: ServerMessage[]; send(message: object): void; close(): void };

async function openSocket(boardId: string, cookie: string): Promise<BoardSocket> {
  const response = await SELF.fetch(`${ORIGIN}/boards/${boardId}/ws?realtimeVersion=${REALTIME_PROTOCOL_VERSION}`, {
    headers: { Upgrade: "websocket", cookie },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const frames: ServerMessage[] = [];
  socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(event.data as string) as ServerMessage);
  });
  socket.accept();
  return { frames, send: (message) => socket.send(JSON.stringify(message)), close: () => socket.close() };
}

type TestBoard = { id: string; key: string; cookie: string; cardIds: string[] };

/** A new board with `cardCount` cards, numbered 1..cardCount in creation order. */
async function newBoard(cardCount = 1): Promise<TestBoard> {
  const cookie = await adminSession();
  const key = `B${crypto.randomUUID().replaceAll("-", "").slice(0, 5).toUpperCase()}`;
  const created = await SELF.fetch(`${ORIGIN}/boards`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ name: `Board ${key}`, key, workspaceId: await firstWorkspaceId(cookie) }),
  });
  expect(created.status).toBe(200);
  const { id } = await created.json<{ id: string }>();
  const socket = await openSocket(id, cookie);
  socket.send({ type: "column.create", mutationId: crypto.randomUUID(), id: "col", title: "To do", position: "a0" });
  const cardIds = Array.from({ length: cardCount }, () => crypto.randomUUID());
  cardIds.forEach((cardId, index) => {
    socket.send({
      type: "card.create",
      mutationId: crypto.randomUUID(),
      id: cardId,
      columnId: "col",
      title: `Card ${index + 1}`,
      position: `a${index}`,
    });
  });
  await expect.poll(() => socket.frames.filter((frame) => frame.type === "card.numbered").length).toBe(cardCount);
  socket.close();
  return { id, key, cookie, cardIds };
}

type Development = {
  pullRequests: Array<{ number: number; state: string; title: string }>;
  branches: Array<{ name: string; sha: string }>;
};

async function developmentOf(board: TestBoard, index = 0): Promise<Development> {
  const response = await SELF.fetch(`${ORIGIN}/boards/${board.id}/cards/${board.cardIds[index]}/development`, {
    headers: { cookie: board.cookie },
  });
  expect(response.status).toBe(200);
  return response.json<Development>();
}

const prNumbers = async (board: TestBoard, index = 0) =>
  (await developmentOf(board, index)).pullRequests.map((pr) => pr.number).sort((a, b) => a - b);
const branchNames = async (board: TestBoard, index = 0) =>
  (await developmentOf(board, index)).branches.map((branch) => branch.name).sort();

/** The backfill runs after the webhook answers; it is over when the repo has left the queue. */
async function backfillDone() {
  await expect
    .poll(
      async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM github_backfill_queue").first<{ n: number }>())!.n,
    )
    .toBe(0);
}

async function install(repos = [repo(REPO_ID, REPO_NAME)]) {
  const response = await deliver("installation", {
    action: "created",
    installation: installation(),
    repositories: repos,
  });
  expect(response.status).toBe(200);
}

describe("backfill after the App is installed", () => {
  it("fills cards with open PRs, closed PRs from the last 30 days and branches that name their task key", async () => {
    const board = await newBoard(3);
    fake.pulls = [
      { number: 1, title: `${board.key}-1 add login`, state: "open", updated: daysAgo(2) },
      // An open PR nobody touched for two months is still open work.
      {
        number: 2,
        title: "Stale but open",
        state: "open",
        updated: daysAgo(60),
        head: `${board.key.toLowerCase()}-2-old-work`,
      },
      {
        number: 3,
        title: `${board.key}-3 done`,
        state: "closed",
        updated: daysAgo(3),
        closed: daysAgo(3),
        merged: true,
      },
      { number: 4, title: `${board.key}-1 abandoned`, state: "closed", updated: daysAgo(20), closed: daysAgo(20) },
      {
        number: 5,
        title: `${board.key}-3 ancient`,
        state: "closed",
        updated: daysAgo(45),
        closed: daysAgo(45),
        merged: true,
      },
      { number: 6, title: "No key at all", state: "open", updated: daysAgo(1) },
    ];
    fake.branches = [
      { name: "main", sha: "0".repeat(40) },
      { name: `feature/${board.key}-2-cache`, sha: "b".repeat(40) },
      { name: "wip-no-key", sha: "c".repeat(40) },
    ];

    await install();
    await backfillDone();

    expect(await prNumbers(board, 0)).toEqual([1, 4]);
    expect(await prNumbers(board, 1)).toEqual([2]);
    expect(await prNumbers(board, 2)).toEqual([3]);
    const merged = (await developmentOf(board, 2)).pullRequests[0]!;
    expect(merged.state).toBe("merged");
    expect(await branchNames(board, 1)).toEqual([`feature/${board.key}-2-cache`]);
    expect(await branchNames(board, 0)).toEqual([]);
    // Only a branch whose name holds a key of a known board costs a read.
    expect(fake.branchReads).toEqual([`feature/${board.key}-2-cache`]);
  });

  it("asks for open PRs newest-created first and for closed PRs newest-update first, and stops paging at the 30-day cutoff", async () => {
    const board = await newBoard(1);
    // 70 closed PRs inside the window (two full pages of 30 and a bit), then old ones that must never be paged to.
    fake.pulls = [
      ...Array.from({ length: 70 }, (_, index): FakePull => ({
        number: 1000 + index,
        title: index === 0 ? `${board.key}-1 newest` : "chore",
        state: "closed",
        updated: new Date(Date.now() - (index + 1) * 60_000).toISOString(),
        closed: daysAgo(1),
      })),
      ...Array.from({ length: 250 }, (_, index): FakePull => ({
        number: 5000 + index,
        title: `${board.key}-1 old ${index}`,
        state: "closed",
        updated: daysAgo(40 + index / 100),
        closed: daysAgo(40),
      })),
    ];
    // 70 open PRs: no window applies to them, so all of them are listed.
    fake.pulls.push(
      ...Array.from({ length: 70 }, (_, index): FakePull => ({
        number: 9000 + index,
        title: "open",
        state: "open",
        updated: daysAgo(100 + index),
      })),
    );

    await install();
    await backfillDone();

    expect(fake.pullRequests.filter((call) => call.startsWith("open"))).toEqual([
      "open page 1 created desc",
      "open page 2 created desc",
      "open page 3 created desc",
    ]);
    // Pages 1 and 2 are all in the window, page 3 crosses the cutoff: page 4 is never requested.
    expect(fake.pullRequests.filter((call) => call.startsWith("closed"))).toEqual([
      "closed page 1 updated desc",
      "closed page 2 updated desc",
      "closed page 3 updated desc",
    ]);
    expect(await prNumbers(board)).toEqual([1000]);
  });

  it("lists every branch page but reads only keyed names, so a big repo stays cheap", async () => {
    const board = await newBoard(1);
    fake.branches = [
      ...Array.from({ length: 250 }, (_, index): FakeBranch => ({ name: `topic-${index}`, sha: "d".repeat(40) })),
      { name: `${board.key}-1-late-alphabet`, sha: "e".repeat(40) },
    ];

    await install();
    await backfillDone();

    expect(fake.branchLists).toEqual(["page 1", "page 2", "page 3"]);
    expect(fake.branchReads).toEqual([`${board.key}-1-late-alphabet`]);
    expect(await branchNames(board)).toEqual([`${board.key}-1-late-alphabet`]);
  });

  it("reads the repo by the name GitHub gives its id now, never by a stale stored name, and stores the new one", async () => {
    // Renamed since it was connected, and a public repo took the old name: any installation token can list that one.
    const RENAMED = `${OWNER}/api-renamed`;
    github.renamed.set(REPO_ID, RENAMED);
    const board = await newBoard(1);
    fake.pulls = [
      { number: 1, title: `${board.key}-1 ours`, state: "open", updated: daysAgo(1), repo: RENAMED },
      { number: 2, title: `${board.key}-1 the other repo's`, state: "open", updated: daysAgo(1), repo: REPO_NAME },
    ];
    const inner = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === API && url.pathname.startsWith("/repos/")) asked.push(url.pathname);
      return inner(input, init);
    }) as typeof fetch;

    await install();
    await backfillDone();

    expect(await prNumbers(board)).toEqual([1]);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((path) => path.startsWith(`/repos/${RENAMED}/`))).toBe(true);
    expect(
      await env.DB.prepare("SELECT full_name FROM github_repos WHERE repo_id = ?").bind(REPO_ID).first("full_name"),
    ).toBe(RENAMED);
  });

  it("uses the installation's token, not the App's, for every list call", async () => {
    await newBoard(1);
    fake.pulls = [{ number: 1, title: "x", state: "open", updated: daysAgo(1) }];
    await install();
    await backfillDone();
    expect(github.calls).toContain("POST /app/installations/7/access_tokens");
    expect(fake.pullRequests.length).toBeGreaterThan(0);
  });

  it("does nothing for an installation on someone else's account", async () => {
    const board = await newBoard(1);
    fake.pulls = [{ number: 1, title: `${board.key}-1 x`, state: "open", updated: daysAgo(1) }];
    const response = await deliver("installation", {
      action: "created",
      installation: installation(8, "Stranger"),
      repositories: [repo(REPO_ID, REPO_NAME)],
    });
    expect(await response.json()).toEqual({ result: "ignored" });
    await backfillDone();
    expect(fake.pullRequests).toEqual([]);
    expect(await prNumbers(board)).toEqual([]);
  });
});

describe("a fork's pull requests", () => {
  // A fork's title and branch are a stranger's text, so the backfill links nothing by key from them either.
  it("are not linked by key", async () => {
    const board = await newBoard(2);
    fake.pulls = [
      { number: 1, title: `${board.key}-1 from a fork`, state: "open", updated: daysAgo(1), fork: true },
      { number: 2, title: `${board.key}-2 from the repo`, state: "open", updated: daysAgo(1) },
    ];
    await install();
    await backfillDone();
    expect(await prNumbers(board, 0)).toEqual([]);
    expect(await prNumbers(board, 1)).toEqual([2]);
  });
});

describe("backfill after repos are added", () => {
  it("backfills only the repos that were added", async () => {
    const board = await newBoard(1);
    await install([repo(REPO_ID, REPO_NAME)]);
    await backfillDone();
    fake.pullRequests.length = 0;
    fake.pulls = [{ number: 7, title: `${board.key}-1 from the new repo`, state: "open", updated: daysAgo(1) }];

    const response = await deliver("installation_repositories", {
      action: "added",
      installation: installation(),
      repositories_added: [repo(202, `${OWNER}/web`)],
      repositories_removed: [],
    });
    expect(response.status).toBe(200);
    await backfillDone();

    expect(await prNumbers(board)).toEqual([7]);
    // One repo, two lists (open, closed): the repo that was already connected was not read again.
    expect(fake.pullRequests).toHaveLength(2);
  });
});

describe("backfill after the Admin page finds a repo no webhook announced", () => {
  // What the two-minute cron runs; a delivery that queued nothing does not start a drain.
  const nudge = () => drainBackfill(env);

  it("queues the repos the re-read newly connects, and only those", async () => {
    const board = await newBoard(1);
    fake.pulls = [{ number: 3, title: `${board.key}-1 from a missed delivery`, state: "open", updated: daysAgo(1) }];
    // GitHub has the installation, but its webhook never arrived: the Admin page's re-read is the only way in.
    github.installations = [{ id: 7, account: OWNER, repos: [{ id: REPO_ID, full_name: REPO_NAME }] }];
    const admin = await adminSession();

    expect((await SELF.fetch(`${ORIGIN}/github-app`, { headers: { cookie: admin } })).status).toBe(200);
    // The cron drains the queue.
    await nudge();
    await backfillDone();
    expect(await prNumbers(board)).toEqual([3]);

    // The repo is connected now: reading the page again asks GitHub for nothing more.
    fake.pullRequests.length = 0;
    expect((await SELF.fetch(`${ORIGIN}/github-app`, { headers: { cookie: admin } })).status).toBe(200);
    await nudge();
    await backfillDone();
    expect(fake.pullRequests).toEqual([]);
  });
});

describe("running the backfill again", () => {
  it("changes nothing: same cards, no new announcements", async () => {
    const board = await newBoard(1);
    fake.pulls = [
      { number: 1, title: `${board.key}-1 open`, state: "open", updated: daysAgo(2) },
      {
        number: 2,
        title: `${board.key}-1 merged`,
        state: "closed",
        updated: daysAgo(5),
        closed: daysAgo(5),
        merged: true,
      },
    ];
    fake.branches = [{ name: `${board.key}-1-work`, sha: "f".repeat(40) }];
    await install();
    await backfillDone();
    const before = await developmentOf(board);
    expect(before.pullRequests).toHaveLength(2);
    expect(before.branches).toHaveLength(1);

    const socket = await openSocket(board.id, board.cookie);
    fake.pullRequests.length = 0;
    const again = await deliver("installation_repositories", {
      action: "added",
      installation: installation(),
      repositories_added: [repo(REPO_ID, REPO_NAME)],
      repositories_removed: [],
    });
    expect(again.status).toBe(200);
    await expect.poll(() => fake.pullRequests.length).toBe(2);
    await backfillDone();

    expect(await developmentOf(board)).toEqual(before);
    expect(socket.frames.filter((frame) => frame.type === "github.invalidated")).toEqual([]);
    socket.close();
  });
});

describe("GitHub's rate limits", () => {
  it("holds a limited repo until Retry-After has passed, then finishes it", async () => {
    const board = await newBoard(1);
    fake.pulls = [{ number: 1, title: `${board.key}-1 x`, state: "open", updated: daysAgo(1) }];
    fake.limit = { retryAfter: 120 };

    await install();
    await expect.poll(() => fake.pullRequests.length).toBe(0);
    await expect
      .poll(
        async () =>
          (await env.DB.prepare("SELECT run_after AS at FROM github_backfill_queue").first<{ at: number }>())?.at ?? 0,
      )
      .toBeGreaterThan(Date.now() + 110_000);
    const callsWhileLimited = github.calls.length;

    // The cron drains again, but the repo is not due, so GitHub is not asked again.
    await drainBackfill(env);
    expect(github.calls.length).toBe(callsWhileLimited);
    expect(await prNumbers(board)).toEqual([]);

    // Time passes (the clock cannot be moved, so the hold is lifted in the row) and the next drain finishes the job.
    fake.limit = null;
    await env.DB.exec("UPDATE github_backfill_queue SET run_after = 0");
    await drainBackfill(env);
    await backfillDone();
    expect(await prNumbers(board)).toEqual([1]);
  });

  // GitHub's primary limit answers 403 with no Retry-After, only `x-ratelimit-reset`: retrying every minute until then is wasted.
  it("holds a repo that used up the primary limit until the limit resets", async () => {
    await env.DB.exec("DELETE FROM github_backfill_queue");
    fake.limit = { resetAt: Math.floor(Date.now() / 1000) + 3600 };
    await install();
    const queued = () =>
      env.DB.prepare("SELECT run_after AS at, attempts FROM github_backfill_queue WHERE repo_id = ?")
        .bind(REPO_ID)
        .first<{ at: number; attempts: number }>();
    await expect.poll(async () => (await queued())?.at ?? 0).toBeGreaterThan(Date.now() + 3_500_000);
    expect((await queued())?.attempts).toBe(0);
    // Storage is shared between tests: the next one starts from an empty queue, not this held repo.
    await env.DB.exec("DELETE FROM github_backfill_queue");
  });

  it("holds every queued repo of the installation until the limit passes, without counting attempts against the others", async () => {
    await env.DB.exec("DELETE FROM github_backfill_queue");
    const SMALL_ID = 102;
    const LATER_ID = 103;
    const ELSEWHERE_ID = 104;
    await connectRepos(env, 7, [
      { id: REPO_ID, fullName: REPO_NAME, private: false },
      { id: SMALL_ID, fullName: `${OWNER}/small`, private: false },
    ]);
    // Another installation's token has its own limit, so its repo stays due.
    await connectRepos(env, 9, [{ id: ELSEWHERE_ID, fullName: "elsewhere/repo", private: false }]);
    const later = Date.now() + 10 * 3_600_000;
    await env.DB.exec(
      `INSERT INTO github_backfill_queue(repo_id, queued_at, run_after, attempts) VALUES (${REPO_ID}, 1, 0, 0), (${SMALL_ID}, 2, 0, 2), (${LATER_ID}, 3, ${later}, 1), (${ELSEWHERE_ID}, 4, 0, 0)`,
    );
    fake.limit = { retryAfter: 120 };

    await drainBackfill(env);
    const rows = (
      await env.DB.prepare(
        "SELECT repo_id AS id, attempts, run_after AS at FROM github_backfill_queue ORDER BY repo_id",
      ).all<{ id: number; attempts: number; at: number }>()
    ).results;
    // The refused repo and the one behind it wait out Retry-After; a repo held longer keeps its hold; no attempts change.
    expect(rows.map(({ id, attempts }) => ({ id, attempts }))).toEqual([
      { id: REPO_ID, attempts: 0 },
      { id: SMALL_ID, attempts: 2 },
      { id: LATER_ID, attempts: 1 },
      { id: ELSEWHERE_ID, attempts: 0 },
    ]);
    expect(rows[0].at).toBeGreaterThan(Date.now() + 110_000);
    expect(rows[1].at).toBe(rows[0].at);
    expect(rows[2].at).toBe(later);
    expect(rows[3].at).toBe(0);
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await env.DB.prepare("DELETE FROM github_repos WHERE repo_id = ?").bind(ELSEWHERE_ID).run();
  });
});

describe("a repo whose backfill keeps failing", () => {
  const attemptsOf = async () =>
    (
      await env.DB.prepare("SELECT attempts FROM github_backfill_queue WHERE repo_id = ?")
        .bind(REPO_ID)
        .first<{ attempts: number }>()
    )?.attempts;
  // What the two-minute cron runs; a delivery that queued nothing does not start a drain.
  const nudge = () => drainBackfill(env);

  it("counts each claim as an attempt, before any work, and gives up after five", async () => {
    fake.down = true;
    await install();
    await expect.poll(attemptsOf).toBe(1);
    // The claim had already counted the attempt when GitHub was first asked.
    expect(fake.attemptsSeen[0]).toBe(1);

    for (const attempt of [2, 3, 4]) {
      await env.DB.exec("UPDATE github_backfill_queue SET run_after = 0");
      await nudge();
      await expect.poll(attemptsOf).toBe(attempt);
    }
    await env.DB.exec("UPDATE github_backfill_queue SET run_after = 0");
    await nudge();
    await backfillDone();
  });

  it("drops a repo whose runs were killed five times, instead of claiming it again", async () => {
    // Killed runs never reach the failure handler: the row is left with its lease expired and `attempts` at the limit.
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }]);
    await env.DB.exec(
      `INSERT INTO github_backfill_queue(repo_id, queued_at, run_after, attempts) VALUES (${REPO_ID}, 1, 0, 5)`,
    );
    await drainBackfill(env);
    expect(fake.pullRequests).toEqual([]);
    expect(await attemptsOf()).toBeUndefined();
  });

  it("does not count a rate limit against the repo", async () => {
    fake.limit = { retryAfter: 120 };
    await install();
    await expect
      .poll(
        async () =>
          (await env.DB.prepare("SELECT run_after AS at FROM github_backfill_queue").first<{ at: number }>())?.at ?? 0,
      )
      .toBeGreaterThan(Date.now() + 110_000);
    expect(await attemptsOf()).toBe(0);
  });
});

describe("a repo queued again", () => {
  const row = async () =>
    (await env.DB.prepare("SELECT run_after AS at, attempts FROM github_backfill_queue").all()).results;
  it("keeps its hold-off while connected, and starts over after a disconnect", async () => {
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }]);
    const held = Date.now() + 3_600_000;
    await env.DB.exec(
      `INSERT INTO github_backfill_queue(repo_id, queued_at, run_after, attempts) VALUES (${REPO_ID}, 1, ${held}, 4)`,
    );
    await enqueueBackfill(env, [REPO_ID]);
    expect(await row()).toEqual([{ at: held, attempts: 4 }]);
    await disconnectRepos(env, 7, [REPO_ID]);
    expect(await row()).toEqual([]);
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }]);
    await enqueueBackfill(env, [REPO_ID]);
    expect(await row()).toEqual([{ at: 0, attempts: 0 }]);
  });
});

describe("a repo too big for one drain's subrequests", () => {
  const queue = async () =>
    (
      await env.DB.prepare(
        "SELECT repo_id AS id, attempts, run_after AS at FROM github_backfill_queue ORDER BY repo_id",
      ).all<{ id: number; attempts: number; at: number }>()
    ).results;

  it("is held like a failure and dropped after five attempts, and the repos behind it still run", async () => {
    // Many full pages of open PRs, a ceiling of eight subrequests: the repo never fits. The small repo behind it needs seven.
    fake.pulls = Array.from({ length: 650 }, (_, index): FakePull => ({
      number: index + 1,
      title: "open",
      state: "open",
      updated: daysAgo(100 + index / 100),
      repo: REPO_NAME,
    }));
    const SMALL_ID = 102;
    // Storage is shared between tests: start from an empty queue, not the previous test's held repo.
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [
      { id: REPO_ID, fullName: REPO_NAME, private: false },
      { id: SMALL_ID, fullName: `${OWNER}/small`, private: false },
    ]);
    await enqueueBackfill(env, [REPO_ID, SMALL_ID]);

    await drainBackfill(env, 8);
    const [big, small] = await queue();
    expect(big).toMatchObject({ id: REPO_ID, attempts: 1 });
    // Held with the failure delay, not due now: it cannot be claimed first again.
    expect(big.at).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect(small).toMatchObject({ id: SMALL_ID, attempts: 0, at: 0 });

    await drainBackfill(env, 8);
    expect(await queue()).toEqual([expect.objectContaining({ id: REPO_ID, attempts: 1 })]);

    for (const attempts of [2, 3, 4]) {
      await env.DB.exec("UPDATE github_backfill_queue SET run_after = 0");
      await drainBackfill(env, 8);
      expect(await queue()).toEqual([expect.objectContaining({ id: REPO_ID, attempts })]);
    }
    await env.DB.exec("UPDATE github_backfill_queue SET run_after = 0");
    await drainBackfill(env, 8);
    expect(await queue()).toEqual([]);
  });

  it("claims four repos a drain, so a long queue stays under the free plan's 50 D1 queries per invocation", async () => {
    await env.DB.exec("DELETE FROM github_backfill_queue");
    const ids = [201, 202, 203, 204, 205, 206];
    await connectRepos(
      env,
      7,
      ids.map((id) => ({ id, fullName: `${OWNER}/small-${id}`, private: false })),
    );
    await enqueueBackfill(env, ids);

    await drainBackfill(env);
    // The two left were never claimed: no attempt counted, still due.
    expect(await queue()).toEqual([
      expect.objectContaining({ id: 205, attempts: 0, at: 0 }),
      expect.objectContaining({ id: 206, attempts: 0, at: 0 }),
    ]);
    await drainBackfill(env);
    expect(await queue()).toEqual([]);
  });

  it("does not count an attempt against a repo that ran out of budget behind another repo", async () => {
    fake.pulls = Array.from({ length: 650 }, (_, index): FakePull => ({
      number: index + 1,
      title: "open",
      state: "open",
      updated: daysAgo(100 + index / 100),
      repo: REPO_NAME,
    }));
    const SMALL_ID = 102;
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [
      { id: REPO_ID, fullName: REPO_NAME, private: false },
      { id: SMALL_ID, fullName: `${OWNER}/small`, private: false },
    ]);
    await enqueueBackfill(env, [REPO_ID, SMALL_ID]);
    // The small repo goes first and uses seven of the eight subrequests; the big one then runs out through no fault of its own.
    await env.DB.exec(`UPDATE github_backfill_queue SET queued_at = 1 WHERE repo_id = ${SMALL_ID}`);

    await drainBackfill(env, 8);
    expect(await queue()).toEqual([expect.objectContaining({ id: REPO_ID, attempts: 0 })]);
  });
});

describe("the drain's byte budget (the free plan's CPU limit)", () => {
  const queue = async () =>
    (
      await env.DB.prepare(
        "SELECT repo_id AS id, attempts, run_after AS at, cursor FROM github_backfill_queue ORDER BY repo_id",
      ).all()
    ).results;

  it("stops after a page once the cap is reached, resumes one page early without counting an attempt, and finishes", async () => {
    const board = await newBoard(1);
    // 35 open PRs (two pages of 30); the oldest one, on page 2, names the card. A one-byte cap allows one page per drain.
    fake.pulls = Array.from({ length: 35 }, (_, index): FakePull => ({
      number: index + 1,
      title: index === 0 ? `${board.key}-1 oldest` : "open",
      state: "open",
      updated: daysAgo(1 + index),
      repo: REPO_NAME,
    }));
    fake.branches = [{ name: `${board.key}-1-work`, sha: "a".repeat(40) }];
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }]);
    await enqueueBackfill(env, [REPO_ID]);

    // A single page bigger than the cap is still read; then the drain stops.
    await drainBackfill(env, OPS_CEILING, 1);
    expect(fake.pullRequests).toEqual(["open page 1 created desc"]);
    expect(await queue()).toEqual([{ id: REPO_ID, attempts: 0, at: expect.any(Number), cursor: "open:2" }]);

    await drainBackfill(env, OPS_CEILING, 1);
    // The page before the resume point is read again (the list may have shifted). It alone spent the cap, so the drain
    // stops there and marks it read: a drain parses one page, never two.
    expect(fake.pullRequests.slice(1)).toEqual(["open page 1 created desc"]);
    expect((await queue())[0]).toMatchObject({ attempts: 0, cursor: "open:2:overlap-read" });

    // The next drain starts at the resume page, without the overlap, and reads it despite the cap.
    await drainBackfill(env, OPS_CEILING, 1);
    expect(fake.pullRequests.slice(2)).toEqual(["open page 2 created desc"]);
    expect(await prNumbers(board)).toEqual([1]);
    expect((await queue())[0]).toMatchObject({ attempts: 0, cursor: "closed:1" });

    await drainBackfill(env, OPS_CEILING, 1);
    expect((await queue())[0]).toMatchObject({ attempts: 0, cursor: "branches:1" });
    await drainBackfill(env, OPS_CEILING, 1);
    expect(await branchNames(board)).toEqual([`${board.key}-1-work`]);
    // The repo finished; only the overlap page was read twice.
    expect(fake.pullRequests.filter((call) => call.startsWith("open"))).toEqual([
      "open page 1 created desc",
      "open page 1 created desc",
      "open page 2 created desc",
    ]);
    expect(await queue()).toEqual([]);
  });

  it("sends a paused repo to the back of the queue, so another due repo runs on the next drain", async () => {
    const SMALL_ID = 102;
    fake.pulls = Array.from({ length: 35 }, (_, index): FakePull => ({
      number: index + 1,
      title: "open",
      state: "open",
      updated: daysAgo(1 + index),
      repo: REPO_NAME,
    }));
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [
      { id: REPO_ID, fullName: REPO_NAME, private: false },
      { id: SMALL_ID, fullName: `${OWNER}/small`, private: false },
    ]);
    await enqueueBackfill(env, [REPO_ID, SMALL_ID]);
    // The big repo was queued first. A one-byte cap allows one list page per drain.
    await env.DB.exec(`UPDATE github_backfill_queue SET queued_at = CASE repo_id WHEN ${REPO_ID} THEN 1 ELSE 2 END`);

    await drainBackfill(env, OPS_CEILING, 1);
    expect(await queue()).toEqual([
      { id: REPO_ID, attempts: 0, at: expect.any(Number), cursor: "open:2" },
      { id: SMALL_ID, attempts: 0, at: 0, cursor: null },
    ]);

    // The big repo paused behind the small one: the small one takes this drain, and the big one waits its turn.
    await drainBackfill(env, OPS_CEILING, 1);
    expect(await queue()).toEqual([
      { id: REPO_ID, attempts: 0, at: expect.any(Number), cursor: "open:2" },
      { id: SMALL_ID, attempts: 0, at: expect.any(Number), cursor: "closed:1" },
    ]);

    // Then they take turns.
    await drainBackfill(env, OPS_CEILING, 1);
    expect(await queue()).toEqual([
      { id: REPO_ID, attempts: 0, at: expect.any(Number), cursor: "open:2:overlap-read" },
      { id: SMALL_ID, attempts: 0, at: expect.any(Number), cursor: "closed:1" },
    ]);
  });

  it("parses only the overlap page in a resumed drain when that page alone reaches the cap, and moves on in the next", async () => {
    const board = await newBoard(1);
    // 75 open PRs, pages of 30, 30 and 15, newest first. Page 2's PRs carry long bodies: page 1 and the start of page 2
    // fit a fresh drain's cap, page 2 alone passes it. The oldest PR, on page 3, names the card.
    fake.pulls = Array.from({ length: 75 }, (_, index): FakePull => ({
      number: index + 1,
      title: index === 0 ? `${board.key}-1 oldest` : "open",
      state: "open",
      updated: daysAgo(1 + index),
      body: index >= 15 && index < 45 ? "x".repeat(2000) : undefined,
      repo: REPO_NAME,
    }));
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }]);
    await enqueueBackfill(env, [REPO_ID]);
    const cap = 20_000;

    await drainBackfill(env, OPS_CEILING, cap);
    expect(fake.pullRequests).toEqual(["open page 1 created desc", "open page 2 created desc"]);
    expect(await queue()).toEqual([{ id: REPO_ID, attempts: 0, at: expect.any(Number), cursor: "open:3" }]);

    // The resumed drain re-reads page 2 and stops: parsing page 3 too would put it past the cap (the CPU limit).
    await drainBackfill(env, OPS_CEILING, cap);
    expect(fake.pullRequests.slice(2)).toEqual(["open page 2 created desc"]);
    expect(await queue()).toEqual([
      { id: REPO_ID, attempts: 0, at: expect.any(Number), cursor: "open:3:overlap-read" },
    ]);

    // The next one starts at page 3, so the repo still finishes.
    await drainBackfill(env, OPS_CEILING, cap);
    expect(fake.pullRequests.slice(3)).toEqual(["open page 3 created desc", "closed page 1 updated desc"]);
    expect(await prNumbers(board)).toEqual([1]);
    expect(await queue()).toEqual([]);
  });

  it("reads every branch when a run resumed from an overlap-read cursor reaches the branch phase", async () => {
    const board = await newBoard(1);
    fake.pulls = [];
    // Uppercase task keys sort before "overlap-read": a PR cursor's `after` leaking into the branch phase skipped them.
    fake.branches = [{ name: `${board.key}-1-login`, sha: "a".repeat(40) }];
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }]);
    await env.DB.exec(
      `INSERT INTO github_backfill_queue(repo_id, queued_at, run_after, attempts, cursor) VALUES (${REPO_ID}, 1, 0, 0, 'open:2:overlap-read')`,
    );

    await drainBackfill(env);
    expect(await branchNames(board)).toEqual([`${board.key}-1-login`]);
    expect(await queue()).toEqual([]);
  });

  it("starts over when the repo is queued again while it waits to resume", async () => {
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }]);
    await env.DB.exec(
      `INSERT INTO github_backfill_queue(repo_id, queued_at, run_after, attempts, cursor) VALUES (${REPO_ID}, 1, 0, 0, 'closed:3')`,
    );
    await enqueueBackfill(env, [REPO_ID]);
    expect((await queue())[0]).toMatchObject({ cursor: null });
  });
});

describe("the drain's time budget (waitUntil is cut off around 30 s)", () => {
  const queue = async () =>
    (await env.DB.prepare("SELECT repo_id AS id, attempts, cursor FROM github_backfill_queue ORDER BY repo_id").all())
      .results;
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("pauses a slow repo before its next list page with a saved cursor, and each drain resumes and moves on", async () => {
    const board = await newBoard(1);
    fake.pulls = Array.from({ length: 35 }, (_, index): FakePull => ({
      number: index + 1,
      title: index === 0 ? `${board.key}-1 oldest` : "open",
      state: "open",
      updated: daysAgo(1 + index),
      repo: REPO_NAME,
    }));
    fake.branches = [{ name: `${board.key}-1-work`, sha: "b".repeat(40) }];
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }]);
    await enqueueBackfill(env, [REPO_ID]);

    // Every PR list page takes 25 s of GitHub's time: more than a drain's whole budget.
    const realNow = Date.now.bind(Date);
    let skew = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    const fakeFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fakeFetch(input, init);
      if (String(input instanceof Request ? input.url : input).includes("/pulls?state=")) skew += 25_000;
      return response;
    }) as typeof fetch;

    await drainBackfill(env);
    expect(fake.pullRequests).toEqual(["open page 1 created desc"]);
    expect(await queue()).toEqual([{ id: REPO_ID, attempts: 0, cursor: "open:2" }]);

    // The page before the resume point is read again; it alone used the time, so the drain stops and marks it read.
    await drainBackfill(env);
    expect(fake.pullRequests.slice(1)).toEqual(["open page 1 created desc"]);
    expect(await queue()).toEqual([{ id: REPO_ID, attempts: 0, cursor: "open:2:overlap-read" }]);

    // The next drain reads the resume page whatever the time, so the drain moves on.
    await drainBackfill(env);
    expect(fake.pullRequests.slice(2)).toEqual(["open page 2 created desc"]);
    expect(await prNumbers(board)).toEqual([1]);
    expect(await queue()).toEqual([{ id: REPO_ID, attempts: 0, cursor: "closed:1" }]);

    await drainBackfill(env);
    expect(await queue()).toEqual([{ id: REPO_ID, attempts: 0, cursor: "branches:1" }]);
    await drainBackfill(env);
    expect(await branchNames(board)).toEqual([`${board.key}-1-work`]);
    expect(await queue()).toEqual([]);
  });

  it("keeps a resumed run's place when its time is up before the overlap page, rather than moving it back one", async () => {
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }]);
    await env.DB.exec(
      `INSERT INTO github_backfill_queue(repo_id, queued_at, run_after, attempts, cursor) VALUES (${REPO_ID}, 1, 0, 0, 'open:2')`,
    );
    // A claim made late in the drain: the time is up by the first list page, the overlap page before the resume point.
    const realNow = Date.now.bind(Date);
    let skew = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    const fakeFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fakeFetch(input, init);
      if (String(input instanceof Request ? input.url : input).includes(`/repositories/${REPO_ID}`)) skew += 25_000;
      return response;
    }) as typeof fetch;

    await drainBackfill(env);
    expect(fake.pullRequests).toEqual([]);
    expect(await queue()).toEqual([{ id: REPO_ID, attempts: 0, cursor: "open:2" }]);
  });
});

describe("the free plan's subrequest cap", () => {
  const queue = async () =>
    (
      await env.DB.prepare(
        "SELECT repo_id AS id, attempts, run_after AS at FROM github_backfill_queue ORDER BY repo_id",
      ).all<{ id: number; attempts: number; at: number }>()
    ).results;

  it("stops the drain like a spent budget, without counting attempts against the repos it did not reach", async () => {
    const SMALL_ID = 102;
    const LAST_ID = 103;
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [
      { id: REPO_ID, fullName: REPO_NAME, private: false },
      { id: SMALL_ID, fullName: `${OWNER}/small`, private: false },
      { id: LAST_ID, fullName: `${OWNER}/last`, private: false },
    ]);
    await enqueueBackfill(env, [REPO_ID, SMALL_ID, LAST_ID]);
    // The small repo runs first and fits; after it, the Workers runtime refuses every further subrequest.
    await env.DB.exec(`UPDATE github_backfill_queue SET queued_at = 1 WHERE repo_id = ${SMALL_ID}`);
    const inner = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (
        url.origin === API &&
        url.pathname.startsWith("/repos/") &&
        !url.pathname.startsWith(`/repos/${OWNER}/small/`)
      ) {
        asked.push(url.pathname);
        throw new Error("Too many subrequests.");
      }
      return inner(input, init);
    }) as typeof fetch;

    await drainBackfill(env);
    // The repo that hit the cap is refunded and due again; the one behind it was never asked for.
    expect(await queue()).toEqual([
      { id: REPO_ID, attempts: 0, at: expect.any(Number) },
      { id: LAST_ID, attempts: 0, at: 0 },
    ]);
    expect((await queue())[0].at).toBeLessThanOrEqual(Date.now());
    expect(asked.every((path) => path.startsWith(`/repos/${REPO_NAME}/`))).toBe(true);
  });
});

describe("a run resumed in its branch phase behind another repo", () => {
  const queue = async () =>
    (
      await env.DB.prepare("SELECT repo_id AS id, attempts, cursor FROM github_backfill_queue ORDER BY repo_id").all<{
        id: number;
        attempts: number;
        cursor: string | null;
      }>()
    ).results;

  // Its branch-name pages are not checked one by one, so they must all fit what the drain has left: 13 calls spent
  // before it plus its token and 30 pages would pass the free plan's 50 outbound calls and waste the run.
  it("waits for a fresh drain, keeping its cursor and its attempt", async () => {
    const BUSY_ID = 102;
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [
      { id: REPO_ID, fullName: REPO_NAME, private: false },
      { id: BUSY_ID, fullName: `${OWNER}/busy`, private: false },
    ]);
    await enqueueBackfill(env, [REPO_ID, BUSY_ID]);
    await env.DB.exec(`UPDATE github_backfill_queue SET queued_at = CASE repo_id WHEN ${BUSY_ID} THEN 1 ELSE 2 END`);
    await env.DB.exec(`UPDATE github_backfill_queue SET cursor = 'branches:1' WHERE repo_id = ${REPO_ID}`);
    fake.pulls = Array.from({ length: 300 }, (_, index): FakePull => ({
      number: index + 1,
      title: "Chore",
      state: "open",
      updated: daysAgo(1),
      repo: `${OWNER}/busy`,
    }));

    await drainBackfill(env);
    expect(await queue()).toEqual([{ id: REPO_ID, attempts: 0, cursor: "branches:1" }]);
    expect(fake.branchLists).toEqual(["page 1"]);

    await drainBackfill(env);
    expect(await queue()).toEqual([]);
  });
});

describe("a repo queued again while its backfill runs", () => {
  const queue = async () =>
    (
      await env.DB.prepare(
        "SELECT repo_id AS id, attempts, run_after AS at FROM github_backfill_queue ORDER BY repo_id",
      ).all<{ id: number; attempts: number; at: number }>()
    ).results;
  const states = async (board: TestBoard) => (await developmentOf(board)).pullRequests.map((pr) => pr.state);

  // The run read PR #7 as open; then #7 merged and its webhook failed, so `repairLater` queued the repo again. Finishing
  // the run must not take that request with it, or the card shows #7 open until something else repairs it.
  it("keeps the row, due as fresh work behind the others, and the next run brings the card up to date", async () => {
    const board = await newBoard(1);
    const OTHER_ID = 102;
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [
      { id: REPO_ID, fullName: REPO_NAME, private: false },
      { id: OTHER_ID, fullName: `${OWNER}/other`, private: false },
    ]);
    await enqueueBackfill(env, [REPO_ID, OTHER_ID]);
    await env.DB.exec(`UPDATE github_backfill_queue SET queued_at = CASE repo_id WHEN ${REPO_ID} THEN 1 ELSE 2 END`);
    fake.pulls = [{ number: 7, title: `${board.key}-1 work`, state: "open", updated: daysAgo(1), repo: REPO_NAME }];
    fake.duringRun = async () => {
      fake.pulls = [
        {
          number: 7,
          title: `${board.key}-1 work`,
          state: "closed",
          updated: daysAgo(0),
          closed: daysAgo(0),
          merged: true,
          repo: REPO_NAME,
        },
      ];
      await enqueueBackfill(env, [REPO_ID]);
      // The repo behind it is rate limited, which ends the drain before it could take the first repo again.
      fake.limit = { retryAfter: 120 };
    };

    await drainBackfill(env);
    expect(await states(board)).toEqual(["open"]);
    // The row is kept as fresh work; the rate limit holds the installation's queued repos, so it waits out Retry-After with the other repo.
    const [kept, other] = await queue();
    expect(kept).toEqual({ id: REPO_ID, attempts: 0, at: other.at });
    expect(other).toMatchObject({ id: OTHER_ID, attempts: 0 });
    expect(other.at).toBeGreaterThan(Date.now() + 110_000);

    fake.limit = null;
    await env.DB.exec("UPDATE github_backfill_queue SET run_after = 0");
    await drainBackfill(env);
    expect(await states(board)).toEqual(["merged"]);
    // A run that nothing queued again deletes its row.
    expect(await queue()).toEqual([]);
  });

  it("keeps its place and hold-off when queued again while it only waits", async () => {
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }]);
    const held = Date.now() + 3_600_000;
    await env.DB.exec(
      `INSERT INTO github_backfill_queue(repo_id, queued_at, run_after, attempts, requested_at) VALUES (${REPO_ID}, 1, ${held}, 2, ${held})`,
    );
    // Two requests in the same millisecond still each move it forward.
    await enqueueBackfill(env, [REPO_ID]);
    await enqueueBackfill(env, [REPO_ID]);
    const row = await env.DB.prepare(
      "SELECT queued_at AS queuedAt, run_after AS at, attempts, requested_at AS requestedAt FROM github_backfill_queue",
    ).all();
    expect(row.results).toEqual([{ queuedAt: 1, at: held, attempts: 2, requestedAt: held + 2 }]);
  });
});

describe("the cap of 100 key-naming pull requests per repo", () => {
  // Version bumps and hashes look like task keys (node-20, SHA-256) but name no board, so they must not use up the cap.
  it("counts only pull requests that name a real board, so a real one after many noisy ones is still loaded", async () => {
    await env.DB.exec("DELETE FROM github_backfill_queue");
    const board = await newBoard(1);
    fake.pulls = [
      ...Array.from({ length: 110 }, (_, index): FakePull => ({
        number: 100 + index,
        title: `Bump node-20 to SHA-${index + 1}`,
        state: "open",
        updated: new Date(Date.now() - (index + 1) * 60_000).toISOString(),
      })),
      { number: 1, title: `${board.key}-1 real work`, state: "open", updated: daysAgo(1) },
    ];
    await install();
    await backfillDone();
    expect(await prNumbers(board)).toEqual([1]);
  });
});

/** A resumed run, the caps and an oversize branch must not lose repair targets or fail the repo. */
describe("a backfill resumed after its lists changed between drains", () => {
  it("still reads a pull request that moved up a page and was updated since the last drain", async () => {
    await env.DB.exec("DELETE FROM github_backfill_queue");
    const board = await newBoard(1);
    // 60 open PRs, two pages of 30, newest created first; #30, first on page 2, names the card.
    fake.pulls = Array.from({ length: 60 }, (_, index): FakePull => ({
      number: index + 1,
      title: index === 29 ? `${board.key}-1 work` : "open",
      state: "open",
      updated: daysAgo(60 - index),
      repo: REPO_NAME,
    }));
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }]);
    await enqueueBackfill(env, [REPO_ID]);
    await drainBackfill(env, OPS_CEILING, 1);
    expect((await env.DB.prepare("SELECT cursor FROM github_backfill_queue").first<{ cursor: string }>())?.cursor).toBe(
      "open:2",
    );

    // Between drains #60 merges (leaving the open list, so #30 moves up to page 1) and #30 gets a comment (its newest update).
    fake.pulls = fake.pulls.map((pull) =>
      pull.number === 60
        ? { ...pull, state: "closed", updated: daysAgo(0), closed: daysAgo(0), merged: true }
        : pull.number === 30
          ? { ...pull, updated: new Date().toISOString() }
          : pull,
    );
    for (let drain = 0; drain < 6; drain++) await drainBackfill(env, OPS_CEILING, 1);
    await backfillDone();
    expect(await prNumbers(board)).toEqual([30]);
  });
});

describe("the caps of 100 key-naming pull requests and branches", () => {
  const connect = async () => {
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }]);
  };
  // A drain makes at most 40 GitHub calls, so a repo with many branches takes a few drains.
  const runBackfill = async () => {
    await enqueueBackfill(env, [REPO_ID]);
    for (
      let drains = 0;
      drains < 10 &&
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM github_backfill_queue").first<{ n: number }>())!.n > 0;
      drains++
    )
      await drainBackfill(env);
    await backfillDone();
  };
  const states = async (board: TestBoard) =>
    (await developmentOf(board)).pullRequests.map((pr) => `${pr.number} ${pr.state}`);

  it("give each list its own cap and never count a routed pull request, so a lost merge behind 100 others is repaired", async () => {
    const board = await newBoard(1);
    await connect();
    fake.pulls = [{ number: 7, title: `${board.key}-1 work`, state: "open", updated: daysAgo(5), repo: REPO_NAME }];
    await runBackfill();
    expect(await states(board)).toEqual(["7 open"]);

    // #7 merged and its webhook was lost; 101 newer key-naming PRs fill each list ahead of it (they name a card that does not exist).
    const many = (state: "open" | "closed", from: number) =>
      Array.from({ length: 101 }, (_, index): FakePull => ({
        number: from + index,
        title: `${board.key}-2 other`,
        state,
        updated: new Date(Date.now() - (index + 1) * 60_000).toISOString(),
        ...(state === "closed" ? { closed: daysAgo(0) } : {}),
        repo: REPO_NAME,
      }));
    fake.pulls = [
      ...many("open", 1000),
      ...many("closed", 2000),
      {
        number: 7,
        title: `${board.key}-1 work`,
        state: "closed",
        updated: daysAgo(1),
        closed: daysAgo(1),
        merged: true,
        repo: REPO_NAME,
      },
    ];
    await runBackfill();
    expect(await states(board)).toEqual(["7 merged"]);
  });

  it("reads the boards and the routes once per run, not again for each pull request", async () => {
    const board = await newBoard(1);
    await connect();
    fake.pulls = [{ number: 8, title: `${board.key}-1 first`, state: "open", updated: daysAgo(4), repo: REPO_NAME }];
    await runBackfill();
    // #8 lost its key since: only the run's one routes read can find it now.
    fake.pulls = [
      { number: 7, title: `${board.key}-1 work`, state: "open", updated: daysAgo(1), repo: REPO_NAME },
      {
        number: 8,
        title: "no key",
        state: "closed",
        updated: daysAgo(2),
        closed: daysAgo(2),
        merged: true,
        repo: REPO_NAME,
      },
      { number: 9, title: `${board.key}-1 more`, state: "open", updated: daysAgo(3), repo: REPO_NAME },
    ];
    const prepare = vi.spyOn(env.DB, "prepare");
    try {
      await runBackfill();
      const sql = prepare.mock.calls.map(([query]) => query);
      expect(sql.filter((query) => query.includes("board_key IN") || query.includes("r.pr_number = ?"))).toEqual([]);
    } finally {
      prepare.mockRestore();
    }
    expect(await states(board)).toEqual(["7 open", "8 merged", "9 open"]);
  });

  it("read a routed branch whose delete webhook was lost ahead of 100 key-named ones", async () => {
    const board = await newBoard(1);
    await connect();
    const gone = `${board.key.toLowerCase()}-1-zz-gone`;
    fake.branches = [{ name: gone, sha: "1".repeat(40) }];
    expect(
      (await deliver("create", { ref: gone, ref_type: "branch", repository: repo(REPO_ID, REPO_NAME) })).status,
    ).toBe(200);
    expect(await branchNames(board)).toEqual([gone]);

    fake.branches = Array.from({ length: 101 }, (_, index) => ({
      name: `${board.key}-2-b${String(index).padStart(3, "0")}`,
      sha: "2".repeat(40),
    }));
    await runBackfill();
    expect(fake.branchReads).toContain(gone);
    expect(await branchNames(board)).toEqual([]);
  });

  it("read every branch once across drains under the free plan's 50 subrequests, so a repo with many keyed branches and stale routes finishes", async () => {
    const board = await newBoard(1);
    await connect();
    // 60 keyed branches and 30 routes GitHub no longer lists (archived cards keep theirs): 90 reads, far past one drain's 50 subrequests.
    fake.branches = Array.from({ length: 60 }, (_, index) => ({
      name: `${board.key}-1-b${String(index).padStart(2, "0")}`,
      sha: "3".repeat(40),
    }));
    await env.DB.batch(
      Array.from({ length: 30 }, (_, index) =>
        env.DB.prepare("INSERT INTO github_branch_routes (repo_id, branch_name, board_id) VALUES (?, ?, ?)").bind(
          REPO_ID,
          `stale-${index}`,
          board.id,
        ),
      ),
    );
    // The Workers runtime refuses an invocation's 51st outbound subrequest.
    const inner = globalThis.fetch;
    let outbound = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === API && ++outbound > 50) throw new Error("Too many subrequests.");
      return inner(input, init);
    }) as typeof fetch;
    await enqueueBackfill(env, [REPO_ID]);
    let drains = 0;
    while (
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM github_backfill_queue").first<{ n: number }>())!.n > 0 &&
      drains < 10
    ) {
      outbound = 0;
      await drainBackfill(env);
      drains++;
      // Pausing is not a failure: the repo is never held or charged an attempt.
      expect(
        (await env.DB.prepare("SELECT attempts FROM github_backfill_queue").first<{ attempts: number }>())?.attempts ??
          0,
      ).toBe(0);
    }
    expect(drains).toBeGreaterThan(1);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM github_backfill_queue").first<{ n: number }>())!.n).toBe(0);
    // Storage is shared between tests, so earlier tests' routes are read too; each name is read once.
    expect(new Set(fake.branchReads).size).toBe(fake.branchReads.length);
    expect(fake.branchReads).toEqual(
      expect.arrayContaining([
        ...fake.branches.map((branch) => branch.name),
        ...Array.from({ length: 30 }, (_, index) => `stale-${index}`),
      ]),
    );
    expect((await branchNames(board)).length).toBeGreaterThan(0);
  });

  // A drain a webhook delivery starts shares its invocation: the calls the delivery made count toward the same 50.
  it("counts the GitHub calls its invocation made before it, so a webhook's drain stays under 50 too", async () => {
    const board = await newBoard(1);
    await connect();
    fake.branches = Array.from({ length: 60 }, (_, index) => ({
      name: `${board.key}-1-w${String(index).padStart(2, "0")}`,
      sha: "4".repeat(40),
    }));
    const inner = globalThis.fetch;
    const BEFORE = 30;
    let outbound = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === API && ++outbound > 50) throw new Error("Too many subrequests.");
      return inner(input, init);
    }) as typeof fetch;
    await enqueueBackfill(env, [REPO_ID]);
    const attempts = async () =>
      (await env.DB.prepare("SELECT attempts FROM github_backfill_queue").first<{ attempts: number }>())?.attempts ?? 0;

    // Too few calls left for even the token and the repo read: no GitHub call, and the repo waits untouched.
    outbound = 0;
    await drainBackfill(env, OPS_CEILING, undefined, 38);
    expect(outbound).toBe(0);
    expect(await env.DB.prepare("SELECT attempts, run_after AS at FROM github_backfill_queue").first()).toEqual({
      attempts: 0,
      at: 0,
    });

    // Drains that share an invocation never pass 50 or charge an attempt. A resumed branch phase needs its 30 name pages
    // to fit, so it waits for a drain with its own invocation (the cron's), which finishes the repo.
    const queued = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM github_backfill_queue").first<{ n: number }>())!.n;
    for (let drain = 0; drain < 3; drain++) {
      outbound = BEFORE;
      await drainBackfill(env, OPS_CEILING, undefined, BEFORE);
      expect(outbound).toBeLessThanOrEqual(50);
      expect(outbound).toBeGreaterThan(BEFORE);
      expect(await attempts()).toBe(0);
    }
    for (let drains = 0; drains < 10 && (await queued()) > 0; drains++) {
      outbound = 0;
      await drainBackfill(env);
      expect(await attempts()).toBe(0);
    }
    expect(await queued()).toBe(0);
    expect(fake.branchReads).toEqual(expect.arrayContaining(fake.branches.map((branch) => branch.name)));
  });
});

describe("the backfill's installation token", () => {
  // A stale name (the repo was renamed and another repo took the name) must not list that other repo's PRs under this repo's id.
  it("reads only the claimed repo", async () => {
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }], [REPO_ID]);
    const inner = globalThis.fetch;
    const mints: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith("/access_tokens")) mints.push(JSON.parse(String(init?.body)));
      return inner(input, init);
    }) as typeof fetch;
    // Routes left by earlier tests (storage is shared) can take more than one drain.
    for (
      let drains = 0;
      drains < 10 &&
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM github_backfill_queue").first<{ n: number }>())!.n > 0;
      drains++
    )
      await drainBackfill(env);
    await backfillDone();
    expect(mints.length).toBeGreaterThan(0);
    expect(mints.every((mint) => JSON.stringify(mint) === JSON.stringify({ repository_ids: [REPO_ID] }))).toBe(true);
  });
});

describe("a branch whose link is too long for the board", () => {
  // 230 CJK characters fit the 255-character name, but each percent-encodes to 9 characters: the link passes 2048.
  it("is skipped, so the rest of the repo's backfill and its webhooks still land", async () => {
    await env.DB.exec("DELETE FROM github_backfill_queue");
    const board = await newBoard(1);
    const long = `${board.key}-1-${"漢".repeat(230)}`;
    const fits = `${board.key}-1-fits`;
    fake.branches = [
      { name: long, sha: "a".repeat(40) },
      { name: fits, sha: "b".repeat(40) },
    ];
    await connectRepos(env, 7, [{ id: REPO_ID, fullName: REPO_NAME, private: false }]);
    await enqueueBackfill(env, [REPO_ID]);
    await drainBackfill(env);
    await backfillDone();
    expect(await branchNames(board)).toEqual([fits]);
    expect(fake.branchReads).toContain(long);

    expect((await deliver("push", { ref: `refs/heads/${long}`, repository: repo(REPO_ID, REPO_NAME) })).status).toBe(
      200,
    );
    expect(await branchNames(board)).toEqual([fits]);
  });
});
