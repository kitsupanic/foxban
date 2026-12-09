import type { BoardAccessMode, BoardCapabilities, BoardColor, BoardIcon, WorkspaceRole } from "@foxban/shared";
import { createMiddleware } from "hono/factory";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Context } from "hono";
import { GITHUB_FETCH_TIMEOUT_MS, GITHUB_LOGIN_RE, githubFetch } from "./github";
import { boardClient } from "./board-client";
import { base64Url, fromBase64, toBase64 } from "./base64url";
import { REVOKE_SESSIONS_PATH, type SessionRevocation } from "./session-revocation";

/** The signed-in user, as identified by the session cookie. */
export type SessionUser = {
  id: string;
  email: string;
  name: string;
  githubLogin: string | null;
  avatarVersion: string | null;
  timezone: string | null;
  /** False for an account made with GitHub that has not set one yet (`NO_PASSWORD_HASH`). */
  hasPassword: boolean;
};

/** The user as sent to the client: session identity plus the admin verdict. */
type AuthUser = SessionUser & { isAdmin: boolean };

/** A board row from D1 (board *content* lives in the DO, never here). */
export type BoardRow = {
  id: string;
  name: string;
  key: string;
  ownerId: string;
  icon: BoardIcon;
  color: BoardColor;
  workspaceId: string;
  workspaceName: string;
  accessMode: BoardAccessMode;
  accessVersion: number;
  capabilities: BoardCapabilities;
  /**
   * True when the viewer opens this Private board only because they administer its
   * workspace: they are neither its owner nor a board member. The page uses it to
   * say so; it grants nothing.
   */
  viaWorkspaceAdmin: boolean;
};

export interface RawBoardRecord {
  id: string;
  name: string;
  key: string;
  ownerId: string;
  icon: BoardIcon;
  color: BoardColor;
  workspaceId: string;
  workspaceName: string;
  accessMode: BoardAccessMode;
  accessVersion: number;
  explicitRole?: "member" | "manager" | null;
  workspaceRole?: WorkspaceRole | null;
  operatorAccess?: number;
  ownerAccess?: number;
  pendingAccessOperationId?: string | null;
}

/**
 * A board row plus the one piece of live policy state a Worker read must answer
 * with rather than act through: while a reserved access change holds this board,
 * its protected surface is unavailable and its metadata answer is "retry", not a
 * grant. It comes from the same authorization-bearing query as the row itself, so
 * the two describe one instant instead of a read and a later fence.
 */
type AccessibleBoard = BoardRow & { pendingAccessChange: boolean };

/**
 * What a board-access decision reads about one viewer and one board. `explicitRole`
 * is the viewer's board_members row and `workspaceRole` their membership of the
 * board's workspace; null or undefined means none.
 */
type BoardAccessFacts = {
  operator: boolean;
  owner: boolean;
  accessMode: string;
  explicitRole: string | null | undefined;
  workspaceRole: string | null | undefined;
};

/**
 * The board-open rule of ADR 0019 (a creator opens a board only while in its workspace), in TS. `boardOpenSql` is the same rule in SQL.
 * The creator opens only while still a member of the board's workspace (`workspaceRole`), as they manage
 * only then; one who was removed or left keeps only what a `board_members` row gives any guest.
 */
export function canOpenBoard(f: BoardAccessFacts): boolean {
  return (
    f.operator ||
    (f.owner && f.workspaceRole != null) ||
    f.explicitRole != null ||
    f.workspaceRole === "admin" ||
    (f.accessMode === "workspace" && f.workspaceRole != null)
  );
}

/**
 * Manage rights (ADR 0019), in TS. `boardManageSql` is the same rule in SQL. The creator
 * and an explicit board manager manage only while still a member of the board's workspace
 * (`workspaceRole`): one who was removed or left and still has a `board_members` row opens
 * the board (`canOpenBoard`) but does not manage it.
 */
export function canManageBoard(f: BoardAccessFacts): boolean {
  return (
    f.operator || ((f.owner || f.explicitRole === "manager") && f.workspaceRole != null) || f.workspaceRole === "admin"
  );
}

/**
 * The board-open rule of ADR 0019 as one SQL condition: the viewer
 * has a board_members row on `board`, or is a member of its workspace who owns it, administers it,
 * or reaches it while it is a Workspace board. Every query that decides who opens a board builds
 * its condition here, so the rule has one copy.
 *
 * `board` is the boards alias in scope. `viewer` is a SQL expression for the user
 * id (`?` or a column); it appears 3 times, so `?` takes 3 binds of the same id.
 * `operator` is an optional SQL term OR'd in first (its binds come first): sites
 * differ on purpose about when an instance Admin counts, so each passes its own.
 */
export function boardOpenSql(board: string, viewer: string, operator?: string): string {
  return `(${operator ? `${operator} OR ` : ""}EXISTS(SELECT 1 FROM board_members open_bm WHERE open_bm.board_id=${board}.id AND open_bm.user_id=${viewer})
    OR EXISTS(SELECT 1 FROM workspace_members open_wm WHERE open_wm.workspace_id=${board}.workspace_id AND open_wm.user_id=${viewer} AND (${board}.access_mode='workspace' OR open_wm.role='admin' OR ${board}.owner_id=${viewer})))`;
}

/**
 * Manage rights (ADR 0019) as one SQL condition: a member of the board's workspace who
 * administers it, created the board or is an explicit board manager (`canManageBoard`).
 * Arguments and binds as in `boardOpenSql`; `viewer` appears 3 times.
 */
export function boardManageSql(board: string, viewer: string, operator?: string): string {
  return `(${operator ? `${operator} OR ` : ""}EXISTS(SELECT 1 FROM workspace_members manage_wm WHERE manage_wm.workspace_id=${board}.workspace_id AND manage_wm.user_id=${viewer}
      AND (manage_wm.role='admin' OR ${board}.owner_id=${viewer} OR EXISTS(SELECT 1 FROM board_members manage_bm WHERE manage_bm.board_id=${board}.id AND manage_bm.user_id=${viewer} AND manage_bm.role='manager'))))`;
}

/**
 * Effective board membership as one SQL condition: `member` has a board_members
 * row on `board`, or is a member of its workspace while it is a Workspace board.
 * The member list, assignee eligibility and transfer assignee preservation all
 * read this relation. Unlike `boardOpenSql`, an admin of the workspace is not a
 * member of a Restricted board, and owner and operator do not count.
 *
 * `board` is the boards alias in scope. `member` is a SQL expression for the user
 * id (`?` or a column); it appears 2 times, so `?` takes 2 binds of the same id.
 */
export function boardMemberSql(board: string, member: string): string {
  return `(EXISTS(SELECT 1 FROM board_members member_bm WHERE member_bm.board_id=${board}.id AND member_bm.user_id=${member})
    OR (${board}.access_mode='workspace' AND EXISTS(SELECT 1 FROM workspace_members member_wm WHERE member_wm.workspace_id=${board}.workspace_id AND member_wm.user_id=${member})))`;
}

/**
 * The same relation as `boardMemberSql`, as a subquery of the member ids of `board`.
 * Use it to list members (`users.id IN (...)`): it reads the board's own membership
 * rows by primary key instead of testing every user.
 */
export function boardMemberIdsSql(board: string): string {
  return `SELECT member_bm.user_id FROM board_members member_bm WHERE member_bm.board_id=${board}.id
    UNION SELECT member_wm.user_id FROM workspace_members member_wm WHERE ${board}.access_mode='workspace' AND member_wm.workspace_id=${board}.workspace_id`;
}

export function toBoardRow(raw: RawBoardRecord): BoardRow {
  const operator = raw.operatorAccess === 1;
  const canManage = canManageBoard({
    operator,
    owner: raw.ownerAccess === 1,
    accessMode: raw.accessMode,
    explicitRole: raw.explicitRole,
    workspaceRole: raw.workspaceRole,
  });
  return {
    id: raw.id,
    name: raw.name,
    key: raw.key,
    ownerId: raw.ownerId,
    icon: raw.icon,
    color: raw.color,
    workspaceId: raw.workspaceId,
    workspaceName: raw.workspaceName,
    accessMode: raw.accessMode,
    accessVersion: raw.accessVersion,
    capabilities: {
      canManageBoard: canManage,
      canUseRepositories: operator || raw.workspaceRole != null,
    },
    viaWorkspaceAdmin:
      raw.accessMode === "restricted" &&
      raw.workspaceRole === "admin" &&
      raw.explicitRole == null &&
      raw.ownerAccess !== 1,
  };
}

export const BOARD_SELECT_COLS = `
  boards.id AS id,
  boards.name AS name,
  boards.board_key AS key,
  boards.owner_id AS ownerId,
  boards.icon AS icon,
  boards.color AS color,
  boards.workspace_id AS workspaceId,
  (SELECT name FROM workspaces WHERE workspaces.id=boards.workspace_id) AS workspaceName,
  boards.access_mode AS accessMode,
  boards.access_version AS accessVersion,
  boards.pending_access_operation_id AS pendingAccessOperationId
`;
export type AppEnv = {
  Bindings: Env;
  Variables: { user: SessionUser; board: AccessibleBoard };
};

const SESSION_COOKIE = "session";
export const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 30 * DAY_MS;

/**
 * One of our cookies as this request names it, with the attributes that name needs. It is `__Host-<name>`, which a browser
 * keeps only when this host set it Secure, with Path=/ and no Domain: a sibling subdomain can set a `Domain=<parent>` cookie,
 * but never one of these, so it cannot fix a victim's session to its own account or plant a GitHub flow state. Only a
 * loopback host (local development, where a Secure cookie over http would be dropped) keeps the bare name; a real host
 * answering plain http never authenticates, since a browser will not store a Secure cookie there. Every set, read and
 * delete of these cookies names them through this, so a real host never reads the bare name.
 */
export const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
export function hostCookie(c: Context, name: string) {
  const secure = !LOOPBACK_HOSTS.has(new URL(c.req.url).hostname);
  return {
    name: secure ? `__Host-${name}` : name,
    attributes: { httpOnly: true, sameSite: "Lax", path: "/", secure } as const,
  };
}

/** The request's session cookie value, if it carries one. */
function readSessionCookie(c: Context): string | undefined {
  return getCookie(c, hostCookie(c, SESSION_COOKIE).name);
}

/**
 * PBKDF2 over WebCrypto: the Workers runtime has no bcrypt/argon2, and pulling
 * a JS implementation in would be both slower and unaudited.
 */
const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const HASH_BITS = 256;

const encoder = new TextEncoder();

/**
 * `timingSafeEqual` is a workerd extension to SubtleCrypto, so it is absent from
 * the standard type this file also gets checked against (the web app imports
 * `AppType` from here). Optional-with-fallback keeps both programs honest.
 */
const subtle: SubtleCrypto & {
  timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean;
} = crypto.subtle;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomHex(byteLength: number): string {
  return hex(crypto.getRandomValues(new Uint8Array(byteLength)));
}

/**
 * Invite tokens are 32 random bytes in base64url: URL-safe without escaping, so
 * a token survives being pasted into `/signup?invite=…` unchanged.
 */
export function createInviteToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return base64Url(bytes);
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return hex(new Uint8Array(digest));
}

/**
 * The exact addresses in `ADMIN_EMAILS`, a comma-separated list, lower case. A `*@domain`
 * entry is skipped, never matched: nobody verifies an email, so a domain pattern would let
 * any stranger sign up as an admin.
 */
export function adminEmails(env: Env): string[] {
  return (env.ADMIN_EMAILS?.split(",") ?? [])
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry && !entry.startsWith("*@"));
}

/**
 * Admins are configured, not stored: an address listed in `ADMIN_EMAILS`, matched
 * case-insensitively. Keeping it in the environment means the first account on a
 * fresh deployment can sign up without an invite that nobody could have minted yet.
 */
export function isAdminEmail(env: Env, email: string): boolean {
  const candidate = email.trim().toLowerCase();
  return candidate !== "" && adminEmails(env).includes(candidate);
}

/** Configured `APP_ORIGIN`, or the request's own origin when it is unset or empty. */
export function appOrigin(env: Env, requestUrl: string): string {
  return env.APP_ORIGIN?.trim() || new URL(requestUrl).origin;
}

/** `MCP_API_ORIGIN`, falling back to `appOrigin`. */
export function mcpOrigin(env: Env, requestUrl: string): string {
  // Optional and absent from the generated Env when the config leaves it out.
  return (env as { MCP_API_ORIGIN?: string }).MCP_API_ORIGIN?.trim() || appOrigin(env, requestUrl);
}

export function toAuthUser(env: Env, user: SessionUser): AuthUser {
  return { ...user, isAdmin: isAdminEmail(env, user.email) };
}

/** A GitHub account as the sign-in code identifies it. */
type GitHubAccount = {
  id: number;
  login: string;
  /**
   * The account's verified e-mail addresses, lower case, the primary one first; null when GitHub would not
   * say (the App lacks "Email addresses: read", or the call failed). A separate call, so only signup pays
   * for it, and made with the user's token, which never leaves this function.
   */
  verifiedEmails: () => Promise<string[] | null>;
};

/**
 * The instance GitHub App's user sign-in code → the GitHub account behind it
 * (numeric id and login name), or null for any failure (bad code, network error,
 * malformed response). `redirectUri` must be the callback the code was issued for.
 * The bases are env so dev/e2e can point at a local stub; production values are
 * github.com / api.github.com.
 */
export async function fetchGitHubUser(
  env: Env,
  app: { clientId: string; clientSecret: string },
  code: string,
  redirectUri: string,
): Promise<GitHubAccount | null> {
  try {
    const tokenResponse = await fetch(`${env.GITHUB_OAUTH_BASE}/login/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_id: app.clientId,
        client_secret: app.clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
    });
    if (!tokenResponse.ok) return null;
    const { access_token, error } = (await tokenResponse.json()) as { access_token?: string; error?: unknown };
    // GitHub answers a refused exchange with 200 and an error code. `incorrect_client_credentials` means the stored
    // client secret is stale (an Admin pastes the new one on the GitHub page). Only GitHub's error code is logged,
    // never the secret or the sign-in code.
    if (typeof error === "string") console.warn(`GitHub refused the sign-in code exchange: ${error.slice(0, 64)}`);
    if (!access_token) return null;
    // Any failure throws into the catch below, which answers null.
    const { id, login } = await githubFetch<{ id?: unknown; login?: unknown }>(`${env.GITHUB_API_BASE}/user`, {
      token: access_token,
    });
    if (typeof login !== "string" || !GITHUB_LOGIN_RE.test(login) || !Number.isSafeInteger(id) || (id as number) <= 0)
      return null;
    const verifiedEmails = async () => {
      try {
        const list = await githubFetch<unknown>(`${env.GITHUB_API_BASE}/user/emails`, { token: access_token });
        if (!Array.isArray(list)) return null;
        const verified = list.filter(
          (item): item is { email: string; primary?: unknown } =>
            item?.verified === true && typeof item.email === "string" && item.email.length <= 254,
        );
        // Primary first: it is the address the new account keeps.
        return verified
          .sort((a, b) => Number(b.primary === true) - Number(a.primary === true))
          .map((item) => item.email.trim().toLowerCase());
      } catch {
        return null;
      }
    };
    return { id: id as number, login, verifiedEmails };
  } catch {
    return null;
  }
}

async function derive(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, HASH_BITS);
  return new Uint8Array(bits);
}

/** Stored form: `pbkdf2:<iterations>:<salt b64>:<hash b64>`. */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const hash = await derive(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2:${PBKDF2_ITERATIONS}:${toBase64(salt)}:${toBase64(hash)}`;
}

/**
 * Never throws: a stored hash that is not decodable base64 (hand-edited row, a
 * future scheme) is a failed verification, not a 500 on the login route.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iterations, salt, hash] = stored.split(":");
  if (scheme !== "pbkdf2" || !iterations || !salt || !hash) return false;
  const rounds = Number.parseInt(iterations, 10);
  if (!Number.isInteger(rounds) || rounds < 1) return false;

  let expected: Uint8Array<ArrayBuffer>;
  let actual: Uint8Array<ArrayBuffer>;
  try {
    expected = fromBase64(hash);
    actual = await derive(password, fromBase64(salt), rounds);
  } catch {
    return false;
  }

  if (expected.length !== actual.length) return false;
  if (subtle.timingSafeEqual) return subtle.timingSafeEqual(expected, actual);
  // Accumulate the difference instead of returning early, so the comparison
  // takes the same time whatever the mismatch is.
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected[i]! ^ actual[i]!;
  return diff === 0;
}

/**
 * Verifies `candidate` against `userId`'s stored password hash. Returns the exact
 * stored hash string on success so callers can use it in compare-and-set queries,
 * or `null` when it does not match (missing user, malformed hash, mismatch). A D1
 * failure throws, so it answers 500 rather than counting as a wrong password.
 */
export async function verifyUserPassword(env: Env, userId: string, candidate: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT password_hash AS passwordHash FROM users WHERE id = ?")
    .bind(userId)
    .first<{ passwordHash: string }>();
  if (!row?.passwordHash) return null;
  return (await verifyPassword(candidate, row.passwordHash)) ? row.passwordHash : null;
}

/**
 * `users.password_hash` of an account created through GitHub and not yet given a password: no PBKDF2
 * scheme, so `verifyPassword` never matches it and no password signs in. The marker for "has no password", kept
 * in the NOT NULL column rather than a nullable one, so nothing that reads the column has to learn a new case.
 */
export const NO_PASSWORD_HASH = "*";

/** The `users` columns of a `SessionUser`. D1 has no boolean: `hasPassword` comes back 0/1, so read rows through `toSessionUser`. */
export const SESSION_USER_COLS = `users.id AS id, users.email AS email, users.name AS name,
  users.github_login AS githubLogin, users.avatar_version AS avatarVersion, users.timezone AS timezone,
  users.password_hash != '${NO_PASSWORD_HASH}' AS hasPassword`;

export type SessionUserRow = Omit<SessionUser, "hasPassword"> & { hasPassword: number };

export function toSessionUser(row: SessionUserRow): SessionUser {
  return { ...row, hasPassword: row.hasPassword === 1 };
}

/** An unspent signup or workspace invite stops working this long after it was made, so a link that leaked long ago lets nobody in. */
export const INVITE_TTL_MS = 7 * DAY_MS;

/** An invite a signup may claim, bound as (token hash, oldest live created_at, admin emails JSON). */
export const SPENDABLE_INVITE = `token_hash = ? AND used_at IS NULL AND created_at > ?
  AND EXISTS (SELECT 1 FROM users creator WHERE creator.id = invites.created_by AND creator.email IN (SELECT value FROM json_each(?)))`;

/**
 * Spends `invite` and inserts the user in one D1 batch, so a token is never spent without its user nor a
 * user created without a token: the UPDATE claims the token only while it is unspent and its creator is still
 * a configured admin, and the INSERT's EXISTS sees that claim only if it landed. The table holds
 * only the token's hash. Resolves false when the invite was not spendable, whatever the reason. A failing
 * INSERT (duplicate email or GitHub id) throws, and the batch rolls the claim back with it.
 */
export async function createUserWithInvite(
  env: Env,
  invite: string,
  user: { id: string; email: string; name: string; passwordHash: string; githubLogin?: string; githubUserId?: number },
  now: number,
): Promise<boolean> {
  const tokenHash = await sha256Hex(invite);
  const [claim] = await env.DB.batch([
    env.DB.prepare(`UPDATE invites SET used_by = ?, used_at = ? WHERE ${SPENDABLE_INVITE}`).bind(
      user.id,
      now,
      tokenHash,
      now - INVITE_TTL_MS,
      JSON.stringify(adminEmails(env)),
    ),
    env.DB.prepare(
      `INSERT INTO users (id, email, name, password_hash, created_at, github_login, github_user_id)
       SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM invites WHERE token_hash = ? AND used_by = ? AND used_at = ?)`,
    ).bind(
      user.id,
      user.email,
      user.name,
      user.passwordHash,
      now,
      user.githubLogin ?? null,
      user.githubUserId ?? null,
      tokenHash,
      user.id,
      now,
    ),
  ]);
  return claim?.meta.changes === 1;
}

/**
 * Signing up with GitHub: email signup's invite gate, with the GitHub account standing in for the
 * email and password. Resolves the new user's id, or why there is none:
 * - `exists`: a verified GitHub address is already a foxban account's. Never linked automatically, since
 *   whoever controls that address on GitHub could otherwise take the account over.
 * - `unlinked`: no spendable invite (missing, unknown or spent, indistinguishably, like email signup).
 * - `error`: GitHub would not list the addresses, no non-Admin address is left for the account, or a concurrent signup won the same address or GitHub id.
 */
export async function signUpWithGitHub(
  env: Env,
  account: GitHubAccount,
  invite: string | undefined,
): Promise<{ ok: true; userId: string } | { ok: false; problem: "exists" | "unlinked" | "error" }> {
  const emails = await account.verifiedEmails();
  if (emails === null) return { ok: false, problem: "error" };
  const taken = await env.DB.prepare("SELECT 1 FROM users WHERE email IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(emails))
    .first();
  if (taken) return { ok: false, problem: "exists" };
  if (!invite) return { ok: false, problem: "unlinked" };

  // Admin is derived from the address, and signing up with GitHub never grants it: an account whose address is
  // on the admin list (or with no verified address at all) gets GitHub's private no-reply address instead.
  const email =
    emails[0] !== undefined && !isAdminEmail(env, emails[0])
      ? emails[0]
      : `${account.id}+${account.login.toLowerCase()}@users.noreply.github.com`;
  // A list that names the no-reply address itself leaves no safe address: refuse.
  if (isAdminEmail(env, email)) return { ok: false, problem: "error" };
  const userId = crypto.randomUUID();
  try {
    const created = await createUserWithInvite(
      env,
      invite,
      {
        id: userId,
        email,
        name: account.login,
        passwordHash: NO_PASSWORD_HASH,
        githubLogin: account.login,
        githubUserId: account.id,
      },
      Date.now(),
    );
    return created ? { ok: true, userId } : { ok: false, problem: "unlinked" };
  } catch (error) {
    if (String(error).includes("UNIQUE constraint failed")) return { ok: false, problem: "error" };
    throw error;
  }
}

/**
 * Creates a session row for `userId` and puts a new random id in the response cookie. The row is keyed by that id's SHA-256, so a read of D1 is no sign-in.
 * A `guard` makes the insert conditional on what the caller verified still being true in the same statement, so a password change or a GitHub
 * disconnect that commits in between wins: `passwordHash` is the stored hash the password matched, `githubUserId` the id the account is linked to.
 * Resolves false, with nothing created, when the guard no longer holds.
 */
export async function startSession(
  c: Context<AppEnv>,
  userId: string,
  guard?: { passwordHash: string } | { githubUserId: number },
): Promise<boolean> {
  const now = Date.now();
  const id = randomHex(32);
  const rowId = await sha256Hex(id);
  const [inserted, trimmed] = await c.env.DB.batch<{ id: string }>([
    guard === undefined
      ? c.env.DB.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)").bind(
          rowId,
          userId,
          now + SESSION_TTL_MS,
        )
      : c.env.DB.prepare(
          // The column is one of two literals, never input.
          `INSERT INTO sessions (id, user_id, expires_at)
           SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND ${"passwordHash" in guard ? "password_hash" : "github_user_id"} = ?)`,
        ).bind(
          rowId,
          userId,
          now + SESSION_TTL_MS,
          userId,
          "passwordHash" in guard ? guard.passwordHash : guard.githubUserId,
        ),
    // Every row gets the same TTL, so the latest expiry is the newest sign-in: a user keeps their newest
    // `SESSIONS_PER_USER`, and a loop of sign-ins cannot grow the table.
    c.env.DB.prepare(
      // At most `REVOKE_HASH_CAP` per sign-in, the most one revocation names; later sign-ins trim the rest.
      `DELETE FROM sessions WHERE id IN
         (SELECT id FROM sessions WHERE user_id = ?1 ORDER BY expires_at DESC, id DESC LIMIT ?3 OFFSET ?2)
       RETURNING id`,
    ).bind(userId, SESSIONS_PER_USER, REVOKE_HASH_CAP),
  ]);
  const ended = trimmed?.results.map((row) => row.id) ?? [];
  // A trimmed row may still hold sockets. Its fan-out takes the place of the sweep's below: one user's
  // fan-out per invocation (see `SWEEP_BATCH`), and a trim already removes at least the row this sign-in adds.
  if (ended.length > 0) revokeRealtimeSessions(c.env, c.executionCtx, userId, { sessionHashes: ended });
  if (inserted?.meta.changes !== 1) return false;
  // Expired rows are already rejected on read; sweeping them here keeps the table from growing forever, and closes
  // the sockets they still hold. Each sign-in sweeps as many rows as it adds and the cron sweeps more (see
  // `SWEEP_BATCH`). Lazy: only a sweep that ends a row touches the context.
  if (ended.length === 0)
    await sweepExpiredSessions(c.env, { waitUntil: (work) => c.executionCtx.waitUntil(work) }, now, SWEEP_BATCH.signIn);
  const cookie = hostCookie(c, SESSION_COOKIE);
  setCookie(c, cookie.name, id, { ...cookie.attributes, maxAge: SESSION_TTL_MS / 1000 });
  return true;
}

/** The most live sessions one user keeps; a sign-in past it ends their oldest. */
const SESSIONS_PER_USER = 50;

/** The most session hashes one revocation names (`SessionRevocationSchema`). */
const REVOKE_HASH_CAP = 100;

/**
 * The most expired rows one sweep ends. Each user among them costs a revocation fan-out of up to `REVOKE_CALL_CAP`
 * calls in the same invocation, and the cap is the whole subrequest margin of one: two users' fan-outs
 * could run past it, and a row is deleted before its fan-out runs, so a call refused there would close nothing and
 * never be retried. So one sweep ends one row, one user's sockets: a sign-in, which adds one row, ends one, and the
 * minute cron ends one more.
 */
const SWEEP_BATCH = { signIn: 1, cron: 1 } as const;

/**
 * Deletes up to `limit` expired session rows, oldest first, and closes the sockets they still hold:
 * a socket is checked once at upgrade, so an expired row alone would leave it open past the 30 days. Sign-in calls
 * it; a cron may too. Housekeeping, so it never throws: a failure is logged and the caller carries on.
 */
export async function sweepExpiredSessions(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  now = Date.now(),
  limit: number = SWEEP_BATCH.cron,
): Promise<void> {
  try {
    const { results } = await env.DB.prepare(
      `DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)
       RETURNING id, user_id AS userId`,
    )
      .bind(now, limit)
      .all<{ id: string; userId: string }>();
    const byUser = new Map<string, string[]>();
    for (const { id, userId } of results) byUser.set(userId, [...(byUser.get(userId) ?? []), id]);
    for (const [userId, sessionHashes] of byUser) revokeRealtimeSessions(env, ctx, userId, { sessionHashes });
  } catch (error) {
    console.warn("[session] could not sweep expired sessions:", error instanceof Error ? error.message : error);
  }
}

export async function endSession(c: Context<AppEnv>): Promise<void> {
  if (readSessionCookie(c)) {
    const hash = await requestSessionHash(c);
    const ended = await c.env.DB.prepare("DELETE FROM sessions WHERE id = ? RETURNING user_id AS userId")
      .bind(hash)
      .first<{ userId: string }>();
    // The row is gone, so the session's open sockets must go too.
    if (ended) revokeRealtimeSessions(c.env, c.executionCtx, ended.userId, { sessionHashes: [hash] });
  }
  const cookie = hostCookie(c, SESSION_COOKIE);
  deleteCookie(c, cookie.name, cookie.attributes);
}

/** The SHA-256 of the request's session cookie: the `sessions.id` row key, and how a socket names its session to a Durable Object without handing it the bearer secret. */
export function requestSessionHash(c: Context<AppEnv>): Promise<string> {
  return sha256Hex(readSessionCookie(c) ?? "");
}

/** How long one board (or the presence object) may take to close the sockets a revocation names. */
const REVOKE_CALL_TIMEOUT_MS = 5_000;
/** Revocation calls in flight at once. */
const REVOKE_BATCH = 25;
/**
 * The most Durable Object calls one revocation makes, retries included. An assumption, not a measurement: a Worker
 * invocation may make at least 1000 subrequests on the paid plan, the D1 reads count against the same budget, and
 * 500 leaves that margin. A board past the cap is logged by id, not skipped silently.
 */
const REVOKE_CALL_CAP = 500;
/** How many ids a revocation's warning names; the count is always whole. */
const REVOKE_LOGGED_IDS = 100;

/** One Durable Object's answer to a revocation, a board's when `boardId` is set and the PresenceDO's when null: true only when it answered 2xx. */
async function revokeOn(env: Env, boardId: string | null, body: SessionRevocation): Promise<boolean> {
  try {
    if (boardId !== null) return await boardClient(env, boardId).revokeSessions(body, REVOKE_CALL_TIMEOUT_MS);
    const response = await env.PRESENCE_DO.get(env.PRESENCE_DO.idFromName("global")).fetch(
      `https://presence.internal${REVOKE_SESSIONS_PATH}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REVOKE_CALL_TIMEOUT_MS),
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * How long a revocation may keep issuing calls. Platform assumption, not measured: Workers `waitUntil` work is cut
 * off about 30 s after the response, so 25 s leaves room to log what was not reached.
 */
const REVOKE_DEADLINE_MS = 25_000;

/** What one fan-out has left to spend: calls (shared by every pass, retries included) and time. */
type RevokeRun = { calls: number; deadline: number };

/**
 * Asks every target `REVOKE_BATCH` at a time, within `run.calls` and until `run.deadline`. Returns the ones that did
 * not answer, the ones it never asked, and why it stopped asking (null: it asked them all).
 */
async function revokeBatched(env: Env, targets: Array<string | null>, body: SessionRevocation, run: RevokeRun) {
  const unanswered: Array<string | null> = [];
  let at = 0;
  let stop: "cap" | "deadline" | null = null;
  while (at < targets.length && !stop) {
    if (run.calls <= 0) stop = "cap";
    else if (Date.now() >= run.deadline) stop = "deadline";
    else {
      const batch = targets.slice(at, at + Math.min(REVOKE_BATCH, run.calls));
      at += batch.length;
      run.calls -= batch.length;
      await Promise.all(
        batch.map(async (target) => {
          if (!(await revokeOn(env, target, body))) unanswered.push(target);
        }),
      );
    }
  }
  return { unanswered, unasked: targets.slice(at), stop };
}

const named = (targets: Array<string | null>) =>
  `${targets.length} (${targets
    .slice(0, REVOKE_LOGGED_IDS)
    .map((id) => id ?? "presence")
    .join(", ")})`;

/** One read that is tried twice: D1 can fail a read once and answer the next. Null when both fail. */
async function readTwice<T>(read: () => Promise<T>): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await read();
    } catch {
      // try once more, then give up
    }
  }
  return null;
}

/**
 * Sends `body` to the PresenceDO at once, then to every board `boardIdsOf` finds, in batches within
 * `REVOKE_CALL_CAP` calls (every first call before any retry) and before `REVOKE_DEADLINE_MS` runs out. Each unanswered call
 * is retried once. Boards that still have no answer, were past the cap or the deadline, are logged by id; when the
 * board list cannot be read the fan-out to boards is skipped and says so. Never throws.
 */
async function revokeFanOut(env: Env, userId: string, body: SessionRevocation): Promise<void> {
  const run: RevokeRun = { calls: REVOKE_CALL_CAP, deadline: Date.now() + REVOKE_DEADLINE_MS };
  // Started before the D1 reads: the presence object needs nothing from them.
  const presence = revokeBatched(env, [null], body, run);
  const boardIds = await readTwice(async () => {
    const user = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string }>();
    const { results } = await env.DB.prepare(`SELECT b.id AS id FROM boards b WHERE ${boardOpenSql("b", "?1", "?2=1")}`)
      .bind(userId, user && isAdminEmail(env, user.email) ? 1 : 0)
      .all<{ id: string }>();
    return results.map(({ id }) => id);
  });
  if (boardIds === null)
    console.warn(
      `[session] could not read the boards of user ${userId}: realtime revocation skipped the board fan-out for that user`,
    );
  // Boards start only once the presence call is done, so no more than `REVOKE_BATCH` calls are ever in flight.
  const presenceUnanswered = (await presence).unanswered;
  const first = await revokeBatched(env, boardIds ?? [], body, run);
  const retried = await revokeBatched(env, [...presenceUnanswered, ...first.unanswered], body, run);
  const failed = [...retried.unanswered, ...retried.unasked];
  if (failed.length > 0) console.warn(`[session] realtime revocation got no answer from ${named(failed)}`);
  if (first.unasked.length > 0) {
    const why =
      first.stop === "cap"
        ? `over the ${REVOKE_CALL_CAP}-call cap`
        : `past the ${REVOKE_DEADLINE_MS / 1000} s deadline`;
    console.warn(`[session] realtime revocation did not reach ${named(first.unasked)}: ${why}`);
  }
}

/**
 * Closes the open board and presence sockets that a revoked session of `userId` holds, after its D1
 * row is already gone: a socket is checked once at upgrade, so deleting the row does not reach it. Name the
 * revoked sessions by their hash (`sessionHashes`: sign-out) or every session but the one that stays
 * (`exceptSessionHash`: a password change). Runs in `ctx.waitUntil` so the response is not delayed, asks the
 * PresenceDO first, finds the boards the user can open with `boardOpenSql` (every board, for an instance Admin),
 * and asks each board's Durable Object, all within `REVOKE_DEADLINE_MS`. Failures are logged, never thrown.
 */
export function revokeRealtimeSessions(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  userId: string,
  revocation: Omit<SessionRevocation, "userId">,
): void {
  ctx.waitUntil(
    revokeFanOut(env, userId, { userId, ...revocation } as SessionRevocation).catch((error) =>
      console.warn("[session] could not revoke realtime sessions:", error instanceof Error ? error.message : error),
    ),
  );
}

/**
 * The upgrade race: a socket upgrade that passed `requireAuth` before its session was deleted can
 * reach `acceptWebSocket` after the revocation swept that Durable Object, and would stay open. So once the object
 * has accepted (`recheckSessionAfterUpgrade`), the session row is read again, and a row that is gone gets the same
 * revocation, for that session's hash, sent to that same object (a board's when `boardId` is set, the PresenceDO's
 * when null), with one retry. Either the sweep saw the socket or this read sees the deleted row.
 */
export async function revokeIfSessionEnded(
  env: Env,
  sessionHash: string,
  userId: string,
  boardId: string | null,
): Promise<void> {
  const live = await env.DB.prepare("SELECT 1 AS live FROM sessions WHERE id = ? AND expires_at > ?")
    .bind(sessionHash, Date.now())
    .first();
  if (live) return;
  const body: SessionRevocation = { userId, sessionHashes: [sessionHash] };
  if (!(await revokeOn(env, boardId, body)) && !(await revokeOn(env, boardId, body))) {
    console.warn(`[session] a socket opened by an ended session was not closed on ${boardId ?? "presence"}`);
  }
}

/** Passes a Durable Object's answer to a socket upgrade through, and when it is a 101 schedules `revokeIfSessionEnded` for it. Call after `requireAuth`. */
export function recheckSessionAfterUpgrade(c: Context<AppEnv>, response: Response, boardId: string | null): Response {
  if (response.status === 101) {
    c.executionCtx.waitUntil(
      requestSessionHash(c)
        .then((hash) => revokeIfSessionEnded(c.env, hash, c.get("user").id, boardId))
        .catch((error) =>
          console.warn(
            "[session] could not recheck the session of a new socket:",
            error instanceof Error ? error.message : error,
          ),
        ),
    );
  }
  return response;
}

/** The request's live session user, or null without a cookie or with an ended session. */
export async function readSessionUser(c: Context<AppEnv>): Promise<SessionUser | null> {
  if (!readSessionCookie(c)) return null;
  const row = await c.env.DB.prepare(
    `SELECT ${SESSION_USER_COLS}
       FROM sessions
       JOIN users ON users.id = sessions.user_id
      WHERE sessions.id = ? AND sessions.expires_at > ?`,
  )
    .bind(await requestSessionHash(c), Date.now())
    .first<SessionUserRow>();
  return row ? toSessionUser(row) : null;
}

/** Resolves the session cookie to a user, or answers 401. */
export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const user = await readSessionUser(c);
  if (!user) return c.json({ error: "unauthorized" } as const, 401);
  c.set("user", user);
  await next();
});

/** Gates the instance Admin routes: signup invites, the GitHub App (`/github-app*`) and `/workspaces/all`. Runs after `requireAuth`, so no session is a 401. */
export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (!isAdminEmail(c.env, c.get("user").email)) {
    return c.json({ error: "forbidden" } as const, 403);
  }
  await next();
});

/**
 * Callers that are this machine: `wrangler dev` fills `CF-Connecting-IP` in with
 * a loopback address, and the edge never reports one, so these are exactly the
 * requests that came from a local dev loop rather than a client on the internet.
 */
const LOOPBACK_IPS: Record<string, true> = {
  "127.0.0.1": true,
  "::1": true,
  "::ffff:127.0.0.1": true,
};

/**
 * Caps password attempts per client IP on the routes that verify one (login and
 * the authenticated email/password change routes).
 *
 * Both a binding and a non-local client are required. `CF-Connecting-IP` is set
 * by Cloudflare's edge on every request and cannot be forged from outside it, so
 * a missing or loopback value means the request never crossed the edge: a direct
 * `wrangler dev` hit or a `SELF.fetch` in the test pool. Throttling those would
 * only make the dev loop and the e2e suite fail, for no security gain.
 */
export const rateLimitAuth = createMiddleware<AppEnv>(async (c, next) => {
  if (!(await underIpLimit(c))) return c.json({ error: "too many requests" } as const, 429);
  await next();
});

/**
 * One more attempt from the request's address. An IPv6 address counts as its /48: one connection usually has a whole
 * /64 to pick from, and a site is often delegated a /56 or a /48, so counting smaller blocks would let one network pass
 * the per-IP limit as many clients, and fill an account's limit on its own. The cost: where a provider gives each
 * customer less than a /48, the customers of one /48 share the limit.
 */
export function underIpLimit(c: Context<AppEnv>): Promise<boolean> {
  const ip = c.req.header("CF-Connecting-IP");
  // IPv4, plain or mapped into IPv6, is one client as it is.
  if (!ip?.includes(":") || ip.includes(".")) return underAuthLimit(c, ip);
  const [left = [], right = []] = ip.split("::").map((part) => (part === "" ? [] : part.split(":")));
  const zeros = new Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0");
  // Hextets by value, so `0db8`, `db8` and `DB8` are one bucket.
  return underAuthLimit(
    c,
    `${[...left, ...zeros, ...right]
      .slice(0, 3)
      .map((hextet) => Number.parseInt(hextet, 16).toString(16))
      .join(":")}::/48`,
  );
}

/**
 * Caps password attempts on one account across every IP (`ACCOUNT_RATE_LIMITER`, 100 a minute). The binding counts
 * per Cloudflare location, so an attacker spread over N locations gets N×100 a minute from it: it is the cheap first
 * gate, and the cap that holds everywhere is `reservePasswordAttempt`, attempts counted in D1. At 30 a
 * minute per address bucket (an IPv4 address or an IPv6 /48) it takes four separate buckets to fill either; filling the
 * D1 count locks the owner out of login, email and password change, GitHub linking and credential issuing in every
 * location for the rest of the minute, and an attacker with four or more networks can fill it. A mitigation: the limit
 * also caps guessing spread across addresses. Those routes share it, and so do a GitHub reauthorization and a GitHub
 * disconnect, which check no password.
 */
export function underAccountLimit(c: Context<AppEnv>, email: string): Promise<boolean> {
  return underAuthLimit(c, `account:${email.trim().toLowerCase()}`, c.env.ACCOUNT_RATE_LIMITER);
}

/** Password checks one account may have in a window, counted in D1 across every location. */
export const PASSWORD_ATTEMPT_CAP = 100;
/** An attempt window: fixed, begun by the first attempt after the previous window is over. */
const PASSWORD_ATTEMPT_WINDOW_MS = 60_000;
/**
 * The most finished windows one `pruneLoginFailures` pass deletes. It runs from the minute cron, and one address can
 * add at most 30 rows a minute, so this keeps up with over thirty attacking addresses. A backlog drains over passes.
 */
const PASSWORD_ATTEMPT_PRUNE_BATCH = 1_000;

/** The `password_attempts` key of `email`'s account: the hash of the normalised address, so no string a client sends is stored. */
function passwordAttemptKey(email: string): Promise<string> {
  return sha256Hex(email.trim().toLowerCase());
}

/**
 * The global cap on password checks: counts one attempt on `email`'s account and answers false once the
 * current window holds more than `PASSWORD_ATTEMPT_CAP`, and the caller answers 429 without checking the password. Call
 * it after `underAccountLimit`, right before the check, whatever the check then finds. One statement that adds to the
 * count and returns it, so concurrent attempts each take their own place under the cap and a burst cannot pass it: it
 * starts a window at the first attempt, adds to a current one, and starts a new one in place of one that is over. A
 * refused attempt is counted too (it is the same statement), which keeps the window where it began. An address with no
 * account is counted like any other, so neither the answer nor its timing says which accounts exist. Not skipped for
 * local requests, unlike the bindings: it is one write, and no dev loop checks a password 100 times a minute.
 */
export async function reservePasswordAttempt(env: Env, email: string, now = Date.now()): Promise<boolean> {
  const row = await env.DB.prepare(
    `INSERT INTO password_attempts (key_hash, window_start, attempts) VALUES (?1, ?2, 1)
     ON CONFLICT (key_hash) DO UPDATE SET
       attempts = CASE WHEN window_start > ?3 THEN attempts + 1 ELSE 1 END,
       window_start = CASE WHEN window_start > ?3 THEN window_start ELSE ?2 END
     RETURNING attempts`,
  )
    .bind(await passwordAttemptKey(email), now, now - PASSWORD_ATTEMPT_WINDOW_MS)
    .first<{ attempts: number }>();
  return row !== null && row.attempts <= PASSWORD_ATTEMPT_CAP;
}

/**
 * Deletes up to `PASSWORD_ATTEMPT_PRUNE_BATCH` rows whose window is over, for the cron. A row past its window refuses
 * nothing and the next attempt starts over in it, so deleting one changes no answer; it only keeps every address ever
 * tried from staying in the table.
 */
export async function pruneLoginFailures(env: Env, now = Date.now()): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM password_attempts WHERE key_hash IN
       (SELECT key_hash FROM password_attempts WHERE window_start <= ? LIMIT ${PASSWORD_ATTEMPT_PRUNE_BATCH})`,
  )
    .bind(now - PASSWORD_ATTEMPT_WINDOW_MS)
    .run();
}

/**
 * The step-up before a credential-granting action: one account-limit attempt, then the current password if the
 * account has one (a password-less account has nothing to prove), under the global cap on password checks.
 * The refusal to answer, or the stored hash it checked, which the caller's write asserts again so a
 * password change in between wins.
 */
export async function requireCurrentPassword(
  c: Context<AppEnv>,
  user: SessionUser,
  currentPassword: string | undefined,
) {
  if (!(await underAccountLimit(c, user.email))) return c.json({ error: "too many requests" } as const, 429);
  if (!user.hasPassword) return NO_PASSWORD_HASH;
  if (currentPassword === undefined) return c.json({ error: "invalid credentials" } as const, 401);
  if (!(await reservePasswordAttempt(c.env, user.email))) return c.json({ error: "too many requests" } as const, 429);
  return (
    (await verifyUserPassword(c.env, user.id, currentPassword)) ??
    c.json({ error: "invalid credentials" } as const, 401)
  );
}

/**
 * Caps access changes per user: each real one closes every socket on its boards, so a loop of
 * adds and removes would keep a board unusable. Checked after the journal replay, so a replay is never limited.
 */
export function underAccessChangeLimit(c: Context<AppEnv>): Promise<boolean> {
  return underAuthLimit(c, `access:${c.get("user").id}`);
}

/**
 * One more attempt against `key` on `limiter` (default `AUTH_RATE_LIMITER`), true while it is under the limit.
 * Local and test requests (no edge client address) are never limited.
 */
export async function underAuthLimit(
  c: Context<AppEnv>,
  key: string | undefined,
  limiter: RateLimit | undefined = c.env.AUTH_RATE_LIMITER,
): Promise<boolean> {
  const ip = c.req.header("CF-Connecting-IP");
  if (!limiter || !key || !ip || LOOPBACK_IPS[ip]) return true;
  return (await limiter.limit({ key })).success;
}

/**
 * Caps exact-email lookups per signed-in user, so the one-address-at-a-time
 * answer cannot be run down a list of guesses. Runs after `requireAuth`, only for a request that
 * carries `?email=`, and skips local and test requests the way `rateLimitAuth` does.
 */
export const rateLimitLookup = createMiddleware<AppEnv>(async (c, next) => {
  if (c.req.query("email") !== undefined && !(await underAuthLimit(c, `lookup:${c.get("user").id}`))) {
    return c.json({ error: "too many requests" } as const, 429);
  }
  await next();
});

async function findAccessibleBoardWhere(
  env: Env,
  user: SessionUser,
  column: "boards.id" | "boards.board_key",
  value: string,
): Promise<AccessibleBoard | null> {
  const operator = isAdminEmail(env, user.email);
  const raw = await env.DB.prepare(
    `SELECT ${BOARD_SELECT_COLS},
            bm.role AS explicitRole,
            wm.role AS workspaceRole,
            CASE WHEN boards.owner_id=? THEN 1 ELSE 0 END AS ownerAccess,
            ? AS operatorAccess
       FROM boards
       JOIN workspaces ON workspaces.id=boards.workspace_id
       LEFT JOIN board_members bm ON bm.board_id=boards.id AND bm.user_id=?
       LEFT JOIN workspace_members wm ON wm.workspace_id=boards.workspace_id AND wm.user_id=?
      WHERE ${column}=?
        AND ${boardOpenSql("boards", "?", "?=1")}`,
  )
    .bind(user.id, operator ? 1 : 0, user.id, user.id, value, operator ? 1 : 0, user.id, user.id, user.id)
    .first<RawBoardRecord>();
  if (!raw) return null;
  return { ...toBoardRow(raw), pendingAccessChange: raw.pendingAccessOperationId != null };
}

/**
 * Distinguishes "no such board" from "no access" for the routes that answer
 * 404, so a denial keeps the non-disclosure a missing row already had.
 */
export async function boardExists(env: Env, boardId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT id FROM boards WHERE id=?").bind(boardId).first<{ id: string }>();
  return row !== null;
}

/** Resolves explicit, workspace-inherited, owner, and configured-operator access. */
export function findAccessibleBoard(env: Env, user: SessionUser, boardId: string): Promise<AccessibleBoard | null> {
  return findAccessibleBoardWhere(env, user, "boards.id", boardId);
}

export function findAccessibleBoardByKey(
  env: Env,
  user: SessionUser,
  boardKey: string,
): Promise<AccessibleBoard | null> {
  return findAccessibleBoardWhere(env, user, "boards.board_key", boardKey);
}

/**
 * Requires the authenticated user to be a member of `:id`, and exposes the board
 * row so member routes need no second query. Membership is only ever checked
 * when a request arrives — for the WebSocket that means at connect time. A
 * change that takes someone's access away runs as an access change, which fences
 * the board and drops their open sockets (`access-changes.ts`). Account admins
 * bypass membership at request/connect time without writing membership rows.
 */
export const requireMember = createMiddleware<AppEnv>(async (c, next) => {
  const user = c.get("user");
  const boardId = c.req.param("id");
  if (!boardId) return c.json({ error: "forbidden" } as const, 403);
  const board = await findAccessibleBoard(c.env, user, boardId);
  if (!board) return c.json({ error: "forbidden" } as const, 403);

  c.set("board", board);
  await next();
});

/** The message a Guest gets from the connected-repository routes. */
export const GUESTS_CANNOT_USE_REPOSITORIES = { error: "guests cannot use connected repositories" } as const;

/**
 * After `requireMember`: the instance's connected repositories (ADR 0018) are for an
 * Operator or a member of the board's workspace. A Guest, whose only access is a
 * board_members row, gets 403.
 */
export const requireRepositoryAccess = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.get("board").capabilities.canUseRepositories) return c.json(GUESTS_CANNOT_USE_REPOSITORIES, 403);
  await next();
});
