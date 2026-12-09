import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  APP_NAME,
  ATTACHMENT_POLICY,
  BoardColorSchema,
  BoardAccessModeSchema,
  BoardIconSchema,
  Identifier,
  attachmentMaxBytes,
  isPreviewableImageContentType,
  REALTIME_PROTOCOL_VERSION,
  normalizeAttachmentContentType,
} from "@foxban/shared";
import {
  boardExists,
  isAdminEmail,
  appOrigin,
  rateLimitLookup,
  requireAuth,
  requireMember,
  requireRepositoryAccess,
  GUESTS_CANNOT_USE_REPOSITORIES,
  findAccessibleBoard,
  findAccessibleBoardByKey,
  SESSION_USER_COLS,
  toAuthUser,
  toSessionUser,
  BOARD_SELECT_COLS,
  recheckSessionAfterUpgrade,
  requestSessionHash,
  revokeRealtimeSessions,
  sweepExpiredSessions,
  boardManageSql,
  boardMemberIdsSql,
  boardOpenSql,
  toBoardRow,
  underAccessChangeLimit,
  underAccountLimit,
  underAuthLimit,
  type AppEnv,
  type BoardRow,
  type RawBoardRecord,
  type SessionUser,
  type SessionUserRow,
  pruneLoginFailures,
} from "./auth";
import { GITHUB_WEBHOOK_PATH, loadInstanceGitHubApp } from "./github-app";
import { OPS_CEILING, drainBackfill } from "./github-backfill";
import { readPullRequest, toDevelopmentPullRequest } from "./github-development";
import { findConnectedRepo, listConnectedRepos, readLiveRepo } from "./github-repos";
import { handleGitHubWebhook } from "./github-webhook";
import {
  ATTACHMENT_ID,
  ATTACHMENT_TRANSFER_ID,
  attachmentObjectKey,
  parseAttachmentObjectKey,
  userAvatarObjectKey,
  parseAvatarObjectKey,
} from "./attachment-lifecycle";
import {
  INTERNAL_IS_ADMIN_HEADER,
  INTERNAL_SESSION_HASH_HEADER,
  INTERNAL_TIMEZONE_HEADER,
  INTERNAL_USER_ID_HEADER,
  upgradeHeaders,
} from "./internal-headers";
import { BoardRetryError, boardClient } from "./board-client";
import { boardDestination, boardSource, run as runCardTransfer } from "./card-transfer";
import type { WriteBackCard } from "./board-api";
import {
  createBranchRef,
  createInstallationToken,
  createPullRequest,
  getBranchHead,
  getPullRequestForBranch,
  parsePullRequestReference,
  GitHubApiError,
  InstallationTokenError,
  type PullRequestFields,
} from "./github";
import { writeBranch } from "./github-branches";
import { handleMcpRequest } from "./mcp";
import { BoardKeySchema } from "./mcp-contract";
import { agentCredentialsRouter, pruneAgentCredentials } from "./agent-credentials";
import { readBoundedBody } from "./bounded-body";
import {
  ACCESS_CHANGE_ABORT,
  ACCESS_CONFLICT,
  accessChangesRouter,
  answerAttempt,
  recoverAccessChanges,
  resolveAccessChangeAttempt,
  runAccessChange,
  AccessChangeConflict,
  OperationIdSchema,
} from "./access-changes";
import { BOARD_LIMIT, CREATED_BOARD_CAP, CREATE_RETRY_MS, workspacesRouter } from "./workspaces";
import { adminRouter } from "./admin-routes";
import { authRouter, NameSchema, passwordRequired } from "./auth-routes";
const BoardCreateSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  key: BoardKeySchema,
  icon: BoardIconSchema.default("square-kanban"),
  color: BoardColorSchema.default("amber"),
  workspaceId: z.string().min(1).max(64),
  accessMode: BoardAccessModeSchema.optional(),
});
/** Only what the user changed: a field left out keeps what a peer may have just saved. */
const BoardUpdateSchema = z.strictObject({
  name: z.string().trim().min(1).max(200).optional(),
  key: BoardKeySchema.optional(),
  icon: BoardIconSchema.optional(),
  color: BoardColorSchema.optional(),
});
const BoardMoveSchema = z.strictObject({
  destinationWorkspaceId: z.string().min(1).max(64),
  expectedWorkspaceId: z.string().min(1).max(64),
  expectedAccessVersion: z.number().int().nonnegative(),
  operationId: OperationIdSchema,
});
const MemberSchema = z.object({ userId: z.string().trim().min(1).max(128), operationId: OperationIdSchema.optional() });
const TransferCardSchema = z.strictObject({
  transferId: z.string().trim().regex(ATTACHMENT_TRANSFER_ID),
  destinationBoardId: z.string().trim().min(1).max(64),
  destinationColumnId: z.string().trim().min(1).max(64),
});

function isValidIanaTimezone(timeZone: string): boolean {
  try {
    Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

const TimezoneSchema = z
  .string()
  .trim()
  .max(100)
  .refine(isValidIanaTimezone, { message: "invalid IANA timezone" })
  .nullable();

/** PATCH /me updates display name, timezone, and/or disconnects GitHub; the GitHub login is set by OAuth alone. */
const ProfileSchema = z
  .object({
    name: NameSchema.optional(),
    githubLogin: z.null().optional(),
    timezone: TimezoneSchema.optional(),
  })
  .refine((data) => data.name !== undefined || data.githubLogin !== undefined || data.timezone !== undefined, {
    message: "at least one field is required",
  });

/** Where the sweep resumes: the last R2 key it fully handled (`maintenance_state`), kept only while a run stopped short. */
const RECONCILE_RESUME_KEY = "attachment_reconcile_after";
/**
 * D1 queries the sweep's walk may make: the free plan allows 50 per invocation, and past them every query throws,
 * so the mark could not be saved and the next night would walk the same keys. The mark's save and the lease sweep
 * after the walk take two more. An orphaned avatar costs two; boards are reconciled by their DOs, not D1.
 */
const RECONCILE_D1_CAP = 40;
/**
 * R2 keys one sweep run may walk: five list pages. Listing waits on I/O, but each key is parsed and sorted into its
 * board's batch on the CPU, and the free plan allows 10 ms of it. Unbounded, a bucket with tens of thousands of
 * objects could be cut off at the CPU limit before the mark is saved, and every night would walk the same keys again.
 */
const RECONCILE_KEY_CAP = 5_000;

/**
 * Safety-net GC for historical objects and any future blob that exists without
 * an attachment row or a live provisional lease. Each board's DO makes the
 * keep/delete decision; the global Worker only enumerates R2 keys.
 *
 * Subrequests are counted (rough worst case per object, like `drainBackfill`) and the run stops
 * before `ceiling`, before its D1 queries pass `d1Cap`, or once it has walked `keyCap` keys; it saves the last key it
 * handled and the next run lists from after it. A run that reaches the end of the bucket clears the key.
 */
export async function reconcileAttachmentObjects(
  env: Env,
  ceiling = OPS_CEILING,
  d1Cap = RECONCILE_D1_CAP,
  keyCap = RECONCILE_KEY_CAP,
): Promise<void> {
  const failures = new Set<string>();
  const saved = await env.DB.prepare("SELECT value FROM maintenance_state WHERE key = ?")
    .bind(RECONCILE_RESUME_KEY)
    .first<{ value: string }>();
  let ops = 1;
  let d1 = 1;
  let walked = 0;
  let lastKey = saved?.value;
  let outOfBudget = false;
  // Read once per run, not per page: each candidate is rechecked against D1 before its delete anyway.
  let activeAvatars: { map: Map<string, string>; leases: Set<string> } | null = null;
  let cursor: string | undefined;
  do {
    const listed = await env.ATTACHMENTS.list(
      cursor !== undefined ? { cursor } : lastKey !== undefined ? { startAfter: lastKey } : undefined,
    );
    ops += 1;
    const attachmentItemsByBoard = new Map<string, { key: string; attachmentId: string }[]>();
    const avatarKeysToCheck: { key: string; userId: string; version: string }[] = [];

    for (const object of listed.objects) {
      if (walked >= keyCap) {
        outOfBudget = true;
        break;
      }
      const avatar = object.key.startsWith("avatars/") ? parseAvatarObjectKey(object.key) : null;
      const attachment = object.key.startsWith("avatars/") ? null : parseAttachmentObjectKey(object.key);
      if (avatar !== null && activeAvatars === null) {
        // The first avatar reads the user tables, two D1 queries, once for the run.
        if (ops + 2 > ceiling || d1 + 2 > d1Cap) {
          outOfBudget = true;
          break;
        }
        ops += 2;
        d1 += 2;
        const { results: activeUsers } = await env.DB.prepare(
          "SELECT id, avatar_version AS avatarVersion FROM users WHERE avatar_version IS NOT NULL",
        ).all<{ id: string; avatarVersion: string }>();
        const { results: activeLeases } = await env.DB.prepare(
          "SELECT user_id AS userId, version FROM avatar_leases WHERE expires_at > ?",
        )
          .bind(Date.now())
          .all<{ userId: string; version: string }>();
        activeAvatars = {
          map: new Map(activeUsers.map((row) => [row.id, row.avatarVersion])),
          leases: new Set(activeLeases.map((l) => `${l.userId}:${l.version}`)),
        };
      }
      // An avatar that is current or leased is skipped and costs nothing more.
      const orphan =
        avatar !== null &&
        activeAvatars !== null &&
        activeAvatars.map.get(avatar.userId) !== avatar.avatarVersion &&
        !activeAvatars.leases.has(`${avatar.userId}:${avatar.avatarVersion}`);
      // Worst case per object: an orphaned avatar is two D1 calls and an R2 delete; an attachment costs its board's one call.
      const cost = orphan ? 3 : attachment && !attachmentItemsByBoard.has(attachment.boardId) ? 1 : 0;
      const d1Cost = orphan ? 2 : 0;
      if (ops + cost > ceiling || d1 + d1Cost > d1Cap) {
        outOfBudget = true;
        break;
      }
      ops += cost;
      d1 += d1Cost;
      walked += 1;
      lastKey = object.key;

      if (avatar !== null) {
        if (orphan) avatarKeysToCheck.push({ key: object.key, userId: avatar.userId, version: avatar.avatarVersion });
        continue;
      }

      if (attachment === null) continue;
      const items = attachmentItemsByBoard.get(attachment.boardId);
      if (items) items.push({ key: object.key, attachmentId: attachment.attachmentId });
      else attachmentItemsByBoard.set(attachment.boardId, [{ key: object.key, attachmentId: attachment.attachmentId }]);
    }

    for (const { key, userId, version } of avatarKeysToCheck) {
      // One avatar failing (a D1 or R2 blip) must not skip the board reconcile, the resume key or the lease sweep.
      try {
        const sweepNow = Date.now();
        // Atomically remove/claim the unowned/expired lease before R2 delete so delayed upload/renewal cannot commit.
        await env.DB.prepare("DELETE FROM avatar_leases WHERE user_id = ? AND version = ? AND expires_at <= ?")
          .bind(userId, version, sweepNow)
          .run();

        // Re-check current authoritative ownership before deleting an object classified earlier.
        // A user avatar upload or lease may have committed concurrently.
        const currentOwnership = await env.DB.prepare(
          `SELECT
             (SELECT 1 FROM users WHERE id = ? AND avatar_version = ?) AS isCurrent,
             (SELECT 1 FROM avatar_leases WHERE user_id = ? AND version = ? AND expires_at > ?) AS isLeased`,
        )
          .bind(userId, version, userId, version, Date.now())
          .first<{ isCurrent: number | null; isLeased: number | null }>();

        if (currentOwnership?.isCurrent || currentOwnership?.isLeased) {
          continue;
        }

        await env.ATTACHMENTS.delete(key);
      } catch {
        failures.add(`avatar:${userId}`);
      }
    }

    for (const [boardId, items] of attachmentItemsByBoard) {
      try {
        if (!(await boardClient(env, boardId).reconcileAttachments(items))) failures.add(boardId);
      } catch {
        failures.add(boardId);
      }
    }
    if (outOfBudget) break;
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);
  if (outOfBudget) {
    await env.DB.prepare(
      "INSERT INTO maintenance_state (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
      .bind(RECONCILE_RESUME_KEY, lastKey)
      .run();
  } else {
    await env.DB.prepare("DELETE FROM maintenance_state WHERE key = ?").bind(RECONCILE_RESUME_KEY).run();
  }
  // Sweep expired avatar leases
  await env.DB.prepare("DELETE FROM avatar_leases WHERE expires_at <= ?").bind(Date.now()).run();
  // Later pages still run when a board refused or an avatar failed; the run fails once, at the end.
  if (failures.size > 0) {
    throw new Error(`attachment reconciliation failed for: ${[...failures].join(", ")}`);
  }
}

/** A manual link change's answer: the card's development info, or the board's refusal with its status. */
function answerLinkChange(c: Context, result: Awaited<ReturnType<ReturnType<typeof boardClient>["changeCardLink"]>>) {
  if (result.ok) return c.json(result.development);
  if (result.status === 503) c.header("Retry-After", "2");
  return c.json({ code: result.code, error: result.error }, result.status as 400 | 403 | 404 | 409 | 410 | 502 | 503);
}

/** A connected repo as a write-back route uses it. */
type ConnectedRepository = {
  installationId: number;
  id: number;
  owner: string;
  name: string;
  url: string;
};

/** The connected repo a card writes to; the card picks it, since boards own no repo (ADR 0018). */
const RepositoryChoiceSchema = z.strictObject({ repositoryId: z.number().int().positive() });

/** A manual link names its pull request by URL, or by number plus the connected repo it is in. */
const ManualPullRequestLinkBodySchema = z.strictObject({
  pullRequest: z.string().trim().min(1).max(2048),
  repositoryId: z.number().int().positive().optional(),
});

type PullRequestFailureCode = "pr_unavailable" | "github_access" | "github_rate_limited" | "github_error";

const PULL_REQUEST_FAILURE_STATUS = {
  pr_unavailable: 404,
  github_access: 409,
  github_rate_limited: 429,
  github_error: 502,
} as const;

/**
 * One classification for an upstream GitHub read failure. The same verdict feeds
 * the per-card status vocabulary and the link endpoint's HTTP error, so a 404
 * can never be read as absence in one place and failure in another.
 */
function classifyPullRequestFailure(err: unknown): {
  code: PullRequestFailureCode;
  message: string;
  retryAfterMs: number | null;
} {
  if (err instanceof GitHubApiError) {
    // GitHub refusing the token itself: the repo left the installation, or the installation is gone.
    if (err instanceof InstallationTokenError && (err.status === 404 || err.status === 422)) {
      return {
        code: "github_access",
        message: "The GitHub App no longer has access to this repository. Ask an Admin to check its installation.",
        retryAfterMs: null,
      };
    }
    if (err.status === 404) {
      return {
        code: "pr_unavailable",
        message: "The pull request could not be read on GitHub.",
        retryAfterMs: null,
      };
    }
    if (err.status === 429 || err.isRateLimited) {
      return {
        code: "github_rate_limited",
        message: "GitHub rate limit reached. Try again later.",
        retryAfterMs: err.retryAfterMs,
      };
    }
    if (err.status === 401 || err.status === 403) {
      return {
        code: "github_access",
        message: "The GitHub App no longer has access to this repository. Ask an Admin to check its installation.",
        retryAfterMs: null,
      };
    }
  }
  return { code: "github_error", message: "GitHub request failed. Try again.", retryAfterMs: null };
}

/**
 * A board a card may move to: one the user opens as a member, Guest or workspace admin.
 * The operator term is left out on purpose, so an instance Admin's destinations are the
 * boards they hold, not every board. The options list and the transfer share it.
 * Its key when it is one, else null.
 */
async function transferDestinationKey(
  env: Env,
  userId: string,
  destinationBoardId: string,
  sourceBoardId: string,
): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT boards.board_key AS key FROM boards WHERE boards.id = ? AND boards.id != ? AND ${boardOpenSql("boards", "?")}`,
  )
    .bind(destinationBoardId, sourceBoardId, userId, userId, userId)
    .first<{ key: string }>();
  return row?.key ?? null;
}

/**
 * The temporary-pending answer a protected metadata read gives while a reserved
 * access change holds the board: preparation or recovery is still running, so the
 * caller retries instead of reading a fresh timestamp as a released boundary — and
 * never as a denial, which would drop content and drafts the user still has.
 */
function accessPendingResponse(c: Context<AppEnv>) {
  return c.json({ code: "access_change_pending", error: "Board access is changing. Please retry." } as const, 503, {
    "Retry-After": "2",
  });
}

/**
 * Recheck after GitHub reads: their latency must not extend a revoked grant. The
 * board's access, the repo's installation and the card must all still be what the
 * write was prepared against.
 */
async function checkGitHubWrite(c: Context<AppEnv>, cardContext: WriteBackCard, repository: ConnectedRepository) {
  const board = c.get("board");
  const currentCard = await boardClient(c.env, board.id).writeBackCard(cardContext.id);
  const currentBoard = await findAccessibleBoard(c.env, c.get("user"), board.id);
  if (!currentBoard) return c.json({ error: "forbidden" } as const, 403);
  if (!currentBoard.capabilities.canUseRepositories) return c.json(GUESTS_CANNOT_USE_REPOSITORIES, 403);
  if (currentBoard.pendingAccessChange) {
    return accessPendingResponse(c);
  }
  if (
    currentBoard.accessVersion !== board.accessVersion ||
    currentBoard.key !== board.key ||
    (await findConnectedRepo(c.env, { id: repository.id }))?.installationId !== repository.installationId
  ) {
    return c.json({ error: "board or repository changed; please retry" } as const, 409);
  }
  if (currentCard === null) {
    return c.json({ error: "card not found or archived" } as const, 404);
  }
  if (currentCard === "unreadable") {
    return c.json({ error: "could not read card context" } as const, 500);
  }
  if (currentCard.taskNumber !== cardContext.taskNumber) {
    return c.json({ error: "card changed; please retry" } as const, 409);
  }
  return null;
}

/**
 * What both write-back routes settle before touching GitHub (ADR 0018): the
 * instance App, the picked repo (still connected) and the active card. A
 * `refusal` is the answer to send instead.
 */
async function prepareInstanceWrite(c: Context<AppEnv>, cardId: string, repositoryId: number) {
  const app = await loadInstanceGitHubApp(c.env).catch(() => null);
  if (!app) return { refusal: c.json({ error: "GitHub App integration is not configured" } as const, 503) };
  const connected = await findConnectedRepo(c.env, { id: repositoryId });
  if (!connected) return { refusal: c.json({ error: "that repository is not connected" } as const, 409) };
  const cardContext = await boardClient(c.env, c.get("board").id).writeBackCard(cardId);
  if (cardContext === null) return { refusal: c.json({ error: "card not found or archived" } as const, 404) };
  if (cardContext === "unreadable") return { refusal: c.json({ error: "could not read card context" } as const, 500) };
  const [owner = "", name = ""] = connected.fullName.split("/");
  const repository: ConnectedRepository = {
    installationId: connected.installationId,
    id: repositoryId,
    owner,
    name,
    url: `https://github.com/${connected.fullName}`,
  };
  return { app, repository, cardContext };
}

/**
 * The picked repo as GitHub names it now, read by id (`GET /repositories/{id}`): the stored name may be stale, and a
 * token scoped to this repo still reads any public repo, so a public repo that took the old name would get the write.
 * A changed name is stored. Every GitHub call after this uses the returned owner/name.
 */
async function liveRepository(env: Env, token: string, repository: ConnectedRepository) {
  const live = await readLiveRepo(env, token, repository.id, `${repository.owner}/${repository.name}`);
  const [owner = "", name = ""] = live.fullName.split("/");
  return {
    defaultBranch: live.defaultBranch,
    repository: { ...repository, owner, name, url: `https://github.com/${live.fullName}` },
  };
}

/**
 * Opens the pull request. GitHub's 422 means either a concurrent request already
 * opened one (that one is returned) or the branch has nothing to propose. Every other
 * failure (quota, a 403 for the integration, a 5xx or timeout, a non-GitHub error)
 * propagates for the caller's classification, as the create-branch route's does.
 */
async function openPullRequest(
  env: Env,
  token: string,
  repository: { owner: string; name: string },
  pull: { title: string; head: string; base: string; body: string },
): Promise<{ pr: PullRequestFields } | { status: 400 | 409; error: string }> {
  try {
    return {
      pr: await createPullRequest(
        env.GITHUB_API_BASE,
        token,
        repository.owner,
        repository.name,
        pull.title,
        pull.head,
        pull.base,
        pull.body,
      ),
    };
  } catch (err) {
    if (!(err instanceof GitHubApiError) || err.isRateLimited || err.status !== 422) throw err;
    const winner = await getPullRequestForBranch(
      env.GITHUB_API_BASE,
      token,
      repository.owner,
      repository.name,
      pull.head,
    );
    if (winner) return { pr: winner };
    const details = z.object({ errors: z.array(z.unknown()).max(20) }).safeParse(err.data);
    const customMessages = details.success
      ? details.data.errors.flatMap((detail) => {
          const parsed = z.object({ code: z.literal("custom"), message: z.string().max(500) }).safeParse(detail);
          return parsed.success ? [parsed.data.message] : [];
        })
      : [];
    const errMsg = [err.message, ...customMessages].join("\n").toLowerCase();
    if (
      errMsg.includes("no commits") ||
      errMsg.includes("identical") ||
      errMsg.includes("nothing to compare") ||
      errMsg.includes("commits were not found")
    ) {
      return { status: 409, error: `Push at least one commit to ${pull.head} before creating a pull request.` };
    }
    return { status: 400, error: err.message.slice(0, 200) };
  }
}

/** One answer for a GitHub failure on a write-back route, classified as the per-board routes classify it. */
function githubWriteFailure(c: Context<AppEnv>, err: unknown) {
  // The board froze for an access change during the GitHub reads: app.onError answers 503 with Retry-After.
  if (err instanceof BoardRetryError) throw err;
  const failure = classifyPullRequestFailure(err);
  if (failure.code === "github_rate_limited") {
    if (failure.retryAfterMs !== null) c.header("Retry-After", String(Math.ceil(failure.retryAfterMs / 1000)));
    return c.json({ code: failure.code, error: failure.message } as const, 429);
  }
  if (failure.code === "github_access" || (err instanceof GitHubApiError && err.status === 404)) {
    return c.json(
      {
        error: "The GitHub App no longer has access to this repository. Ask an Admin to check its installation.",
      } as const,
      409,
    );
  }
  return c.json({ error: "transient github error" } as const, 502);
}

// A board grant that is already as asked changes nothing, so it runs no access change: that would fence the board and
// close every socket on it for a no-op, which anyone who can open the board could repeat. Only while no access
// change holds the board or its workspace: one in flight may still change that, so it goes through runAccessChange and its conflict.
async function isSettledBoardGrant(env: Env, boardId: string, userId: string, granted: boolean): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS present FROM boards b
      WHERE b.id = ? AND b.pending_access_operation_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM access_change_scopes s WHERE s.workspace_id = b.workspace_id)
        AND ${granted ? "" : "NOT "}EXISTS (SELECT 1 FROM board_members m WHERE m.board_id = b.id AND m.user_id = ?)`,
  )
    .bind(boardId, userId)
    .first();
  return row !== null;
}

// A browser write or socket upgrade from another origin is refused. Every browser states its origin
// on those (`Sec-Fetch-Site` or `Origin`); the webhook, MCP and other non-browser callers state neither, so they pass.
// Whatever the content type: a form, `text/plain` or an `<a ping>` POST all go out without a preflight.
const isWriteOrUpgrade = (c: Context<AppEnv>) =>
  (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.method !== "OPTIONS") ||
  c.req.header("upgrade")?.toLowerCase() === "websocket";
function isCrossOriginBrowserRequest(c: Context<AppEnv>): boolean {
  const site = c.req.header("sec-fetch-site");
  const origin = c.req.header("origin");
  if (!site && !origin) return false;
  if (site === "same-origin") return false;
  return !(origin && (origin === new URL(c.req.url).origin || origin === appOrigin(c.env, c.req.url)));
}
const CROSS_ORIGIN_REFUSED = { error: "cross-origin request refused" } as const;

/** A board deletion or membership change that aborted, answered the same whether it ran now or replays from the journal. */
function boardChangeRefused(c: Context<AppEnv>, reason: unknown) {
  return reason === ACCESS_CHANGE_ABORT.boardNotFound
    ? c.json({ error: "board not found" } as const, 404)
    : c.json({ error: "forbidden" } as const, 403);
}

// Every other body is JSON and small: 1 MiB is far past any of them, and a larger one is refused before it is buffered.
const bodyLimited = bodyLimit({
  maxSize: 1024 * 1024,
  onError: (c) => c.json({ error: "payload too large" } as const, 413),
});
/** The routes that read their body against their own bound: the attachment and avatar uploads, MCP and GitHub's webhook. */
function boundsOwnBody(c: Context<AppEnv>): boolean {
  const { method, path } = c.req;
  return (
    method === "POST" &&
    (/^\/boards\/[^/]+\/attachments$/.test(path) ||
      path === "/me/avatar" ||
      path === "/mcp" ||
      path === GITHUB_WEBHOOK_PATH)
  );
}

const app = new Hono<AppEnv>()
  // A board read the BoardDO answered 503 (its access is changing) is that retry, not a 500. Anything else as Hono's default.
  .onError((error, c) => {
    if (error instanceof BoardRetryError)
      return Response.json(error.body, { status: 503, headers: { "Retry-After": "2" } });
    if (error instanceof HTTPException) {
      const res = error.getResponse();
      return c.newResponse(res.body, res);
    }
    console.error(error);
    return c.text("Internal Server Error", 500);
  })
  .use((c, next) =>
    isWriteOrUpgrade(c) && isCrossOriginBrowserRequest(c) ? Promise.resolve(c.json(CROSS_ORIGIN_REFUSED, 403)) : next(),
  )
  .use((c, next) => (boundsOwnBody(c) ? next() : bodyLimited(c, next)))
  .get("/", (c) => c.json({ ok: true, app: APP_NAME }))
  .route("/workspaces", workspacesRouter)
  .route("/access-changes", accessChangesRouter)
  .route("/me/agent-credentials", agentCredentialsRouter)
  .all("/mcp", (c) => handleMcpRequest(c))
  .all("/mcp/*", (c) => c.json({ error: "not found" } as const, 404, { "Cache-Control": "no-store" }))
  .route("/", authRouter)
  .get("/me", requireAuth, (c) => c.json(toAuthUser(c.env, c.get("user"))))
  // Updates display name and/or disconnects GitHub. The response mirrors GET /me
  // so the client can write the `me` cache straight from it — that query never refetches.
  .patch("/me", requireAuth, zValidator("json", ProfileSchema), async (c) => {
    const { name, githubLogin, timezone } = c.req.valid("json");
    const user = c.get("user");
    // The schema only admits null, so a githubLogin is the disconnect.
    const disconnect = githubLogin !== undefined;
    // Disconnecting would leave no way to sign in.
    if (disconnect && !user.hasPassword)
      return c.json(passwordRequired("set a password before disconnecting GitHub"), 403);
    // A real one ends the other sessions and closes their sockets on every board the account opens: capped per account.
    if (disconnect && !(await underAccountLimit(c, user.email)))
      return c.json({ error: "too many requests" } as const, 429);
    // Every edit is a D1 row write, and the free plan allows 100,000 a day: capped per user like a create.
    if (!(await underAuthLimit(c, `profile:${user.id}`))) return c.json({ error: "too many requests" } as const, 429);
    const updates: string[] = [];
    const changed: string[] = [];
    const bindings: (string | null)[] = [];

    if (name !== undefined) {
      updates.push("name = ?");
      changed.push("name IS NOT ?");
      bindings.push(name);
    }
    if (timezone !== undefined) {
      updates.push("timezone = ?");
      changed.push("timezone IS NOT ?");
      bindings.push(timezone);
    }

    const statements: D1PreparedStatement[] = [];
    if (updates.length > 0) {
      // A row that already holds every value is left alone: an unchanged save writes nothing.
      statements.push(
        c.env.DB.prepare(`UPDATE users SET ${updates.join(", ")} WHERE id = ? AND (${changed.join(" OR ")})`).bind(
          ...bindings,
          user.id,
          ...bindings,
        ),
      );
    }
    // A linked GitHub id is a sign-in credential: dropping it ends the other sessions and every agent
    // credential, as a password change does, in the same batch so an unlinked account never keeps them.
    // A link the kept session began before it must not finish after it. Only a real unlink does any of this: those run
    // first, while the id is still there to see, so with nothing linked the batch changes nothing and no socket is closed.
    const sessionHash = await requestSessionHash(c);
    const linked = "EXISTS (SELECT 1 FROM users WHERE id = ? AND github_user_id IS NOT NULL)";
    if (disconnect) {
      statements.push(
        c.env.DB.prepare(`DELETE FROM sessions WHERE user_id = ? AND id != ? AND ${linked}`).bind(
          user.id,
          sessionHash,
          user.id,
        ),
        c.env.DB.prepare(
          `UPDATE agent_credentials SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ? AND ${linked}`,
        ).bind(Date.now(), user.id, user.id),
        c.env.DB.prepare(
          `UPDATE sessions SET github_link_state_hash = NULL, github_link_expires_at = NULL, github_link_purpose = NULL WHERE id = ? AND ${linked}`,
        ).bind(sessionHash, user.id),
        c.env.DB.prepare(
          "UPDATE users SET github_login = NULL, github_user_id = NULL WHERE id = ? AND github_user_id IS NOT NULL",
        ).bind(user.id),
      );
    }
    const results = statements.length > 0 ? await c.env.DB.batch(statements) : [];
    // The unlink is the batch's last statement.
    if (disconnect && (results.at(-1)?.meta.changes ?? 0) > 0) {
      revokeRealtimeSessions(c.env, c.executionCtx, user.id, { exceptSessionHash: sessionHash });
    }

    const updatedUser: SessionUser = {
      ...user,
      ...(name !== undefined ? { name } : {}),
      ...(githubLogin !== undefined ? { githubLogin } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
    };
    return c.json(toAuthUser(c.env, updatedUser));
  })
  .post("/me/avatar", requireAuth, async (c) => {
    // Shares the attachment upload budget: each one is an R2 write and several D1 writes.
    if (!(await underAuthLimit(c, `upload:${c.get("user").id}`)))
      return c.json({ error: "too many requests" } as const, 429);
    const contentType = normalizeAttachmentContentType(c.req.header("content-type"));
    if (!isPreviewableImageContentType(contentType)) {
      return c.json({ error: "unsupported image type" } as const, 415);
    }
    const body = await readBoundedBody(c.req.raw, 1024 * 1024);
    if (body === null) {
      return c.json({ error: "file exceeds maximum size of 1 MB" } as const, 413);
    }
    if (body.byteLength === 0) {
      return c.json({ error: "file cannot be empty" } as const, 400);
    }

    const user = c.get("user");
    const newVersion = crypto.randomUUID();
    const newKey = userAvatarObjectKey(user.id, newVersion);
    const leaseExpiresAt = Date.now() + 5 * 60 * 1000;
    await c.env.DB.prepare("INSERT INTO avatar_leases(user_id, version, expires_at) VALUES (?, ?, ?)")
      .bind(user.id, newVersion, leaseExpiresAt)
      .run();

    const priorVersion = user.avatarVersion;
    /** Drops the uploaded object and its lease; best-effort, the sweep catches what this misses. */
    const rollback = async () => {
      await c.env.ATTACHMENTS.delete(newKey).catch(() => {});
      await c.env.DB.prepare("DELETE FROM avatar_leases WHERE user_id = ? AND version = ?")
        .bind(user.id, newVersion)
        .run()
        .catch(() => {});
    };
    try {
      await c.env.ATTACHMENTS.put(newKey, body, {
        httpMetadata: { contentType },
        customMetadata: { contentType },
      });
      const now = Date.now();
      const renewedLeaseExpiresAt = now + 5 * 60 * 1000;
      const renewResult = await c.env.DB.prepare(
        "UPDATE avatar_leases SET expires_at = ? WHERE user_id = ? AND version = ? AND expires_at > ?",
      )
        .bind(renewedLeaseExpiresAt, user.id, newVersion, now)
        .run();

      if (renewResult.meta.changes !== 1) {
        await c.env.ATTACHMENTS.delete(newKey).catch(() => {});
        return c.json({ error: "avatar upload expired before commit" } as const, 409);
      }

      const commitNow = Date.now();
      const casCondition = priorVersion === null ? "avatar_version IS NULL" : "avatar_version = ?";
      const casBindings =
        priorVersion === null
          ? [newVersion, user.id, user.id, newVersion, commitNow]
          : [newVersion, user.id, priorVersion, user.id, newVersion, commitNow];

      const updateStmt = c.env.DB.prepare(
        `UPDATE users
            SET avatar_version = ?
          WHERE id = ?
            AND ${casCondition}
            AND EXISTS (
              SELECT 1 FROM avatar_leases
               WHERE user_id = ? AND version = ? AND expires_at > ?
            )`,
      ).bind(...casBindings);

      const deleteLeaseStmt = c.env.DB.prepare("DELETE FROM avatar_leases WHERE user_id = ? AND version = ?").bind(
        user.id,
        newVersion,
      );

      const verifyStmt = c.env.DB.prepare(
        `SELECT CASE
           WHEN (SELECT avatar_version FROM users WHERE id = ?) = ? THEN 1
           ELSE json('error: cas conflict')
         END`,
      ).bind(user.id, newVersion);

      try {
        await c.env.DB.batch([updateStmt, deleteLeaseStmt, verifyStmt]);
      } catch {
        // The batch may have committed though the Worker saw an error: deleting the object then would leave the
        // user pointing at nothing, so only a version that did not land is rolled back. Unknown keeps the object:
        // the reconcile sweep deletes it if it is nobody's avatar.
        const landed = await c.env.DB.prepare("SELECT avatar_version AS version FROM users WHERE id = ?")
          .bind(user.id)
          .first<{ version: string | null }>()
          .then(
            (row) => row?.version === newVersion,
            () => null,
          );
        if (landed === null)
          return c.json({ error: "could not confirm the avatar update; please retry" } as const, 503);
        if (!landed) {
          await rollback();
          return c.json({ error: "conflict updating avatar" } as const, 409);
        }
      }
    } catch (err) {
      await rollback();
      throw err;
    }

    if (priorVersion !== null) {
      try {
        await c.env.ATTACHMENTS.delete(userAvatarObjectKey(user.id, priorVersion));
      } catch {
        // Deletion of the prior R2 object is best-effort here; scheduled sweep cleans it up.
      }
    }

    const updatedUser: SessionUser = {
      ...user,
      avatarVersion: newVersion,
    };
    return c.json(toAuthUser(c.env, updatedUser));
  })
  .delete("/me/avatar", requireAuth, async (c) => {
    const user = c.get("user");
    const priorVersion = user.avatarVersion;

    if (priorVersion === null) {
      // Caller session had null; query authoritative user in case a concurrent upload occurred.
      const currentUser = await c.env.DB.prepare(`SELECT ${SESSION_USER_COLS} FROM users WHERE id = ?`)
        .bind(user.id)
        .first<SessionUserRow>();

      return c.json(toAuthUser(c.env, currentUser ? toSessionUser(currentUser) : user));
    }

    // Compare-and-set: clear avatar_version only if it still matches priorVersion.
    const result = await c.env.DB.prepare("UPDATE users SET avatar_version = NULL WHERE id = ? AND avatar_version = ?")
      .bind(user.id, priorVersion)
      .run();

    if (result.meta.changes === 1) {
      try {
        await c.env.ATTACHMENTS.delete(userAvatarObjectKey(user.id, priorVersion));
      } catch {
        // Best-effort; sweep cleans up unreferenced avatar objects.
      }
      const updatedUser: SessionUser = {
        ...user,
        avatarVersion: null,
      };
      return c.json(toAuthUser(c.env, updatedUser));
    }

    // CAS changed 0 rows because avatar_version changed concurrently (e.g. upload replaced it).
    // Fetch and return the authoritative current user row with its active version.
    const currentUser = await c.env.DB.prepare(`SELECT ${SESSION_USER_COLS} FROM users WHERE id = ?`)
      .bind(user.id)
      .first<SessionUserRow>();

    return c.json(toAuthUser(c.env, currentUser ? toSessionUser(currentUser) : { ...user, avatarVersion: null }));
  })
  .get("/users/:userId/avatar/:version", requireAuth, async (c) => {
    const userId = c.req.param("userId");
    const version = c.req.param("version");

    const row = await c.env.DB.prepare("SELECT avatar_version AS avatarVersion FROM users WHERE id = ?")
      .bind(userId)
      .first<{ avatarVersion: string | null }>();

    if (!row || row.avatarVersion !== version) {
      return c.json({ error: "not found" } as const, 404);
    }

    const object = await c.env.ATTACHMENTS.get(userAvatarObjectKey(userId, version));
    if (!object || !object.body) {
      return c.json({ error: "not found" } as const, 404);
    }

    const contentType =
      object.httpMetadata?.contentType ?? object.customMetadata?.contentType ?? "application/octet-stream";

    if (!isPreviewableImageContentType(contentType)) {
      return c.json({ error: "not found" } as const, 404);
    }

    const headers = new Headers();
    headers.set("Content-Type", contentType);
    headers.set("X-Content-Type-Options", "nosniff");
    // A session reads it, so a shared cache must not keep a copy; the browser may, and the version in the URL changes with the image.
    headers.set("Cache-Control", "private, max-age=31536000, immutable");
    if (object.httpEtag) {
      headers.set("ETag", object.httpEtag);
    }

    return new Response(object.body, { headers });
  })
  .route("/", adminRouter)
  // GitHub's signed webhooks (ADR 0018): public, authenticated by the signature alone.
  .post(GITHUB_WEBHOOK_PATH, (c) => handleGitHubWebhook(c.env, c.req.raw, c.executionCtx))
  .get("/boards", requireAuth, async (c) => {
    const user = c.get("user");
    const workspaceId = c.req.query("workspaceId");
    const operator = isAdminEmail(c.env, user.email) ? 1 : 0;
    // Operator scope is the workspace page of an Admin outside that workspace. Without
    // a workspace filter, or inside a workspace they belong to, an Admin lists what a
    // member or Guest would: the instance's boards come from an explicit workspace.
    const scoped = operator === 1 && workspaceId !== undefined ? 1 : 0;
    const { results } = await c.env.DB.prepare(
      `SELECT ${BOARD_SELECT_COLS},bm.role AS explicitRole,
              wm.role AS workspaceRole,
              CASE WHEN boards.owner_id=? THEN 1 ELSE 0 END AS ownerAccess,
              ? AS operatorAccess
         FROM boards
         LEFT JOIN board_members bm ON bm.board_id=boards.id AND bm.user_id=?
         LEFT JOIN workspace_members wm ON wm.workspace_id=boards.workspace_id AND wm.user_id=?
        WHERE (? IS NULL OR boards.workspace_id=?)
          AND ${boardOpenSql("boards", "?", "(?=1 AND wm.user_id IS NULL)")}
        ORDER BY boards.created_at,boards.id`,
    )
      .bind(
        user.id,
        operator,
        user.id,
        user.id,
        workspaceId ?? null,
        workspaceId ?? null,
        scoped,
        user.id,
        user.id,
        user.id,
      )
      .all<RawBoardRecord>();
    return c.json(results.map(toBoardRow));
  })
  .post("/boards", requireAuth, zValidator("json", BoardCreateSchema), async (c) => {
    const { name, key, icon, color, workspaceId, accessMode: requestedAccess } = c.req.valid("json");
    const user = c.get("user");
    // Boards and workspaces share one per-user creation rate. It counts per Cloudflare location, so it slows a script
    // but cannot stop one filling D1: the total is CREATED_BOARD_CAP, counted by the insert below.
    if (!(await underAuthLimit(c, `create:${user.id}`))) return c.json({ error: "too many requests" } as const, 429);
    const destination = await c.env.DB.prepare(
      `SELECT w.id,w.name,w.default_board_access AS defaultAccess FROM workspaces w JOIN workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=? WHERE w.id=?`,
    )
      .bind(user.id, workspaceId)
      .first<{ id: string; name: string; defaultAccess: "workspace" | "restricted" }>();
    if (!destination) return c.json({ error: "forbidden" } as const, 403);
    const accessMode = requestedAccess ?? destination.defaultAccess;
    const board: BoardRow = {
      id: crypto.randomUUID(),
      name,
      key,
      ownerId: user.id,
      icon,
      color,
      workspaceId: destination.id,
      workspaceName: destination.name,
      accessMode,
      accessVersion: 0,
      capabilities: { canManageBoard: true, canUseRepositories: true },
      viaWorkspaceAdmin: false,
    };
    // A retry after a lost response finds the board its first try made: answered from the row, as POST answered it.
    const madeBefore = () =>
      c.env.DB.prepare(
        `SELECT id,icon,color,access_mode AS accessMode,access_version AS accessVersion FROM boards
        WHERE board_key=? AND workspace_id=? AND owner_id=? AND name=? AND created_at>?`,
      )
        .bind(board.key, board.workspaceId, user.id, board.name, Date.now() - CREATE_RETRY_MS)
        .first<Pick<BoardRow, "id" | "icon" | "color" | "accessMode" | "accessVersion">>();
    try {
      const [created] = await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO boards(id,name,board_key,owner_id,icon,color,workspace_id,access_mode,created_at)
           SELECT ?,?,?,?,?,?,?,?,?
            WHERE NOT EXISTS(SELECT 1 FROM access_change_scopes WHERE workspace_id=?)
              AND EXISTS(SELECT 1 FROM workspace_members wm WHERE wm.workspace_id=? AND wm.user_id=?)
              AND (SELECT COUNT(*) FROM boards WHERE owner_id=?)<?`,
        ).bind(
          board.id,
          board.name,
          board.key,
          board.ownerId,
          board.icon,
          board.color,
          board.workspaceId,
          board.accessMode,
          Date.now(),
          board.workspaceId,
          board.workspaceId,
          user.id,
          user.id,
          CREATED_BOARD_CAP,
        ),
        c.env.DB.prepare(
          `INSERT INTO board_members(board_id,user_id,role) SELECT ?,?,'member' WHERE EXISTS(SELECT 1 FROM boards WHERE id=?)`,
        ).bind(board.id, board.ownerId, board.id),
      ]);
      // The destination membership read above happened before this insert could run.
      // The write re-asserts it, so a creation paused across a membership removal
      // lands nothing, and the answer distinguishes the reasons it can fail.
      if ((created?.meta.changes ?? 0) !== 1) {
        const state = await c.env.DB.prepare(
          `SELECT EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?) AS member,
                  (SELECT COUNT(*) FROM boards WHERE owner_id=?) AS created`,
        )
          .bind(board.workspaceId, user.id, user.id)
          .first<{ member: number; created: number }>();
        if (!state?.member) return c.json({ error: "forbidden" } as const, 403);
        if (state.created >= CREATED_BOARD_CAP) {
          // At the cap the retry's insert never reaches the key's unique index, so the first try's board is looked for here.
          const made = await madeBefore();
          return made ? c.json({ ...board, ...made }) : c.json(BOARD_LIMIT, 409);
        }
        return c.json(ACCESS_CONFLICT, 409);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.toLowerCase().includes("unique") && message.includes("board")) {
        const made = await madeBefore();
        if (made) return c.json({ ...board, ...made });
        return c.json({ error: "board key already exists" } as const, 409);
      }
      throw error;
    }
    return c.json(board);
  })
  .patch("/boards/:id", requireAuth, zValidator("json", BoardUpdateSchema), async (c) => {
    const user = c.get("user");
    const boardId = c.req.param("id");
    const { name, key, icon, color } = c.req.valid("json");
    const existing = await findAccessibleBoard(c.env, user, boardId);
    if (!existing) {
      if (!(await boardExists(c.env, boardId))) return c.json({ error: "board not found" } as const, 404);
      return c.json({ error: "forbidden" } as const, 403);
    }
    if (!existing.capabilities.canManageBoard) return c.json({ error: "forbidden" } as const, 403);
    // Every edit is a D1 row write, and the free plan allows 100,000 a day: capped per user like a create.
    if (!(await underAuthLimit(c, `board-edit:${user.id}`)))
      return c.json({ error: "too many requests" } as const, 429);

    let written: Pick<BoardRow, "name" | "key" | "icon" | "color">;
    const values = [name ?? null, key ?? null, icon ?? null, color ?? null];
    const operator = isAdminEmail(c.env, user.email) ? 1 : 0;
    try {
      // The capability is part of the write. The route's read happened before this
      // request could be paused, so only a predicate evaluated with the write can
      // stop a demoted or moved actor from committing metadata it no longer owns.
      const row = await c.env.DB.prepare(
        `UPDATE boards SET name = COALESCE(?, name), board_key = COALESCE(?, board_key), icon = COALESCE(?, icon), color = COALESCE(?, color)
          WHERE id = ? AND pending_access_operation_id IS NULL
            AND ${boardManageSql("boards", "?", `${operator}=1`)}
            AND (name IS NOT COALESCE(?, name) OR board_key IS NOT COALESCE(?, board_key)
              OR icon IS NOT COALESCE(?, icon) OR color IS NOT COALESCE(?, color))
          RETURNING name, board_key AS key, icon, color`,
      )
        .bind(...values, boardId, user.id, user.id, user.id, ...values)
        .first<typeof written>();
      if (!row) {
        const current = await findAccessibleBoard(c.env, user, boardId);
        if (!current) {
          if (!(await boardExists(c.env, boardId))) return c.json({ error: "board not found" } as const, 404);
          return c.json({ error: "forbidden" } as const, 403);
        }
        if (!current.capabilities.canManageBoard) return c.json({ error: "forbidden" } as const, 403);
        // A board that already holds every requested value was left alone: an unchanged save writes nothing.
        const unchanged =
          (name ?? current.name) === current.name &&
          (key ?? current.key) === current.key &&
          (icon ?? current.icon) === current.icon &&
          (color ?? current.color) === current.color;
        if (!unchanged) return c.json(ACCESS_CONFLICT, 409);
        written = { name: current.name, key: current.key, icon: current.icon, color: current.color };
      } else written = row;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isUniqueConstraint =
        message.includes("UNIQUE constraint failed") ||
        message.includes("constraint failed") ||
        message.toLowerCase().includes("unique");
      if (isUniqueConstraint && (message.includes("boards.board_key") || message.includes("boards_board_key"))) {
        return c.json({ error: "board key already exists" } as const, 409);
      }
      throw error;
    }

    const updated: BoardRow = {
      id: existing.id,
      ...written,
      ownerId: existing.ownerId,
      workspaceId: existing.workspaceId,
      workspaceName: existing.workspaceName,
      accessMode: existing.accessMode,
      accessVersion: existing.accessVersion,
      capabilities: existing.capabilities,
      viaWorkspaceAdmin: existing.viaWorkspaceAdmin,
    };
    return c.json(updated);
  })
  .delete("/boards/:id", requireAuth, async (c) => {
    const user = c.get("user");
    const boardId = c.req.param("id");

    // Clients send an attempt id; a request without one gets a fresh id, so it
    // is still a journaled, recoverable deletion.
    const requested = c.req.query("operationId");
    const operationId = requested && OperationIdSchema.safeParse(requested).success ? requested : crypto.randomUUID();
    try {
      // A committed deletion takes the board row with it, so its retry can no
      // longer find the board: the attempt is resolved before any lookup, and a
      // lost response replays the recorded success instead of "board not found".
      const resumed = await resolveAccessChangeAttempt(c.env, user, operationId, "board-delete", {
        boardId,
      });
      if (resumed)
        return answerAttempt(
          c,
          resumed,
          (reason) => boardChangeRefused(c, reason),
          () => c.json({ ok: true as const }),
        );
      const board = await findAccessibleBoard(c.env, user, boardId);
      if (!board) {
        if (!(await boardExists(c.env, boardId))) return c.json({ error: "board not found" } as const, 404);
        return c.json({ error: "forbidden" } as const, 403);
      }
      if (!board.capabilities.canManageBoard) return c.json({ error: "forbidden" } as const, 403);
      if (!(await underAccessChangeLimit(c))) return c.json({ error: "too many requests" } as const, 429);

      const result = await runAccessChange(c.env, user, {
        operationId,
        kind: "board-delete",
        payload: { boardId: board.id, workspaceId: board.workspaceId, ownerId: board.ownerId },
        workspaceIds: [board.workspaceId],
        boards: [{ boardId: board.id, workspaceId: board.workspaceId }],
      });
      return answerAttempt(
        c,
        result,
        (reason) => boardChangeRefused(c, reason),
        () => c.json({ ok: true as const }),
      );
    } catch (error) {
      if (error instanceof AccessChangeConflict) return c.json(ACCESS_CONFLICT, 409);
      // app.onError logs it and answers 500; the client reads that as an unknown outcome and keeps the attempt.
      throw error;
    }
  })
  .post("/boards/:id/move-workspace", requireAuth, zValidator("json", BoardMoveSchema), async (c) => {
    const input = c.req.valid("json"),
      actor = c.get("user"),
      boardId = c.req.param("id");
    try {
      // The resolved grantManager flips to `false` once the first attempt has
      // granted it, so a retry must be answered from the journal rather than from a
      // recomputed payload: an inherited mover's exact replay stays exact.
      const resumed = await resolveAccessChangeAttempt(c.env, actor, input.operationId, "board-move", {
        boardId,
        destinationWorkspaceId: input.destinationWorkspaceId,
        expectedWorkspaceId: input.expectedWorkspaceId,
        expectedAccessVersion: input.expectedAccessVersion,
      });
      const refused = (reason: unknown) =>
        reason === ACCESS_CHANGE_ABORT.forbidden
          ? c.json({ error: "forbidden" } as const, 403)
          : c.json({ error: "stale board context" } as const, 409);
      if (resumed) return answerAttempt(c, resumed, refused, (r) => c.json(r));
      const board = await findAccessibleBoard(c.env, actor, boardId);
      if (!board || !board.capabilities.canManageBoard) return c.json({ error: "forbidden" } as const, 403);
      // Refused before the change runs: preparing it closes the board's sockets and fences its transfers. The commit checks again.
      if (board.workspaceId !== input.expectedWorkspaceId || board.accessVersion !== input.expectedAccessVersion)
        return c.json({ error: "stale board context" } as const, 409);
      // Placing a board where it already is would only collide with its own scope lock (a retryable 409).
      if (board.workspaceId === input.destinationWorkspaceId)
        return c.json({ error: "board is already in that workspace" } as const, 400);
      const destination = await c.env.DB.prepare(
        `SELECT w.id,w.name FROM workspaces w JOIN workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=? WHERE w.id=?`,
      )
        .bind(actor.id, input.destinationWorkspaceId)
        .first<{ id: string; name: string }>();
      if (!destination) return c.json({ error: "forbidden" } as const, 403);
      const explicit = await c.env.DB.prepare(`SELECT role FROM board_members WHERE board_id=? AND user_id=?`)
        .bind(board.id, actor.id)
        .first<{ role: "member" | "manager" }>();
      if (!(await underAccessChangeLimit(c))) return c.json({ error: "too many requests" } as const, 429);
      const result = await runAccessChange(c.env, actor, {
        operationId: input.operationId,
        kind: "board-move",
        payload: {
          boardId: board.id,
          destinationWorkspaceId: input.destinationWorkspaceId,
          expectedWorkspaceId: input.expectedWorkspaceId,
          expectedAccessVersion: input.expectedAccessVersion,
          ownerId: board.ownerId,
          grantManager: !isAdminEmail(c.env, actor.email) && board.ownerId !== actor.id && explicit?.role !== "manager",
        },
        workspaceIds: [board.workspaceId, input.destinationWorkspaceId],
        boards: [{ boardId: board.id, workspaceId: board.workspaceId }],
      });
      return answerAttempt(c, result, refused, (r) => c.json(r));
    } catch (e) {
      if (e instanceof AccessChangeConflict) return c.json(ACCESS_CONFLICT, 409);
      throw e;
    }
  })
  .get("/boards/by-key/:key", requireAuth, zValidator("param", z.object({ key: BoardKeySchema })), async (c) => {
    const { key } = c.req.valid("param");
    const board = await findAccessibleBoardByKey(c.env, c.get("user"), key);
    if (!board) return c.json({ error: "forbidden" } as const, 403);
    // Metadata is the reconnect planner's boundary reading: while a change is
    // reserved it answers "retry" instead of a fresh timestamp, which would be
    // taken for a released policy the content surface is not yet under.
    const { pendingAccessChange, ...metadata } = board;
    if (pendingAccessChange) return accessPendingResponse(c);
    return c.json(metadata);
  })
  .get("/boards/:id", requireAuth, requireMember, (c) => {
    const { pendingAccessChange, ...metadata } = c.get("board");
    if (pendingAccessChange) return accessPendingResponse(c);
    return c.json(metadata);
  })
  // Anyone who can open the board may add another user to it, never themselves; removing a board manager takes manage rights (below).
  .post("/boards/:id/members", requireAuth, requireMember, zValidator("json", MemberSchema), async (c) => {
    const { userId, operationId } = c.req.valid("json"),
      board = c.get("board"),
      actor = c.get("user");
    const attemptId = operationId ?? crypto.randomUUID();
    try {
      const resumed = await resolveAccessChangeAttempt(c.env, actor, attemptId, "board-member-add", {
        boardId: board.id,
        userId,
      });
      if (resumed)
        return answerAttempt(
          c,
          resumed,
          (reason) => boardChangeRefused(c, reason),
          () => c.json({ ok: true } as const),
        );
      // A row someone grants themselves would outlive the workspace access that let them open the board (the reservation and the commit assert it again).
      if (userId === actor.id) return c.json({ error: "cannot add self to board" } as const, 403);
      const invitee = await c.env.DB.prepare("SELECT id FROM users WHERE id=?").bind(userId).first<{ id: string }>();
      if (!invitee) return c.json({ error: "user not found" } as const, 404);
      // Only an explicit row settles an add: a Workspace board's member without one gets a row (it outlives a switch to Private).
      if (await isSettledBoardGrant(c.env, board.id, userId, true)) return c.json({ ok: true } as const);
      if (!(await underAccessChangeLimit(c))) return c.json({ error: "too many requests" } as const, 429);
      const result = await runAccessChange(c.env, actor, {
        operationId: attemptId,
        kind: "board-member-add",
        payload: { boardId: board.id, userId },
        workspaceIds: [board.workspaceId],
        boards: [{ boardId: board.id, workspaceId: board.workspaceId }],
      });
      return answerAttempt(
        c,
        result,
        (reason) => boardChangeRefused(c, reason),
        () => c.json({ ok: true } as const),
      );
    } catch (e) {
      if (e instanceof AccessChangeConflict) return c.json(ACCESS_CONFLICT, 409);
      throw e;
    }
  })
  .delete("/boards/:id/members/:userId", requireAuth, requireMember, async (c) => {
    const board = c.get("board"),
      actor = c.get("user"),
      targetUserId = c.req.param("userId");
    const body = await c.req.json<{ operationId?: unknown }>().catch((): { operationId?: unknown } => ({}));
    const operationId =
      typeof body.operationId === "string" && OperationIdSchema.safeParse(body.operationId).success
        ? body.operationId
        : crypto.randomUUID();
    try {
      const resumed = await resolveAccessChangeAttempt(c.env, actor, operationId, "board-member-remove", {
        boardId: board.id,
        userId: targetUserId,
      });
      if (resumed)
        return answerAttempt(
          c,
          resumed,
          (reason) => boardChangeRefused(c, reason),
          () => c.json({ ok: true } as const),
        );
      // The owner's row goes only once they are out of the board's workspace; the reservation and the commit assert it again.
      if (
        targetUserId === board.ownerId &&
        (await c.env.DB.prepare("SELECT 1 AS present FROM workspace_members WHERE workspace_id=? AND user_id=?")
          .bind(board.workspaceId, targetUserId)
          .first())
      )
        return c.json({ error: "board owner cannot be removed" } as const, 403);
      if (targetUserId === actor.id) return c.json({ error: "cannot remove self from board" } as const, 403);
      // A board manager is removed only by someone who manages the board (the reservation and the commit assert it again).
      if (
        !board.capabilities.canManageBoard &&
        (await c.env.DB.prepare(
          "SELECT 1 AS present FROM board_members WHERE board_id=? AND user_id=? AND role='manager'",
        )
          .bind(board.id, targetUserId)
          .first())
      )
        return c.json({ error: "forbidden" } as const, 403);
      if (await isSettledBoardGrant(c.env, board.id, targetUserId, false)) return c.json({ ok: true } as const);
      if (!(await underAccessChangeLimit(c))) return c.json({ error: "too many requests" } as const, 429);
      const result = await runAccessChange(c.env, actor, {
        operationId,
        kind: "board-member-remove",
        payload: { boardId: board.id, userId: targetUserId },
        workspaceIds: [board.workspaceId],
        boards: [{ boardId: board.id, workspaceId: board.workspaceId }],
      });
      return answerAttempt(
        c,
        result,
        (reason) => boardChangeRefused(c, reason),
        () => c.json({ ok: true } as const),
      );
    } catch (e) {
      if (e instanceof AccessChangeConflict) return c.json(ACCESS_CONFLICT, 409);
      throw e;
    }
  })
  // Who may be added: the members of the board's workspace who hold no board grant, never the viewer. A person
  // outside the workspace is offered only for their exact address (`?email=`), so this is no user directory.
  .get(
    "/boards/:id/membership-candidates",
    requireAuth,
    requireMember,
    rateLimitLookup,
    zValidator(
      "query",
      z.object({
        email: z
          .string()
          .max(254)
          .transform((value) => value.trim().toLowerCase())
          .optional(),
      }),
    ),
    async (c) => {
      const board = c.get("board");
      const user = c.get("user");
      const { email } = c.req.valid("query");
      const { results } = await c.env.DB.prepare(
        `SELECT b.pending_access_operation_id AS pendingAccessOperationId,
              users.id AS id, users.email AS email, users.name AS name,
              users.github_login AS githubLogin, users.avatar_version AS avatarVersion,
              COALESCE(users.email_changed_at, users.created_at) AS emailSince
         FROM boards b
         LEFT JOIN users ON users.id NOT IN (
          SELECT board_members.user_id
            FROM board_members
           WHERE board_members.board_id = b.id
        ) AND users.id <> ? AND ${email === undefined ? "users.id IN (SELECT workspace_members.user_id FROM workspace_members WHERE workspace_members.workspace_id = b.workspace_id) AND EXISTS (SELECT 1 FROM workspace_members v WHERE v.workspace_id = b.workspace_id AND v.user_id = ?)" : "users.email = ?"}
        WHERE b.id=? AND ${boardOpenSql("b", "?", "?=1")}
        ORDER BY users.name, users.email`,
      )
        .bind(
          user.id,
          email === undefined ? user.id : email,
          board.id,
          isAdminEmail(c.env, user.email) ? 1 : 0,
          user.id,
          user.id,
          user.id,
        )
        .all<{
          pendingAccessOperationId: string | null;
          id: string | null;
          email: string;
          name: string;
          githubLogin: string | null;
          avatarVersion: string | null;
          /** When the current address was set (signup when never changed): an address changes without verification, so the picker shows it. */
          emailSince: number;
        }>();
      if (!results.length) return c.json({ error: "forbidden" } as const, 403);
      if (results[0]!.pendingAccessOperationId) return accessPendingResponse(c);
      return c.json({
        candidates: results.flatMap(({ pendingAccessOperationId: _, ...candidate }) =>
          candidate.id === null ? [] : [{ ...candidate, id: candidate.id }],
        ),
      });
    },
  )
  .get("/boards/:id/members", requireAuth, requireMember, async (c) => {
    const board = c.get("board");
    const user = c.get("user");
    const { results } = await c.env.DB.prepare(
      `SELECT b.pending_access_operation_id AS pendingAccessOperationId,
              u.id,u.email,u.name,u.github_login AS githubLogin,u.avatar_version AS avatarVersion,
              bm.role AS explicitRole,
              CASE WHEN b.access_mode='workspace' THEN wm.role ELSE NULL END AS workspaceRole
         FROM boards b
         LEFT JOIN users u ON u.id IN (${boardMemberIdsSql("b")})
         LEFT JOIN board_members bm ON bm.board_id=b.id AND bm.user_id=u.id
         LEFT JOIN workspace_members wm ON wm.workspace_id=b.workspace_id AND wm.user_id=u.id
        WHERE b.id=? AND ${boardOpenSql("b", "?", "?=1")}
        ORDER BY u.name,u.email,u.id`,
    )
      .bind(board.id, isAdminEmail(c.env, user.email) ? 1 : 0, user.id, user.id, user.id)
      .all<{
        pendingAccessOperationId: string | null;
        id: string | null;
        email: string;
        name: string;
        githubLogin: string | null;
        avatarVersion: string | null;
        explicitRole: "member" | "manager" | null;
        workspaceRole: "admin" | "member" | null;
      }>();
    if (!results.length) return c.json({ error: "forbidden" } as const, 403);
    if (results[0]!.pendingAccessOperationId) return accessPendingResponse(c);
    return c.json({
      members: results.flatMap(({ pendingAccessOperationId: _, ...member }) =>
        member.id === null ? [] : [{ ...member, id: member.id, isAdmin: isAdminEmail(c.env, member.email) }],
      ),
    });
  })
  // Raw attachment bytes, not JSON: no zValidator here. The file name travels in
  // the `attachment.create` WS message instead, so R2 never stores or needs it.
  .post("/boards/:id/attachments", requireAuth, requireMember, async (c) => {
    if (!(await underAuthLimit(c, `upload:${c.get("user").id}`)))
      return c.json({ error: "too many requests" } as const, 429);
    const contentType = normalizeAttachmentContentType(c.req.header("content-type"));
    const maxBytes = attachmentMaxBytes(contentType);
    // The body streams straight into R2, so a large file is never held in memory:
    // FixedLengthStream fails the put if the body is not exactly the declared length.
    // A body without a length (chunked) is refused rather than buffered; the web client
    // always sends a Blob, which carries one.
    const declared = Number(c.req.header("content-length") ?? NaN);
    const raw = c.req.raw.body;
    if (!Number.isSafeInteger(declared) || declared < 0) return c.json({ error: "length required" } as const, 411);
    if (declared > maxBytes) return c.json({ error: "too large" } as const, 413);
    if (declared === 0 || raw === null) return c.json({ error: "empty body" } as const, 400);
    const size = declared;
    const body = raw.pipeThrough(new FixedLengthStream(declared));
    const id = crypto.randomUUID();
    const boardId = c.get("board").id;
    const objectKey = attachmentObjectKey(boardId, id);
    const user = c.get("user");
    // The DO records a provisional lease before R2 receives bytes. A tab that
    // closes before `attachment.create` therefore leaves a collectable object,
    // never an untracked one. The caller's identity travels with the staging call:
    // this request may have been buffering for a while, so the DO re-resolves the
    // uploader's current access instead of trusting the middleware's earlier read.
    // The measured type and size go with the lease, so `attachment.create` cannot record others.
    const staged = await boardClient(c.env, boardId).stageAttachment(user.id, { id, contentType, size });
    // A board whose access is changing asks for a retry; the upload passes that on rather than failing.
    if (staged.status === 503) return c.json(staged.body, 503, { "Retry-After": "2" });
    // The board's refusal (no access, deleted, object being collected) is the upload's answer, not a server error.
    if (staged.status === 403 || staged.status === 404 || staged.status === 409 || staged.status === 410) {
      return c.json(staged.body, staged.status);
    }
    if (staged.status < 200 || staged.status >= 300)
      return c.json({ error: "could not prepare attachment" } as const, 500);

    // The `boardId/` prefix binds the object to this board: the serve route
    // rebuilds the key from its own validated board, so a member of board A can
    // never read board B's objects even with a leaked uuid.
    await c.env.ATTACHMENTS.put(objectKey, body, {
      httpMetadata: { contentType },
    });
    return c.json({ id, contentType, size }, 201);
  })
  .get("/boards/:id/attachments/:key", requireAuth, requireMember, async (c) => {
    const key = c.req.param("key");
    if (!ATTACHMENT_ID.test(key)) return c.json({ error: "not found" } as const, 404);
    const boardId = c.get("board").id;
    let resolvedKey: string | null;
    try {
      resolvedKey = await boardClient(c.env, boardId).attachmentKey(key);
    } catch {
      // Guessing `boardId/id` would miss a transferred object and answer a false 404.
      c.header("Retry-After", "2");
      return c.json({ error: "could not read the attachment; please retry" } as const, 503);
    }
    // Deleted, its object waiting for the collector, or never recorded: gone to readers either way.
    if (resolvedKey === "deleted" || resolvedKey === null) return c.json({ error: "not found" } as const, 404);
    // Only the request's `If-None-Match` is R2's precondition: a match returns the object without its body,
    // answered 304. Any other conditional header is dropped, since a failed If-Match would also come back
    // body-less and be answered as a false 304.
    const ifNoneMatch = c.req.header("If-None-Match");
    const object = await c.env.ATTACHMENTS.get(
      resolvedKey,
      ifNoneMatch ? { onlyIf: new Headers({ "If-None-Match": ifNoneMatch }) } : undefined,
    );
    if (object === null) return c.json({ error: "not found" } as const, 404);
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("ETag", object.httpEtag);
    const storedContentType = object.httpMetadata?.contentType;
    if (storedContentType && isPreviewableImageContentType(storedContentType)) {
      headers.set("Content-Type", storedContentType);
      headers.delete("Content-Disposition");
    } else {
      headers.set("Content-Type", ATTACHMENT_POLICY.fallbackContentType);
      headers.set("Content-Disposition", "attachment");
    }
    // `private` keeps shared caches out of a membership-checked response, and `no-cache` makes the browser ask
    // again each time, so a copy does not outlive sign-out or removal on a shared machine.
    headers.set("Cache-Control", "private, no-cache");
    headers.set("X-Content-Type-Options", "nosniff");
    if (!("body" in object)) return new Response(null, { status: 304, headers });
    return new Response(object.body, { headers });
  })
  .get("/boards/:id/transfer-options", requireAuth, requireMember, async (c) => {
    const user = c.get("user");
    // A board mid access change would refuse a transfer, so it is not offered.
    const { results } = await c.env.DB.prepare(
      `SELECT boards.id AS id, boards.name AS name, boards.board_key AS key
         FROM boards
        WHERE boards.id != ?
          AND boards.pending_access_operation_id IS NULL
          AND ${boardOpenSql("boards", "?")}
        ORDER BY boards.created_at`,
    )
      .bind(c.get("board").id, user.id, user.id, user.id)
      .all<{ id: string; name: string; key: string }>();
    return c.json({ boards: results });
  })
  // Columns are read per destination, when the dialog selects one, so listing never wakes every board's DO.
  .get("/boards/:id/transfer-options/:destinationBoardId", requireAuth, requireMember, async (c) => {
    const user = c.get("user");
    const destinationBoardId = c.req.param("destinationBoardId");
    if ((await transferDestinationKey(c.env, user.id, destinationBoardId, c.get("board").id)) === null) {
      return c.json({ error: "forbidden" } as const, 403);
    }
    try {
      const columns = await boardClient(c.env, destinationBoardId).transferOptions();
      // Deleted since D1 listed it: a retry would only meet the same answer.
      if (columns === null) return c.json({ error: "destination board was deleted" } as const, 410);
      return c.json({ columns });
    } catch {
      c.header("Retry-After", "2");
      return c.json({ error: "could not read the destination board; please retry" } as const, 503);
    }
  })

  .post(
    "/boards/:id/cards/:cardId/transfer",
    requireAuth,
    requireMember,
    // A card id the boards could never hold (over 64 characters) is a 400, not a failed run.
    zValidator("param", z.object({ id: z.string(), cardId: Identifier })),
    zValidator("json", TransferCardSchema),
    async (c) => {
      const sourceBoard = c.get("board");
      const user = c.get("user");
      const sourceCardId = c.req.param("cardId");
      const { transferId, destinationBoardId, destinationColumnId } = c.req.valid("json");

      if (destinationBoardId === sourceBoard.id) {
        return c.json({ error: "destination must be another board" } as const, 400);
      }
      // A run can copy up to 250 objects / 1 GiB of R2, so a member cannot loop it.
      if (!(await underAuthLimit(c, `transfer:${user.id}`)))
        return c.json({ error: "too many requests" } as const, 429);
      const destinationKey = await transferDestinationKey(c.env, user.id, destinationBoardId, sourceBoard.id);
      if (destinationKey === null) return c.json({ error: "forbidden" } as const, 403);

      // Assignee preservation follows the same effective membership the rest of the
      // board reads use: an explicit grant, or a workspace membership while the
      // destination is workspace-access. Explicit-only would drop an assignee the
      // destination board really does admit.
      const { results: destMembers } = await c.env.DB.prepare(
        `SELECT u.id AS userId FROM boards b JOIN users u ON u.id IN (${boardMemberIdsSql("b")}) WHERE b.id = ?`,
      )
        .bind(destinationBoardId)
        .all<{ userId: string }>();
      const destMemberSet = new Set(destMembers.map((m) => m.userId));

      const ids = { transferId, sourceBoardId: sourceBoard.id, cardId: sourceCardId, destinationBoardId };
      const outcome = await runCardTransfer(
        ids,
        boardSource(c.env, ids, user.id),
        boardDestination(c.env, ids, user.id),
        destinationColumnId,
        destMemberSet,
      );
      if (outcome.kind === "refused") {
        const { status, error, code } = outcome;
        return c.json({ error, ...(code ? { code } : {}) }, status, status === 503 ? { "Retry-After": "2" } : {});
      }
      return c.json({
        boardId: destinationBoardId,
        boardKey: destinationKey,
        cardId: outcome.receipt.cardId,
        taskNumber: outcome.receipt.taskNumber,
      });
    },
  )
  // Auth and membership run before the upgrade check inside the DO, so an
  // unauthorized plain request gets 401/403 rather than 426.
  // Realtime protocol version is verified after auth and membership but before DO
  // stub access to prevent stale/incompatible clients from scanning DO SQLite rows.
  .get("/boards/:id/ws", requireAuth, requireMember, async (c) => {
    if (c.req.query("realtimeVersion") !== REALTIME_PROTOCOL_VERSION) {
      return c.json({ error: "realtime client update required" }, 409);
    }
    const board = c.get("board");
    const response = await boardClient(c.env, board.id).connect(
      c.req.raw,
      c.get("user").id,
      board.capabilities.canManageBoard,
      await requestSessionHash(c),
    );
    return recheckSessionAfterUpgrade(c, response, board.id);
  })
  .get("/presence/ws", requireAuth, async (c) => {
    if (c.req.query("realtimeVersion") !== REALTIME_PROTOCOL_VERSION) {
      return c.json({ error: "realtime client update required" }, 409);
    }
    const user = c.get("user");
    const queryTz = c.req.query("timezone")?.trim();
    let effectiveTz: string | null = null;

    if (user.timezone) {
      effectiveTz = user.timezone;
    } else if (queryTz && isValidIanaTimezone(queryTz)) {
      effectiveTz = queryTz;
    }

    const stub = c.env.PRESENCE_DO.get(c.env.PRESENCE_DO.idFromName("global"));
    // The client's `x-foxban-*` headers and its cookie are dropped before the trusted ones are set.
    const headers = upgradeHeaders(c.req.raw);
    headers.set(INTERNAL_USER_ID_HEADER, user.id);
    headers.set(INTERNAL_SESSION_HASH_HEADER, await requestSessionHash(c));
    headers.set(INTERNAL_IS_ADMIN_HEADER, isAdminEmail(c.env, user.email) ? "true" : "false");
    if (effectiveTz) headers.set(INTERNAL_TIMEZONE_HEADER, effectiveTz);
    return recheckSessionAfterUpgrade(c, await stub.fetch(new Request(c.req.raw, { headers })), null);
  })
  // Development info (ADR 0018) for the card fronts: every card's pull requests in one read, with no GitHub call and no polling.
  .get("/boards/:id/development", requireAuth, requireMember, async (c) =>
    c.json(await boardClient(c.env, c.get("board").id).boardDevelopment()),
  )
  // Development info (ADR 0018): the pull requests webhooks linked to this card. Readable with no GitHub call.
  .get("/boards/:id/cards/:cardId/development", requireAuth, requireMember, async (c) => {
    const development = await boardClient(c.env, c.get("board").id).cardDevelopment(c.req.param("cardId"));
    if (development === null) {
      return c.json({ code: "card_unavailable", error: "card not found or archived" } as const, 404);
    }
    return c.json(development);
  })
  // One card's history: the board snapshot carries none, so the card modal reads it here, newest page first.
  .get(
    "/boards/:id/cards/:cardId/activity",
    requireAuth,
    requireMember,
    zValidator("query", z.object({ before: z.coerce.number().int().positive().optional() })),
    async (c) =>
      c.json(
        await boardClient(c.env, c.get("board").id).cardActivity(
          c.req.param("cardId"),
          c.req.valid("query").before ?? null,
        ),
      ),
  )
  // One card's comments: the snapshot carries only per-card counts, so the card modal reads them here, newest page first.
  .get(
    "/boards/:id/cards/:cardId/comments",
    requireAuth,
    requireMember,
    // `<createdAt>:<id>`: an older bare-id cursor is a 400, not a 500 from the board. 15 digits stay a safe integer, which the board requires.
    zValidator(
      "query",
      z.object({
        before: z
          .string()
          .max(128)
          .regex(/^\d{1,15}:.+$/s)
          .optional(),
      }),
    ),
    async (c) =>
      c.json(
        await boardClient(c.env, c.get("board").id).cardComments(
          c.req.param("cardId"),
          c.req.valid("query").before ?? null,
        ),
      ),
  )
  // The repos a card may create its branch or pull request in (ADR 0018): the instance's, read from D1 with no GitHub call.
  .get("/boards/:id/connected-repos", requireAuth, requireMember, requireRepositoryAccess, async (c) =>
    c.json({ repos: await listConnectedRepos(c.env) }),
  )
  // Manual link (ADR 0018): a PR that names no task key, by number plus a connected repo, or by URL.
  .post(
    "/boards/:id/cards/:cardId/development/pull-requests",
    requireAuth,
    requireMember,
    requireRepositoryAccess,
    zValidator("json", ManualPullRequestLinkBodySchema, (result, c) => {
      if (!result.success)
        return c.json({ code: "invalid_pr_reference", error: "Enter a pull request URL or number." } as const, 400);
    }),
    async (c) => {
      const { pullRequest: text, repositoryId } = c.req.valid("json");
      const reference = parsePullRequestReference(text);
      if (!reference)
        return c.json({ code: "invalid_pr_reference", error: "Enter a pull request URL or number." } as const, 400);
      if (reference.owner === null && repositoryId === undefined) {
        return c.json(
          { code: "repository_required", error: "Pick the repository this pull request is in." } as const,
          400,
        );
      }
      // The picked repo is found by id: stored names go stale on a rename and are not unique, so a URL's name could
      // land on another row. Without a pick, the URL's name.
      let repository =
        repositoryId !== undefined
          ? await findConnectedRepo(c.env, { id: repositoryId })
          : await findConnectedRepo(c.env, { fullName: `${reference.owner}/${reference.repo}` });
      if (!repository) {
        // No repo picked: while any is connected, ask for it rather than call the URL's repo not connected.
        if (reference.owner !== null && repositoryId === undefined && (await listConnectedRepos(c.env)).length > 0) {
          return c.json(
            { code: "repository_required", error: "Pick the repository this pull request is in." } as const,
            400,
          );
        }
        return c.json(
          { code: "repo_not_connected", error: "That repository is not connected to foxban." } as const,
          409,
        );
      }

      // Each link mints an installation token and reads GitHub: capped per member so one cannot spend the instance's GitHub quota.
      if (!(await underAuthLimit(c, `github:${c.get("user").id}`)))
        return c.json({ error: "too many requests" } as const, 429);

      let read: Awaited<ReturnType<typeof readPullRequest>>;
      try {
        const pastedName = reference.owner !== null ? `${reference.owner}/${reference.repo}` : null;
        // The picked repo may be one GitHub no longer lets the App read; that says nothing about the repo a URL names.
        let refusal: unknown;
        read = await readPullRequest(c.env, repository, reference.number, pastedName).catch((err: unknown) => {
          const { code } = classifyPullRequestFailure(err);
          if (pastedName === null || (code !== "github_access" && code !== "pr_unavailable")) throw err;
          refusal = err;
          return "wrong_repository" as const;
        });
        // The URL is not of the picked repo: it may name another connected one (the form always sends a pick). Its live name is checked too.
        if (read === "wrong_repository" && pastedName !== null && repositoryId !== undefined) {
          const named = await findConnectedRepo(c.env, { fullName: pastedName });
          if (named && named.id !== repository.id) {
            repository = named;
            read = await readPullRequest(c.env, repository, reference.number, pastedName);
          }
        }
        if (read === "wrong_repository" && refusal !== undefined) throw refusal;
      } catch (err) {
        const failure = classifyPullRequestFailure(err);
        if (failure.retryAfterMs !== null) c.header("Retry-After", String(Math.ceil(failure.retryAfterMs / 1000)));
        return c.json({ code: failure.code, error: failure.message }, PULL_REQUEST_FAILURE_STATUS[failure.code]);
      }
      if (read === null)
        return c.json({ code: "github_unconfigured", error: "GitHub App integration is not configured" } as const, 503);
      if (read === "wrong_repository" || read.baseRepositoryId !== repository.id) {
        return c.json(
          { code: "wrong_repository", error: `#${reference.number} targets another repository.` } as const,
          409,
        );
      }

      const result = await boardClient(c.env, c.get("board").id).changeCardLink(
        c.get("user").id,
        c.req.param("cardId"),
        { link: read.pullRequest },
      );
      return answerLinkChange(c, result);
    },
  )
  // Unlink: removes the link and records a tombstone so key matching skips this PR for this card.
  .delete(
    "/boards/:id/cards/:cardId/development/pull-requests/:repositoryId/:number",
    requireAuth,
    requireMember,
    async (c) => {
      const repositoryId = Number(c.req.param("repositoryId"));
      const number = Number(c.req.param("number"));
      if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0 || !Number.isSafeInteger(number) || number <= 0) {
        return c.json({ code: "invalid_pr_reference", error: "Enter a pull request URL or number." } as const, 400);
      }
      const result = await boardClient(c.env, c.get("board").id).changeCardLink(
        c.get("user").id,
        c.req.param("cardId"),
        { unlink: { repositoryId, number } },
      );
      return answerLinkChange(c, result);
    },
  )
  // Unlink a branch the same way: the card drops it and a tombstone keeps key matching from linking it again. The name is URL-encoded (it may hold slashes).
  .delete(
    "/boards/:id/cards/:cardId/development/branches/:repositoryId/:name",
    requireAuth,
    requireMember,
    async (c) => {
      const repositoryId = Number(c.req.param("repositoryId"));
      if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
        return c.json({ code: "invalid_branch_reference", error: "invalid branch" } as const, 400);
      }
      const result = await boardClient(c.env, c.get("board").id).changeCardLink(
        c.get("user").id,
        c.req.param("cardId"),
        { unlinkBranch: { repositoryId, name: c.req.param("name") } },
      );
      return answerLinkChange(c, result);
    },
  )
  // Write-back (ADR 0018): the task-key branch in a connected repo the card picks. The card links it at once: a branch that already exists sends no `create` webhook.
  .post(
    "/boards/:id/cards/:cardId/development/create-branch",
    requireAuth,
    requireMember,
    requireRepositoryAccess,
    zValidator("json", RepositoryChoiceSchema),
    async (c) => {
      // Mints an installation token and makes several GitHub calls: capped per member, like a manual link.
      if (!(await underAuthLimit(c, `github:${c.get("user").id}`)))
        return c.json({ error: "too many requests" } as const, 429);
      const board = c.get("board");
      const prepared = await prepareInstanceWrite(c, c.req.param("cardId"), c.req.valid("json").repositoryId);
      if ("refusal" in prepared) return prepared.refusal;
      const { app, cardContext } = prepared;
      const branchName = `${board.key.toLowerCase()}-${cardContext.taskNumber}`;

      try {
        const observedAt = Date.now();
        const token = await createInstallationToken(
          c.env.GITHUB_API_BASE,
          app.appId,
          app.privateKey,
          prepared.repository.installationId,
          [prepared.repository.id],
        );
        const { repository, defaultBranch: defaultBranchName } = await liveRepository(
          c.env,
          token,
          prepared.repository,
        );
        const defaultBranch = await getBranchHead(
          c.env.GITHUB_API_BASE,
          token,
          `${repository.owner}/${repository.name}`,
          defaultBranchName,
        );
        if (!defaultBranch) return c.json({ error: "default branch head not found" } as const, 502);

        const refusal = await checkGitHubWrite(c, cardContext, repository);
        if (refusal) return refusal;

        const branch = await createBranchRef(
          c.env.GITHUB_API_BASE,
          token,
          repository.owner,
          repository.name,
          branchName,
          defaultBranch,
        );
        await writeBranch(
          c.env,
          { id: repository.id, fullName: `${repository.owner}/${repository.name}` },
          branchName,
          branch,
          observedAt,
          new Map([[board.id, [cardContext.taskNumber]]]),
          true,
        );
        return c.json({ name: branchName, url: branch.url });
      } catch (err) {
        // GitHub will not take this name (a ruleset, or `fox-5/x` already exists): its own words, not a "transient" error.
        if (err instanceof GitHubApiError && !(err instanceof InstallationTokenError) && err.status === 422) {
          return c.json({ error: err.message.slice(0, 200) } as const, 409);
        }
        return githubWriteFailure(c, err);
      }
    },
  )
  // Write-back (ADR 0018): the pull request from the task branch, against the live default branch. The installation token makes foxban[bot] the author; the body names the member.
  // The card links it at once: one that already exists sends no `opened` event, and after an unlink no event links it.
  .post(
    "/boards/:id/cards/:cardId/development/create-pull-request",
    requireAuth,
    requireMember,
    requireRepositoryAccess,
    zValidator("json", RepositoryChoiceSchema),
    async (c) => {
      if (!(await underAuthLimit(c, `github:${c.get("user").id}`)))
        return c.json({ error: "too many requests" } as const, 429);
      const board = c.get("board");
      const prepared = await prepareInstanceWrite(c, c.req.param("cardId"), c.req.valid("json").repositoryId);
      if ("refusal" in prepared) return prepared.refusal;
      const { app, cardContext } = prepared;
      const taskBranch = `${board.key.toLowerCase()}-${cardContext.taskNumber}`;
      const taskKey = `${board.key}-${cardContext.taskNumber}`;

      try {
        const token = await createInstallationToken(
          c.env.GITHUB_API_BASE,
          app.appId,
          app.privateKey,
          prepared.repository.installationId,
          [prepared.repository.id],
        );
        const { repository, defaultBranch } = await liveRepository(c.env, token, prepared.repository);
        // The task branch unless the card links only others here (one someone named themselves, or from the board it moved from): then the latest of those.
        const linked =
          (await boardClient(c.env, board.id).cardDevelopment(c.req.param("cardId")))?.branches.filter(
            (branch) => branch.repositoryId === repository.id,
          ) ?? [];
        const branchName = linked.some((branch) => branch.name === taskBranch)
          ? taskBranch
          : (linked[0]?.name ?? taskBranch);
        const answerLinked = async (pr: PullRequestFields) => {
          const pullRequest = toDevelopmentPullRequest(
            { id: repository.id, fullName: `${repository.owner}/${repository.name}` },
            pr,
          );
          const result = await boardClient(c.env, board.id).changeCardLink(c.get("user").id, c.req.param("cardId"), {
            link: pullRequest,
          });
          return result.ok
            ? c.json({ number: pullRequest.number, url: pullRequest.url, state: pullRequest.state })
            : answerLinkChange(c, result);
        };
        const existing = await getPullRequestForBranch(
          c.env.GITHUB_API_BASE,
          token,
          repository.owner,
          repository.name,
          branchName,
        );
        if (existing) return await answerLinked(existing);
        if (
          !(await getBranchHead(c.env.GITHUB_API_BASE, token, `${repository.owner}/${repository.name}`, branchName))
        ) {
          return c.json({ error: `branch ${branchName} does not exist` } as const, 409);
        }

        // One line, with `@` broken, so a display name can neither add lines to the body nor mention people on GitHub.
        const opener = c.get("user").name.replace(/\s+/g, " ").trim().replaceAll("@", "@​");
        const body = `Foxban: ${appOrigin(c.env, c.req.url)}/board/${board.key}?card=${taskKey}\n\nOpened by ${opener}`;

        const refusal = await checkGitHubWrite(c, cardContext, repository);
        if (refusal) return refusal;

        const opened = await openPullRequest(c.env, token, repository, {
          title: `${taskKey}: ${cardContext.title}`,
          head: branchName,
          base: defaultBranch,
          body,
        });
        if ("error" in opened) return c.json({ error: opened.error } as const, opened.status);
        return await answerLinked(opened.pr);
      } catch (err) {
        return githubWriteFailure(c, err);
      }
    },
  );

export { BoardDO } from "./board-do";
export { PresenceDO } from "./presence-do";
export type AppType = typeof app;

const worker: ExportedHandler<Env> = {
  fetch(request, env, ctx) {
    return app.fetch(request, env, ctx);
  },
  scheduled(controller, env, ctx) {
    // Backfill has its own cron, so a drain the CPU limit kills never cuts off access-change recovery.
    // Everything this minute's invocation runs shares one 50-query D1 budget on the free plan (see RECOVERY_OPERATION_LIMIT).
    if (controller.cron === "* * * * *") {
      ctx.waitUntil(recoverAccessChanges(env));
      // Sign-ins sweep too, but a quiet instance must still close expired sessions' sockets.
      ctx.waitUntil(sweepExpiredSessions(env, ctx));
      ctx.waitUntil(pruneAgentCredentials(env));
      // One bounded DELETE: every password attempt against a new address adds a row, so a daily pass could not keep up.
      ctx.waitUntil(pruneLoginFailures(env));
    } else if (controller.cron === "*/2 * * * *") {
      ctx.waitUntil(drainBackfill(env));
    } else if (controller.cron === "17 3 * * *") {
      ctx.waitUntil(reconcileAttachmentObjects(env));
    } else {
      // These strings are copied from wrangler.jsonc `triggers.crons`: a trigger changed there alone lands here.
      console.error(`[scheduled] no handler for cron "${controller.cron}"`);
    }
  },
};

export default worker;
