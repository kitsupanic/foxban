import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OPS_CEILING, drainBackfill } from "../src/github-backfill";
import { connectRepos } from "../src/github-repos";
import { API, OWNER, installApp, useFakeGitHub } from "./github-test-kit";

/**
 * Audit 31: a PR list resumed at a page it reads unchecked (an `overlap-read` cursor, or page 1 of a list) parsed that
 * page whatever the repo's place in the drain, so a repo claimed after others could parse a big page on top of theirs,
 * past the drain's byte budget. Only a repo claimed first in a fresh drain reads it; one claimed later waits, keeping its
 * cursor, attempts and place in the queue, and runs first in the next drain.
 */
useFakeGitHub();
beforeEach(installApp);

const BIG_ID = 101;
const BIG_NAME = `${OWNER}/api`;
const SMALL_ID = 102;
const SMALL_NAME = `${OWNER}/small`;

/** Every PR list call, as `repo state page`. The big repo has 35 open PRs (pages of 30); the small one none. */
const fake = { pullRequests: [] as string[] };

let kitFetch: typeof fetch;
beforeEach(() => {
  fake.pullRequests = [];
  kitFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const match = url.origin === API && url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/(pulls|branches)(?:\/(.+))?$/);
    if (!match) return kitFetch(input, init);
    const [, full, kind, name] = match;
    const page = Number(url.searchParams.get("page") ?? "1");
    const perPage = Number(url.searchParams.get("per_page") ?? "30");
    if (kind === "pulls") {
      const state = url.searchParams.get("state");
      fake.pullRequests.push(`${full} ${state} ${page}`);
      const count = full === BIG_NAME && state === "open" ? 35 : 0;
      return Response.json(
        Array.from({ length: count }, (_, index) => ({
          number: index + 1,
          title: "open",
          body: null,
          state: "open",
          draft: false,
          merged_at: null,
          closed_at: null,
          html_url: `https://github.example/${full}/pull/${index + 1}`,
          updated_at: new Date(Date.now() - index * 1000).toISOString(),
          head: { ref: "topic", repo: { id: BIG_ID } },
        })).slice((page - 1) * perPage, page * perPage),
      );
    }
    if (!name) return Response.json([]);
    return Response.json({ message: "Branch not found" }, { status: 404 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = kitFetch;
});

const queue = async () => (await env.DB.prepare("SELECT repo_id AS id, attempts, cursor FROM github_backfill_queue ORDER BY repo_id").all()).results;

async function queueBoth(bigCursor: string) {
  await env.DB.exec("DELETE FROM github_backfill_queue");
  await connectRepos(env, 7, [
    { id: BIG_ID, fullName: BIG_NAME, private: false },
    { id: SMALL_ID, fullName: SMALL_NAME, private: false },
  ]);
  // The small repo is claimed first; the big one waits behind it at a page it would read unchecked.
  await env.DB.exec(
    `INSERT INTO github_backfill_queue(repo_id, queued_at, run_after, attempts, cursor) VALUES (${SMALL_ID}, 1, 0, 0, NULL), (${BIG_ID}, 2, 0, 0, '${bigCursor}')`,
  );
}

describe("a resumed PR list's unchecked page (audit 31)", () => {
  for (const cursor of ["open:2:overlap-read", "open:1"]) {
    it(`is not read by a repo claimed after another (${cursor}), which runs first in the next drain`, async () => {
      await queueBoth(cursor);
      const page = cursor.split(":")[1];

      await drainBackfill(env);
      // The small repo ran; the big one asked GitHub for nothing and kept its cursor, attempts and place.
      expect(fake.pullRequests.filter((call) => call.startsWith(BIG_NAME))).toEqual([]);
      expect(await queue()).toEqual([{ id: BIG_ID, attempts: 0, cursor }]);

      // A fresh drain claims it first, so it reads its resume page even past a one-byte cap.
      fake.pullRequests = [];
      await drainBackfill(env, OPS_CEILING, 1);
      expect(fake.pullRequests).toEqual([`${BIG_NAME} open ${page}`]);
      expect((await queue())[0]).toMatchObject({ id: BIG_ID, attempts: 0 });
      expect((await queue())[0]!.cursor).not.toBe(cursor);
    });
  }

  it("is still read by a resumed repo claimed first", async () => {
    await env.DB.exec("DELETE FROM github_backfill_queue");
    await connectRepos(env, 7, [{ id: BIG_ID, fullName: BIG_NAME, private: false }]);
    await env.DB.exec(`INSERT INTO github_backfill_queue(repo_id, queued_at, run_after, attempts, cursor) VALUES (${BIG_ID}, 1, 0, 0, 'open:2:overlap-read')`);

    await drainBackfill(env, OPS_CEILING, 1);
    expect(fake.pullRequests).toEqual([`${BIG_NAME} open 2`]);
    expect(await queue()).toEqual([{ id: BIG_ID, attempts: 0, cursor: "closed:1" }]);
  });
});
