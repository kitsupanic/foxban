import { Hono, type MiddlewareHandler, type TypedResponse } from "hono";
import { bodyLimit } from "hono/body-limit";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { PASSWORD_MAX_LENGTH } from "@foxban/shared";
import {
  BOARD_SELECT_COLS,
  createInviteToken,
  DAY_MS,
  rateLimitAuth,
  requestSessionHash,
  requireAuth,
  SESSION_USER_COLS,
  sha256Hex,
  boardOpenSql,
  isAdminEmail,
  toSessionUser,
  requireCurrentPassword,
  type AppEnv,
  type RawBoardRecord,
  type SessionUser,
  type SessionUserRow,
} from "./auth";
import { refuseWithoutGitHubReauth } from "./auth-routes";
import { AgentScopeSchema, decodeCursor, encodeCursor, type AgentScope } from "./mcp-contract";

const TOKEN_PREFIX = "foxban_mcp_";
const TOKEN_RE = /^foxban_mcp_[A-Za-z0-9_-]{43}$/;
const BODY_LIMIT = 16_384;
/** The most live (not revoked, not expired) credentials one user holds at once; past it, issuing one is refused until one is revoked. */
export const LIVE_CREDENTIAL_CAP = 50;
const CREDENTIAL_LIMIT = {
  error: `at most ${LIVE_CREDENTIAL_CAP} agent credentials can be live at once; revoke one first`,
  code: "AGENT_CREDENTIAL_LIMIT",
} as const;
/** The most credentials one user has stored, ended ones still retained included, so issue-and-revoke cannot grow the table without bound. */
export const TOTAL_CREDENTIAL_CAP = 200;
const CREDENTIAL_CHURN_LIMIT = {
  error: "too many agent credentials were created recently; try again later",
  code: "AGENT_CREDENTIAL_CHURN_LIMIT",
} as const;
/** A revoked or expired credential stays listed (and refused) this long before the cron deletes it. */
const ENDED_CREDENTIAL_RETENTION_MS = 30 * DAY_MS;
/** The most ended credentials one cron pass deletes; a backlog drains over passes. */
const CREDENTIAL_PRUNE_BATCH = 500;

const IssueCredentialSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  boardIds: z
    .array(z.string().min(1).max(64))
    .min(1)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length),
  scopes: z
    .array(AgentScopeSchema)
    .min(1)
    .max(3)
    .refine((scopes) => new Set(scopes).size === scopes.length),
  expiresInDays: z.number().int().min(1).max(90).default(30),
  // Absent only for an account with no password, as for a GitHub link; the route decides which accounts may omit it.
  currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH).optional(),
});
const CredentialListQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(2048).optional(),
});
const PersistedStringArraySchema = z.array(z.string()).min(1);
const TOO_LARGE = { error: "request too large" } as const;
/** `bodyLimit` types no response of its own; this states its 413, which the client's error handling counts on. */
const issueBodyLimit = bodyLimit({ maxSize: BODY_LIMIT, onError: (c) => c.json(TOO_LARGE, 413) }) as MiddlewareHandler<
  AppEnv,
  string,
  {},
  Response & TypedResponse<typeof TOO_LARGE, 413, "json">
>;

export type CredentialMetadata = {
  id: string;
  name: string;
  boardIds: string[];
  scopes: AgentScope[];
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
};
export type AgentPrincipal = {
  user: SessionUser;
  credentialId: string;
  boardIds: readonly string[];
  scopes: readonly AgentScope[];
  expiresAt: number;
};

type CredentialRow = {
  id: string;
  name: string;
  boardIdsJson: string;
  scopesJson: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
};

/** The board ids and scopes a credential row holds, or null when the stored JSON is not a valid grant. */
function parseGrants(boardIdsJson: string, scopesJson: string): { boardIds: string[]; scopes: AgentScope[] } | null {
  try {
    const boardIds = PersistedStringArraySchema.max(100).parse(JSON.parse(boardIdsJson));
    const scopes = z.array(AgentScopeSchema).min(1).max(3).parse(JSON.parse(scopesJson));
    if (new Set(boardIds).size !== boardIds.length || new Set(scopes).size !== scopes.length) return null;
    return { boardIds, scopes };
  } catch {
    return null;
  }
}

function parseMetadata(row: CredentialRow): CredentialMetadata | null {
  const grants = parseGrants(row.boardIdsJson, row.scopesJson);
  return (
    grants && {
      id: row.id,
      name: row.name,
      ...grants,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
    }
  );
}

export async function authenticateAgentCredential(
  env: Env,
  authorization: string | null,
): Promise<AgentPrincipal | null> {
  if (authorization === null || !authorization.startsWith("Bearer ")) return null;
  const token = authorization.slice(7);
  if (!TOKEN_RE.test(token)) return null;
  const row = await env.DB.prepare(
    `SELECT agent_credentials.id AS credentialId,
            agent_credentials.board_ids_json AS boardIdsJson,
            agent_credentials.scopes_json AS scopesJson,
            agent_credentials.expires_at AS expiresAt,
            agent_credentials.revoked_at AS revokedAt,
            ${SESSION_USER_COLS}
       FROM agent_credentials
       JOIN users ON users.id = agent_credentials.user_id
      WHERE agent_credentials.token_hash = ?`,
  )
    .bind(await sha256Hex(token))
    .first<
      SessionUserRow & {
        credentialId: string;
        boardIdsJson: string;
        scopesJson: string;
        expiresAt: number;
        revokedAt: number | null;
      }
    >();
  if (!row || row.revokedAt !== null || row.expiresAt <= Date.now()) return null;
  const grants = parseGrants(row.boardIdsJson, row.scopesJson);
  if (grants === null) return null;
  return {
    user: toSessionUser({
      id: row.id,
      email: row.email,
      name: row.name,
      githubLogin: row.githubLogin,
      avatarVersion: row.avatarVersion,
      timezone: row.timezone,
      hasPassword: row.hasPassword,
    }),
    credentialId: row.credentialId,
    boardIds: Object.freeze([...grants.boardIds]),
    scopes: Object.freeze([...grants.scopes]),
    expiresAt: row.expiresAt,
  };
}

// A cross-origin browser write is refused by the app-wide origin check, before this router.
export const agentCredentialsRouter = new Hono<AppEnv>()
  .use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  })
  .use("*", requireAuth)
  // A credential reaches the user's boards long after the session that issued it ends, so issuing one takes a fresh
  // proof, behind the same limits as the password routes: the current password, or for an account with none
  // a GitHub confirmation of its own account on this session, as a first password takes. A stolen session
  // alone cannot mint one.
  .post("/", rateLimitAuth, issueBodyLimit, zValidator("json", IssueCredentialSchema), async (c) => {
    const input = c.req.valid("json");
    const user = c.get("user");
    const verifiedHash = await requireCurrentPassword(c, user, input.currentPassword);
    if (typeof verifiedHash !== "string") return verifiedHash;
    const sessionHash = await requestSessionHash(c);
    const unconfirmed = await refuseWithoutGitHubReauth(c, user, sessionHash);
    if (unconfirmed) return unconfirmed;
    // The ids are distinct (schema), so one row per id means every board opens.
    if ((await listAuthorizedBoards(c.env, { user, boardIds: input.boardIds })).length !== input.boardIds.length) {
      return c.json({ error: "forbidden" } as const, 403);
    }
    const token = TOKEN_PREFIX + createInviteToken();
    const now = Date.now();
    const credential: CredentialMetadata = {
      id: crypto.randomUUID(),
      name: input.name,
      boardIds: input.boardIds,
      scopes: input.scopes,
      createdAt: now,
      expiresAt: now + input.expiresInDays * DAY_MS,
      revokedAt: null,
    };
    // Only while this session still exists: a password change or GitHub disconnect that deleted it since requireAuth
    // revoked the user's credentials in its own batch, and one written after that must not outlive it. A password change
    // on this very session keeps it, so the password verified above must still be the one stored. A password-less
    // account's GitHub confirmation is checked again here and spent with the insert: it is good for one credential.
    // The live and total caps are counted in the same statement, so concurrent issues cannot pass them together.
    const insert = c.env.DB.prepare(
      `INSERT INTO agent_credentials(id, user_id, name, token_hash, board_ids_json, scopes_json, created_at, expires_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ? AND user_id = ? AND (? = 1 OR github_reauth_until > ?))
            AND EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ?)
            AND (SELECT COUNT(*) FROM agent_credentials WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?) < ?
            AND (SELECT COUNT(*) FROM agent_credentials WHERE user_id = ?) < ?`,
    ).bind(
      credential.id,
      user.id,
      credential.name,
      await sha256Hex(token),
      JSON.stringify(credential.boardIds),
      JSON.stringify(credential.scopes),
      credential.createdAt,
      credential.expiresAt,
      sessionHash,
      user.id,
      user.hasPassword ? 1 : 0,
      now,
      user.id,
      verifiedHash,
      user.id,
      now,
      LIVE_CREDENTIAL_CAP,
      user.id,
      TOTAL_CREDENTIAL_CAP,
    );
    const [inserted] = await c.env.DB.batch(
      user.hasPassword
        ? [insert]
        : // Spent only by the credential it bought: one the cap refused leaves the confirmation for the next try.
          [
            insert,
            c.env.DB.prepare(
              "UPDATE sessions SET github_reauth_until = NULL WHERE id = ? AND EXISTS (SELECT 1 FROM agent_credentials WHERE id = ?)",
            ).bind(sessionHash, credential.id),
          ],
    );
    if (inserted?.meta.changes !== 1) {
      const counts = await c.env.DB.prepare(
        "SELECT COUNT(*) AS total, COUNT(CASE WHEN revoked_at IS NULL AND expires_at > ? THEN 1 END) AS live FROM agent_credentials WHERE user_id = ?",
      )
        .bind(now, user.id)
        .first<{ total: number; live: number }>();
      // Checked first: revoking frees no room under the total cap, so "revoke one" would be false here.
      if ((counts?.total ?? 0) >= TOTAL_CREDENTIAL_CAP) return c.json(CREDENTIAL_CHURN_LIMIT, 409);
      if ((counts?.live ?? 0) >= LIVE_CREDENTIAL_CAP) return c.json(CREDENTIAL_LIMIT, 409);
      return c.json({ error: "unauthorized" } as const, 401);
    }
    return c.json({ credential, token }, 201);
  })
  .get("/", async (c) => {
    const parsed = CredentialListQuerySchema.safeParse({ limit: c.req.query("limit"), cursor: c.req.query("cursor") });
    if (!parsed.success) return c.json({ error: "invalid request" } as const, 400);
    let after: { createdAt: number; id: string } | null = null;
    if (parsed.data.cursor !== undefined) {
      const cursor = decodeCursor(parsed.data.cursor);
      if (
        cursor?.kind !== "credentials" ||
        cursor.boardId !== undefined ||
        cursor.taskId !== undefined ||
        cursor.filters !== undefined ||
        typeof cursor.after !== "object" ||
        cursor.after === null ||
        Object.keys(cursor.after).length !== 2 ||
        !("createdAt" in cursor.after) ||
        !("id" in cursor.after) ||
        typeof cursor.after.createdAt !== "number" ||
        typeof cursor.after.id !== "string"
      ) {
        return c.json({ error: "invalid cursor" } as const, 400);
      }
      after = { createdAt: cursor.after.createdAt, id: cursor.after.id };
    }
    const bindings: (string | number)[] = [c.get("user").id];
    let continuation = "";
    if (after !== null) {
      continuation = "AND (created_at < ? OR (created_at = ? AND id < ?))";
      bindings.push(after.createdAt, after.createdAt, after.id);
    }
    bindings.push(parsed.data.limit + 1);
    const { results } = await c.env.DB.prepare(
      `SELECT id, name, board_ids_json AS boardIdsJson, scopes_json AS scopesJson,
              created_at AS createdAt, expires_at AS expiresAt, revoked_at AS revokedAt
         FROM agent_credentials WHERE user_id = ? ${continuation}
        ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
      .bind(...bindings)
      .all<CredentialRow>();
    const rows = results.map(parseMetadata);
    if (rows.some((row) => row === null)) return c.json({ error: "credential metadata unavailable" } as const, 500);
    const credentials = rows.slice(0, parsed.data.limit) as CredentialMetadata[];
    const last = credentials.at(-1);
    const nextCursor =
      results.length > parsed.data.limit && last
        ? encodeCursor({ v: 1, kind: "credentials", after: { createdAt: last.createdAt, id: last.id } })
        : null;
    return c.json({ credentials, nextCursor });
  })
  .delete("/:credentialId", async (c) => {
    // An already-revoked credential matches nothing: a repeat call writes no row.
    await c.env.DB.prepare(
      "UPDATE agent_credentials SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
    )
      .bind(Date.now(), c.req.param("credentialId"), c.get("user").id)
      .run();
    return c.body(null, 204);
  });

/**
 * Deletes credentials revoked or expired more than the retention window ago, `CREDENTIAL_PRUNE_BATCH` per pass. MCP
 * refuses an unknown token as it refuses an ended one, so a deleted row changes nothing for a caller still holding it.
 * It runs every minute, so the OR is served by one index per column, never a read of the whole table.
 */
export async function pruneAgentCredentials(env: Env, now = Date.now()): Promise<void> {
  const cutoff = now - ENDED_CREDENTIAL_RETENTION_MS;
  await env.DB.prepare(
    `DELETE FROM agent_credentials WHERE rowid IN
       (SELECT rowid FROM agent_credentials WHERE revoked_at < ? OR expires_at < ? LIMIT ${CREDENTIAL_PRUNE_BATCH})`,
  )
    .bind(cutoff, cutoff)
    .run();
}

export async function listAuthorizedBoards(
  env: Env,
  principal: Pick<AgentPrincipal, "user" | "boardIds">,
): Promise<RawBoardRecord[]> {
  if (principal.boardIds.length === 0) return [];
  const user = principal.user;
  // One query (ids as one JSON bind: D1 caps a query at 100 bound parameters): the same open rule (and operator term) `findAccessibleBoard` applies, for every granted board at once.
  const { results } = await env.DB.prepare(
    `SELECT ${BOARD_SELECT_COLS}
       FROM boards
       JOIN workspaces ON workspaces.id=boards.workspace_id
      WHERE boards.id IN (SELECT value FROM json_each(?))
        AND ${boardOpenSql("boards", "?", "?=1")}
      ORDER BY boards.id`,
  )
    .bind(JSON.stringify(principal.boardIds), isAdminEmail(env, user.email) ? 1 : 0, user.id, user.id, user.id)
    .all<RawBoardRecord>();
  return results;
}
