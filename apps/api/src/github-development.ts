import { DEVELOPMENT_TEXT_MAX, type CardDevelopment, type DevelopmentPullRequest } from "@foxban/shared";
import { z } from "zod";
import { boardClient } from "./board-client";
import type { PullRequestWrite } from "./development-info";
import { GitHubApiError, InstallationTokenError, PullRequestFieldsSchema, createInstallationToken, getPullRequestPayload, pullRequestState, type PullRequestFields } from "./github";
import { loadInstanceGitHubApp } from "./github-app";
import { routedBoardIds } from "./github-pr-routes";
import { findConnectedRepo, readLiveRepo } from "./github-repos";
import { extractBoardKeys, extractTaskKeys } from "./task-keys";

/**
 * A `pull_request` event, down to the fields development info reads. `updated_at`
 * is on the pull request object itself (GitHub's PR schema), and every action
 * (opened, edited, closed, labeled, ...) carries the whole object, so one rule
 * covers them all. `merged` is only on the full object; `merged_at` backs it up.
 */
const PullRequestEventSchema = z.object({
  repository: z.object({ id: z.number().int(), full_name: z.string().min(1) }),
  pull_request: PullRequestFieldsSchema.extend({
    body: z.string().nullish(),
    head: z.object({ ref: z.string(), repo: z.object({ id: z.number().int() }).nullish() }),
  }),
});

/** GitHub text cut to `DEVELOPMENT_TEXT_MAX` UTF-16 units for storing, without half of a character cut at the end (an emoji's lone high surrogate). */
export function cutDevelopmentText(text: string): string {
  const cut = text.slice(0, DEVELOPMENT_TEXT_MAX);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** A pull request in the shape development info stores, from the fields GitHub's event and its REST answers carry. */
export function toDevelopmentPullRequest(repo: { id: number; fullName: string }, pr: PullRequestFields): DevelopmentPullRequest {
  return {
    repositoryId: repo.id,
    repository: repo.fullName,
    number: pr.number,
    title: cutDevelopmentText(pr.title),
    state: pullRequestState(pr),
    url: pr.html_url,
    updatedAt: pr.updated_at,
  };
}

/** The boards that carry any of these board keys, as `{id, boardKey}` rows. */
async function boardsByKey(env: Env, boardKeys: string[]): Promise<Array<{ id: string; boardKey: string }>> {
  if (boardKeys.length === 0) return [];
  const { results } = await env.DB.prepare("SELECT id, board_key AS boardKey FROM boards WHERE board_key IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify([...new Set(boardKeys)]))
    .all<{ id: string; boardKey: string }>();
  return results;
}

/** Of these boards (from `boardsByKey`), the ones a task key names, with the task numbers named for each. */
export function namedBoards(boards: Array<{ id: string; boardKey: string }>, keys: ReturnType<typeof extractTaskKeys>): Map<string, number[]> {
  const named = new Map<string, number[]>();
  for (const { id, boardKey } of boards) {
    named.set(id, keys.filter((key) => key.boardKey === boardKey).map((key) => key.taskNumber));
  }
  return named;
}

/** Every board that has a key, as `{id, boardKey}` rows: one read for a whole backfill run instead of one per item. */
export async function keyedBoards(env: Env): Promise<Array<{ id: string; boardKey: string }>> {
  const { results } = await env.DB.prepare("SELECT id, board_key AS boardKey FROM boards WHERE board_key IS NOT NULL").all<{ id: string; boardKey: string }>();
  return results;
}

/**
 * The boards whose key the texts name, with the task numbers named for each. Every board key in the texts is looked
 * up first and only keys of real boards count toward `MAX_TASK_KEYS`, so key-shaped noise (UTF-8, SHA-256, node-20)
 * cannot crowd a real key out.
 */
export async function boardsNamedIn(env: Env, texts: ReadonlyArray<string | null | undefined>): Promise<Map<string, number[]>> {
  return boardsNamedAmong(await boardsByKey(env, extractBoardKeys(texts)), texts);
}

/** `boardsNamedIn` over boards already read (any superset of the ones the texts name, such as `keyedBoards`), with no D1 read. */
function boardsNamedAmong(boards: Array<{ id: string; boardKey: string }>, texts: ReadonlyArray<string | null | undefined>): Map<string, number[]> {
  const inTexts = new Set(extractBoardKeys(texts));
  const known = boards.filter((board) => inTexts.has(board.boardKey));
  const keys = extractTaskKeys(texts, new Set(known.map((board) => board.boardKey)));
  // Only the boards the capped keys name: a board past the cap gets no write.
  return namedBoards(known.filter((board) => keys.some((key) => key.boardKey === board.boardKey)), keys);
}

/**
 * Routes a pull request event from a connected repo (the caller has checked that) to
 * the boards that hold it. A board is told when the PR's branch, title or body names
 * one of its task keys (matched by board key, so unknown keys fall away) and the PR's
 * head is in the connected repo itself (a fork's, or one whose head repo is gone, is
 * stranger-written text and links nothing by key, ADR 0088), or when it
 * already links the PR through the routing table. Each board links and updates only
 * its own cards. Returns whether any card changed. A caller that budgets subrequests
 * passes `budget`, which gets what this cost: two D1 reads and one call per board.
 * A caller that already read the keyed boards and the repo's routes (the backfill)
 * passes them as `preloaded`, and the two reads are skipped (and not counted).
 */
export async function handlePullRequestEvent(
  env: Env,
  payload: unknown,
  budget?: { ops: number },
  preloaded?: { boards: Array<{ id: string; boardKey: string }>; routes: ReadonlyMap<number, readonly string[]> },
): Promise<boolean> {
  const { repository, pull_request: pr } = PullRequestEventSchema.parse(payload);
  const pullRequest = toDevelopmentPullRequest({ id: repository.id, fullName: repository.full_name }, pr);

  const texts = [pr.head.ref, pr.title, pr.body];
  const boards =
    pr.head.repo?.id !== repository.id ? new Map<string, number[]>()
    : preloaded ? boardsNamedAmong(preloaded.boards, texts)
    : await boardsNamedIn(env, texts);
  const routed = preloaded ? (preloaded.routes.get(pr.number) ?? []) : await routedBoardIds(env, repository.id, pr.number);
  for (const boardId of routed) {
    if (!boards.has(boardId)) boards.set(boardId, []);
  }
  if (budget) budget.ops += (preloaded ? 0 : 2) + boards.size;

  const results = await Promise.all(
    [...boards].map(([boardId, taskNumbers]) => boardClient(env, boardId).writePullRequest({ pullRequest, taskNumbers } satisfies PullRequestWrite)),
  );
  return results.some(Boolean);
}

/** A pull request as GitHub's REST API returns it: the fields a manual link stores, plus the repo its base proves. */
const PullRequestReadSchema = PullRequestFieldsSchema.extend({
  base: z.object({ repo: z.object({ id: z.number().int().positive() }) }),
});

/**
 * Reads a pull request of a connected repo from GitHub, in the shape development info
 * stores. Null when the instance has no App. Throws `GitHubApiError` when GitHub
 * refuses or answers with something that is not a pull request of that number.
 */
export async function readPullRequest(
  env: Env,
  repo: { id: number; fullName: string; installationId: number },
  number: number,
  pastedName: string | null,
): Promise<{ pullRequest: DevelopmentPullRequest; baseRepositoryId: number } | "wrong_repository" | null> {
  const read = await liveRepoRead(env, repo);
  if (read === null) return null;
  // A pasted URL must name the repo where it lives now, checked before the pull request is read: a stale stored name may
  // belong to another repo, and a URL of an unconnected repo that fell back to the picked one names that repo's other number.
  if (pastedName !== null && read.repo.fullName.toLowerCase() !== pastedName.toLowerCase()) return "wrong_repository";
  return fetchPullRequest(env, read.repo, read.token, number);
}

/**
 * A token that reads this one connected repo, and the repo under its current name, read by id (ADR 0106): the token
 * still reads any public repo, so a stale stored name (renamed, and a public repo took the name) would read another
 * repo's pull request. A changed name is saved. Null when the instance has no App.
 */
async function liveRepoRead(
  env: Env,
  repo: { id: number; fullName: string; installationId: number },
): Promise<{ token: string; repo: { id: number; fullName: string } } | null> {
  const app = await loadInstanceGitHubApp(env);
  if (!app) return null;
  const token = await createInstallationToken(env.GITHUB_API_BASE, app.appId, app.privateKey, repo.installationId, [repo.id]);
  const live = await readLiveRepo(env, token, repo.id, repo.fullName);
  return { token, repo: { id: repo.id, fullName: live.fullName } };
}

/** The pull request read with a token already minted and the repo's live name, so a refusal here is GitHub's answer about the pull request itself. */
async function fetchPullRequest(
  env: Env,
  repo: { id: number; fullName: string },
  token: string,
  number: number,
): Promise<{ pullRequest: DevelopmentPullRequest; baseRepositoryId: number }> {
  const [owner = "", name = ""] = repo.fullName.split("/");
  const parsed = PullRequestReadSchema.safeParse(await getPullRequestPayload(env.GITHUB_API_BASE, token, owner, name, number));
  if (!parsed.success || parsed.data.number !== number) throw new GitHubApiError(502, "malformed pull request response from GitHub");
  return { baseRepositoryId: parsed.data.base.repo.id, pullRequest: toDevelopmentPullRequest(repo, parsed.data) };
}

/**
 * GitHub's answer that a connected repo can never be read again: the installation no longer holds it (token 422), or
 * the repo is gone (read by id 404). A token 404 is kept: the stored installation id may be stale (a reinstall whose
 * webhook has not landed), and the repo may still be readable under the new one.
 */
function repoGone(error: unknown): boolean {
  if (error instanceof InstallationTokenError) return error.status === 422;
  return error instanceof GitHubApiError && error.status === 404;
}

/**
 * Pull requests an old per-board integration linked by hand (ADR 0041 section 6) are
 * read from GitHub and written back as ordinary links, once their repo is connected:
 * the write goes through the same path as a webhook, naming the card by its task number.
 * The repo is read by id first, so a renamed repo's links are read at its new name, not dropped as missing.
 * Best effort: one that cannot be read now (GitHub down, rate limited) is tried again on
 * the next read. One GitHub says can never be adopted (no such pull request, 404 or 422,
 * one whose base is another repo, or one whose repo is gone, `repoGone`) is dropped from
 * the board, so opening the card stops asking GitHub. A card holds at most one such link
 * (`card_github_pull_requests` is keyed by card), so a read costs at most three GitHub calls.
 */
async function adoptLegacyLinks(
  env: Env,
  boardId: string,
  cardId: string,
  legacy: Array<{ repositoryId: number; number: number; taskNumber: number; connected: NonNullable<Awaited<ReturnType<typeof findConnectedRepo>>> }>,
): Promise<boolean> {
  const board = boardClient(env, boardId);
  const results = await Promise.all(
    legacy.map(async ({ repositoryId, number, taskNumber, connected }) => {
      try {
        const live = await liveRepoRead(env, connected).catch((error: unknown) => {
          if (repoGone(error)) return "gone" as const;
          throw error;
        });
        if (!live) return false;
        const read =
          live !== "gone" &&
          (await fetchPullRequest(env, live.repo, live.token, number).catch((error: unknown) => {
            if (error instanceof GitHubApiError && (error.status === 404 || error.status === 422)) return null;
            throw error;
          }));
        if (!read || read.baseRepositoryId !== repositoryId) {
          await board.dropLegacyPullRequest(cardId, { repositoryId, number });
          return false;
        }
        return await board.writePullRequest({ pullRequest: read.pullRequest, taskNumbers: [taskNumber] } satisfies PullRequestWrite);
      } catch (error) {
        console.warn("[github-development] could not adopt an old pull request link:", error instanceof Error ? error.message : error);
        return false;
      }
    }),
  );
  return results.some(Boolean);
}

/**
 * A card's development info, or null when the card is missing or archived. Old links are adopted only when `mayAdopt`
 * allows it (the caller's GitHub rate limit), asked only for a card that has one; otherwise the stored links are read
 * as they are and adoption waits for a later read.
 */
export async function readCardDevelopment(
  env: Env,
  boardId: string,
  cardId: string,
  mayAdopt: () => Promise<boolean>,
): Promise<CardDevelopment | null> {
  const board = boardClient(env, boardId);
  let read = await board.cardDevelopment(cardId);
  if (read && read.legacy.length > 0) {
    // A link whose repo is not connected waits with no GitHub call, so it spends none of the limit.
    const adoptable = [];
    for (const link of read.legacy) {
      const connected = await findConnectedRepo(env, { id: link.repositoryId }).catch((error: unknown) => {
        console.warn("[github-development] could not look up an old link's repo:", error instanceof Error ? error.message : error);
        return null;
      });
      if (connected) adoptable.push({ ...link, connected });
    }
    if (adoptable.length > 0 && (await mayAdopt()) && (await adoptLegacyLinks(env, boardId, cardId, adoptable))) read = await board.cardDevelopment(cardId);
  }
  return read && { pullRequests: read.pullRequests, branches: read.branches };
}
