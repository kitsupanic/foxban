import { Hono } from "hono";
import { z } from "zod";
import { BoardAccessModeSchema, type BoardAccessMode, type WorkspaceRole } from "@foxban/shared";

import {
  ACCESS_CHANGE_ABORT,
  ACCESS_CONFLICT,
  AccessChangeConflict,
  LIVE_INVITE,
  answerAttempt,
  OperationIdSchema,
  type AccessChangeResult,
  resolveAccessChangeAttempt,
  runAccessChange,
  sendPresenceInvalidate,
} from "./access-changes";
import {
  INVITE_TTL_MS,
  boardOpenSql,
  createInviteToken,
  isAdminEmail,
  rateLimitLookup,
  requireAdmin,
  requireAuth,
  underAccessChangeLimit,
  underAuthLimit,
  sha256Hex,
  type AppEnv,
  type SessionUser,
} from "./auth";

/** How long a create that lost its response may be repeated and answered with what the first one made (POST /workspaces, POST /boards). */
export const CREATE_RETRY_MS = 2 * 60 * 1000;
// Totals on what one account creates. The `create:` rate limit counts per Cloudflare location, so it slows a
// script but does not stop one from filling D1; these are counted in each insert's own statement, so concurrent creates
// cannot pass them together.
/** The most workspaces one user owns, their first workspace included; deleting an empty one frees room. */
export const OWNED_WORKSPACE_CAP = 50;
const WORKSPACE_LIMIT = {
  code: "workspace_limit",
  error: `You can own at most ${OWNED_WORKSPACE_CAP} workspaces. Delete one you no longer need first.`,
} as const;
/** The most boards one user has created (`boards.owner_id`, which a move keeps), across every workspace. */
export const CREATED_BOARD_CAP = 500;
export const BOARD_LIMIT = {
  code: "board_limit",
  error: `You can create at most ${CREATED_BOARD_CAP} boards. Delete one you no longer need first.`,
} as const;
/** The most live (not revoked, not expired) invite links one workspace has at once. */
export const LIVE_WORKSPACE_INVITE_CAP = 50;
const INVITE_LIMIT = {
  code: "workspace_invite_limit",
  error: `A workspace can have at most ${LIVE_WORKSPACE_INVITE_CAP} open invite links. Revoke one first.`,
} as const;
/** The most invite links one workspace has stored, ended ones the cron has not yet pruned (30 days) included, so create-and-revoke cannot grow the table. */
export const TOTAL_WORKSPACE_INVITE_CAP = 200;
const INVITE_CHURN_LIMIT = {
  code: "workspace_invite_churn_limit",
  error: "Too many invite links were created for this workspace recently. Try again later.",
} as const;
const WorkspaceNameSchema = z.string().trim().min(1).max(40);
const CreateSchema = z.strictObject({ name: WorkspaceNameSchema });
const SettingsSchema = z
  .strictObject({ name: WorkspaceNameSchema.optional(), defaultBoardAccess: BoardAccessModeSchema.optional() })
  .refine((v) => v.name !== undefined || v.defaultBoardAccess !== undefined);
const RoleSchema = z.strictObject({ role: z.enum(["admin", "member"]), operationId: OperationIdSchema });
const AddMemberSchema = z.strictObject({
  userId: z.string().min(1).max(64),
  role: z.enum(["admin", "member"]).default("member"),
  operationId: OperationIdSchema,
});
const RemoveSchema = z.strictObject({ operationId: OperationIdSchema });
const InviteCreateSchema = z.strictObject({ role: z.enum(["member", "admin"]).default("member") });
const InviteTokenSchema = z.strictObject({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  operationId: OperationIdSchema.optional(),
});
const INVITE_UNAVAILABLE = {
  code: "workspace_invite_unavailable",
  error: "This workspace invitation is unavailable.",
} as const;
/** An admin invite accepted by a plain member: accepting it cannot promote them. */
const NOT_PROMOTED = {
  error: "You are already a member of this workspace. Ask an admin to make you an admin.",
} as const;
// A membership that is already there changes nothing, so it runs no access change: that would close every socket of every board for a no-op.
const alreadyMember = (operationId: string, result: unknown): AccessChangeResult => ({
  operationId,
  state: "completed",
  outcome: "committed",
  result,
});
// A member already (with `role`, when given), and no access change holds the workspace: one in flight (a removal, say) may still change that, so it goes through runAccessChange and its conflict.
const isSettledMember = async (env: Env, workspaceId: string, userId: string, role?: "admin" | "member") =>
  !!(await env.DB.prepare(
    `SELECT 1 AS present FROM workspace_members WHERE workspace_id=? AND user_id=? AND role=COALESCE(?,role) AND NOT EXISTS(SELECT 1 FROM access_change_scopes WHERE workspace_id=?)`,
  )
    .bind(workspaceId, userId, role ?? null, workspaceId)
    .first());

type WorkspaceRecord = {
  id: string;
  name: string;
  defaultBoardAccess: BoardAccessMode;
  role: WorkspaceRole | null;
  createdAt: number;
  updatedAt: number;
};
type InviteRecord = {
  id: string;
  workspaceId: string;
  role: "member" | "admin";
  invitedBy: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
};

async function workspaceRecord(env: Env, userId: string, id: string): Promise<WorkspaceRecord | null> {
  return env.DB.prepare(
    `SELECT w.id,w.name,w.default_board_access AS defaultBoardAccess,wm.role,w.created_at AS createdAt,w.updated_at AS updatedAt FROM workspaces w LEFT JOIN workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=? WHERE w.id=?`,
  )
    .bind(userId, id)
    .first<WorkspaceRecord>();
}
async function requireWorkspaceAdmin(env: Env, userId: string, id: string): Promise<WorkspaceRecord | null> {
  const row = await workspaceRecord(env, userId, id);
  return row?.role === "admin" ? row : null;
}
const WORKSPACE_NOT_EMPTY = {
  code: "workspace_not_empty",
  error: "Move or delete this workspace's boards first.",
} as const;
const LAST_ADMIN = {
  code: "last_admin",
  error: "A workspace needs at least one admin. Promote another member to admin first.",
} as const;
/** Whether `userId` is the only admin left, so demoting or removing them would leave the workspace with none. */
async function isLastAdmin(env: Env, workspaceId: string, userId: string): Promise<boolean> {
  return (
    (await env.DB.prepare(
      `SELECT 1 AS present FROM workspace_members t WHERE t.workspace_id=? AND t.user_id=? AND t.role='admin' AND NOT EXISTS(SELECT 1 FROM workspace_members o WHERE o.workspace_id=t.workspace_id AND o.role='admin' AND o.user_id<>t.user_id)`,
    )
      .bind(workspaceId, userId)
      .first()) !== null
  );
}
type WorkspaceView = {
  id: string;
  name: string;
  defaultBoardAccess: BoardAccessMode;
  role: WorkspaceRole | null;
  access: "member" | "operator" | "guest";
  boardCount: number;
  createdAt: number;
  updatedAt: number;
};

/**
 * The workspace as one authorized view of it: the viewer's current role, access
 * class and the count of boards they may discover, read back from D1 in a single
 * query rather than assembled from an earlier request-time read. The same predicate
 * answers the list and a write's response, so a membership removed while the request
 * was in flight cannot be answered with the role that request started with, and a
 * client that just changed a setting sees what it actually got. `null` means there
 * is no such workspace.
 */
async function workspaceView(env: Env, user: SessionUser, workspaceId: string): Promise<WorkspaceView | null> {
  const operator = isAdminEmail(env, user.email) ? 1 : 0;
  return env.DB.prepare(
    `SELECT w.id,w.name,w.default_board_access AS defaultBoardAccess,wm.role,
      CASE WHEN wm.user_id IS NOT NULL THEN 'member' WHEN ?=1 THEN 'operator' ELSE 'guest' END AS access,
      COUNT(DISTINCT b.id) AS boardCount,w.created_at AS createdAt,w.updated_at AS updatedAt
      FROM workspaces w
      LEFT JOIN workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=?
      LEFT JOIN boards b ON b.workspace_id=w.id AND ${boardOpenSql("b", "?", "(?=1 AND wm.user_id IS NULL)")}
     WHERE w.id=?
     GROUP BY w.id`,
  )
    .bind(operator, user.id, operator, user.id, user.id, user.id, workspaceId)
    .first<WorkspaceView>();
}

export const workspacesRouter = new Hono<AppEnv>()
  .use("*", requireAuth)
  .get("/", async (c) => {
    const user = c.get("user");
    // Discovery follows membership or a board the viewer holds as a member or a
    // Guest. An instance Admin is no exception: other people's workspaces come
    // only from the explicit `/all` read below. A membership whose every board is
    // restricted and uninvited still lists the workspace with a zero count, because
    // the member can create boards there and the sidebar must not lose it.
    const { results } = await c.env.DB.prepare(
      `SELECT w.id,w.name,w.default_board_access AS defaultBoardAccess,wm.role,
      CASE WHEN wm.user_id IS NOT NULL THEN 'member' ELSE 'guest' END AS access,
      COUNT(DISTINCT b.id) AS boardCount,w.created_at AS createdAt,w.updated_at AS updatedAt
      FROM workspaces w
      LEFT JOIN workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=?
      LEFT JOIN boards b ON b.workspace_id=w.id AND ${boardOpenSql("b", "?")}
     WHERE wm.user_id IS NOT NULL OR b.id IS NOT NULL
     GROUP BY w.id
     ORDER BY w.created_at,w.id`,
    )
      .bind(user.id, user.id, user.id, user.id)
      .all();
    return c.json({ workspaces: results });
  })
  // Instance-wide read for Admins only (the All workspaces page). It is its own route,
  // declared before `/:workspaceId`, so nothing about the default list above can widen it.
  // shortcut: unpaginated, an instance serves one group of people; page it if that stops holding.
  .get("/all", requireAdmin, async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT w.id,w.name,w.default_board_access AS defaultBoardAccess,wm.role,
      CASE WHEN wm.user_id IS NOT NULL THEN 'member' ELSE 'operator' END AS access,
      (SELECT COUNT(*) FROM boards b WHERE b.workspace_id=w.id) AS boardCount,w.created_at AS createdAt,w.updated_at AS updatedAt,
      u.name AS createdBy
      FROM workspaces w
      LEFT JOIN workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=?
      LEFT JOIN users u ON u.id=w.owner_id
     ORDER BY w.created_at,w.id`,
    )
      .bind(c.get("user").id)
      .all<WorkspaceView & { createdBy: string | null }>();
    return c.json({ workspaces: results });
  })
  .post("/", async (c) => {
    const parsed = CreateSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid request" } as const, 400);
    const user = c.get("user"),
      now = Date.now(),
      id = crypto.randomUUID();
    // The per-user creation rate POST /boards shares; the total is OWNED_WORKSPACE_CAP, counted by the insert.
    if (!(await underAuthLimit(c, `create:${user.id}`))) return c.json({ error: "too many requests" } as const, 429);
    // A retry after a lost response: the workspace this user just made with this name, while they still administer it, is the answer, not a second one.
    // An admin opens every board of the workspace, so its count is theirs.
    const made = await c.env.DB.prepare(
      `SELECT w.id,w.name,w.default_board_access AS defaultBoardAccess,(SELECT COUNT(*) FROM boards b WHERE b.workspace_id=w.id) AS boardCount,w.created_at AS createdAt,w.updated_at AS updatedAt
      FROM workspaces w JOIN workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=w.owner_id AND wm.role='admin'
     WHERE w.owner_id=? AND w.name=? AND w.created_at>? ORDER BY w.created_at DESC LIMIT 1`,
    )
      .bind(user.id, parsed.data.name, now - CREATE_RETRY_MS)
      .first<{
        id: string;
        name: string;
        defaultBoardAccess: BoardAccessMode;
        boardCount: number;
        createdAt: number;
        updatedAt: number;
      }>();
    if (made) return c.json({ workspace: { ...made, role: "admin", access: "member" } }, 201);
    const [inserted] = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO workspaces(id,name,owner_id,default_board_access,created_at,updated_at) SELECT ?,?,?,'workspace',?,? WHERE (SELECT COUNT(*) FROM workspaces WHERE owner_id=?)<?`,
      ).bind(id, parsed.data.name, user.id, now, now, user.id, OWNED_WORKSPACE_CAP),
      c.env.DB.prepare(
        `INSERT INTO workspace_members(workspace_id,user_id,role,created_at,updated_at) SELECT ?,?,'admin',?,? WHERE EXISTS(SELECT 1 FROM workspaces WHERE id=?)`,
      ).bind(id, user.id, now, now, id),
    ]);
    if (inserted?.meta.changes !== 1) return c.json(WORKSPACE_LIMIT, 409);
    return c.json(
      {
        workspace: {
          id,
          name: parsed.data.name,
          defaultBoardAccess: "workspace",
          role: "admin",
          access: "member",
          boardCount: 0,
          createdAt: now,
          updatedAt: now,
        },
      },
      201,
    );
  })
  .get("/:workspaceId", async (c) => {
    const id = c.req.param("workspaceId"),
      user = c.get("user");
    const view = await workspaceView(c.env, user, id);
    // The viewer's state as it stands now decides: a membership removed while this
    // request was in flight reads as a guest with nothing discoverable, which is a
    // denial. The role this route started with never authorizes the answer it returns.
    if (!view || (!view.role && !isAdminEmail(c.env, user.email) && view.boardCount === 0))
      return c.json({ error: "forbidden" } as const, 403);
    return c.json({ workspace: view });
  })
  .patch("/:workspaceId", async (c) => {
    const parsed = SettingsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid request" } as const, 400);
    const id = c.req.param("workspaceId"),
      user = c.get("user"),
      now = Date.now();
    // Every edit is a D1 row write, and the free plan allows 100,000 a day: capped per user like a create.
    if (!(await underAuthLimit(c, `workspace-edit:${user.id}`)))
      return c.json({ error: "too many requests" } as const, 429);
    const name = parsed.data.name ?? null,
      access = parsed.data.defaultBoardAccess ?? null;
    // The manager predicate rides the write: a role read before it could be
    // revoked while the request was in flight, and the answer below is the row
    // that actually landed rather than the values that were requested. A row that
    // already holds every value is left alone, so an unchanged save writes nothing.
    const { meta } = await c.env.DB.prepare(
      `UPDATE workspaces SET name=COALESCE(?,name),default_board_access=COALESCE(?,default_board_access),updated_at=?
      WHERE id=? AND EXISTS(SELECT 1 FROM workspace_members wm WHERE wm.workspace_id=workspaces.id AND wm.user_id=? AND wm.role='admin')
        AND NOT EXISTS(SELECT 1 FROM access_change_scopes WHERE workspace_id=?)
        AND (name IS NOT COALESCE(?,name) OR default_board_access IS NOT COALESCE(?,default_board_access))`,
    )
      .bind(name, access, now, id, user.id, id, name, access)
      .run();
    if (meta.changes !== 1) {
      const row = await workspaceRecord(c.env, user.id, id);
      if (row?.role !== "admin") return c.json({ error: "forbidden" } as const, 403);
      if ((name ?? row.name) !== row.name || (access ?? row.defaultBoardAccess) !== row.defaultBoardAccess)
        return c.json(ACCESS_CONFLICT, 409);
    }
    const view = await workspaceView(c.env, user, id);
    if (!view) return c.json({ error: "forbidden" } as const, 403);
    return c.json({ workspace: view });
  })
  .delete("/:workspaceId", async (c) => {
    const id = c.req.param("workspaceId"),
      user = c.get("user");
    // One batch is one transaction. The first statement reads who is about to lose
    // the workspace. The second alone carries the authority and the emptiness check:
    // it is what a board created or moved in at the same moment races against, and it
    // sees either that board or the lock its move holds. The last two act only once
    // the workspace row is really gone, so a refused delete leaves its members and
    // invitations exactly as they were.
    const [members, deleted] = await c.env.DB.batch([
      c.env.DB.prepare(`SELECT user_id AS userId FROM workspace_members WHERE workspace_id=?`).bind(id),
      c.env.DB.prepare(
        `DELETE FROM workspaces WHERE id=? AND EXISTS(SELECT 1 FROM workspace_members wm WHERE wm.workspace_id=workspaces.id AND wm.user_id=? AND wm.role='admin') AND NOT EXISTS(SELECT 1 FROM boards WHERE workspace_id=workspaces.id)
        AND NOT EXISTS(SELECT 1 FROM access_change_scopes WHERE workspace_id=workspaces.id)`,
      ).bind(id, user.id),
      c.env.DB.prepare(
        `DELETE FROM workspace_members WHERE workspace_id=? AND NOT EXISTS(SELECT 1 FROM workspaces WHERE id=?)`,
      ).bind(id, id),
      c.env.DB.prepare(
        `DELETE FROM workspace_invites WHERE workspace_id=? AND NOT EXISTS(SELECT 1 FROM workspaces WHERE id=?)`,
      ).bind(id, id),
    ]);
    if (deleted?.meta.changes !== 1) {
      if ((await workspaceRecord(c.env, user.id, id))?.role !== "admin")
        return c.json({ error: "forbidden" } as const, 403);
      if (await c.env.DB.prepare(`SELECT 1 AS present FROM boards WHERE workspace_id=?`).bind(id).first())
        return c.json(WORKSPACE_NOT_EMPTY, 409);
      return c.json(ACCESS_CONFLICT, 409);
    }
    // A hint, not part of the delete: it is already done, and a person who misses the
    // frame sees the workspace go the next time their lists refresh.
    try {
      await sendPresenceInvalidate(
        c.env,
        (members?.results as { userId: string }[]).map(({ userId }) => ({ userId, workspaceIds: [id], boardIds: [] })),
      );
    } catch {}
    return c.json({ ok: true } as const);
  })
  .get("/:workspaceId/members", async (c) => {
    const id = c.req.param("workspaceId"),
      user = c.get("user");
    // The viewer's own membership row is the predicate for the directory itself,
    // so a removed or demoted actor reads nothing instead of a stale copy of the
    // member list. The viewer always has a row of their own to join through.
    const { results } = await c.env.DB.prepare(
      `SELECT u.id AS userId,u.email,u.name,u.github_login AS githubLogin,u.avatar_version AS avatarVersion,wm.role,wm.created_at AS createdAt,wm.updated_at AS updatedAt FROM workspace_members viewer JOIN workspace_members wm ON wm.workspace_id=viewer.workspace_id JOIN users u ON u.id=wm.user_id WHERE viewer.workspace_id=? AND viewer.user_id=? ORDER BY CASE wm.role WHEN 'admin' THEN 0 ELSE 1 END,u.name,u.id`,
    )
      .bind(id, user.id)
      .all();
    if (results.length === 0) return c.json({ error: "forbidden" } as const, 403);
    return c.json({ members: results });
  })
  .post("/:workspaceId/members", async (c) => {
    const parsed = AddMemberSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid request" } as const, 400);
    const id = c.req.param("workspaceId"),
      actor = c.get("user"),
      role = parsed.data.role;
    try {
      // An attempt with this id is answered from the journal first, and it is bound
      // to the role it was issued for: a lost response replays its recorded
      // resolution instead of re-deriving one from a later request.
      const resumed = await resolveAccessChangeAttempt(c.env, actor, parsed.data.operationId, "workspace-member-add", {
        workspaceId: id,
        userId: parsed.data.userId,
        role,
      });
      const refused = (reason: unknown) =>
        reason === ACCESS_CHANGE_ABORT.memberNotFound
          ? c.json({ error: "user not found" } as const, 404)
          : c.json({ error: "forbidden" } as const, 403);
      if (resumed) return answerAttempt(c, resumed, refused, (r) => c.json(r));
      const workspace = await requireWorkspaceAdmin(c.env, actor.id, id);
      if (!workspace) return c.json({ error: "forbidden" } as const, 403);
      // Only an account that already exists can be added. The reservation re-asserts
      // this while the workspace lock is held, so a name that vanished in between
      // cannot be granted a membership.
      if (!(await c.env.DB.prepare(`SELECT 1 AS present FROM users WHERE id=?`).bind(parsed.data.userId).first()))
        return c.json({ error: "user not found" } as const, 404);
      if (await isSettledMember(c.env, id, parsed.data.userId))
        return c.json(alreadyMember(parsed.data.operationId, { workspaceId: id, userId: parsed.data.userId }));
      // Every board of this workspace is fenced: the new member reaches the Workspace
      // boards (and, as an admin, the Private ones) the moment the membership commits.
      if (!(await underAccessChangeLimit(c))) return c.json({ error: "too many requests" } as const, 429);
      return answerAttempt(
        c,
        await runAccessChange(c.env, actor, {
          operationId: parsed.data.operationId,
          kind: "workspace-member-add",
          payload: { workspaceId: id, userId: parsed.data.userId, role },
          workspaceIds: [id],
          inheritWorkspaceBoards: true,
        }),
        refused,
        (r) => c.json(r),
      );
    } catch (e) {
      if (e instanceof AccessChangeConflict) return c.json(ACCESS_CONFLICT, 409);
      throw e;
    }
  })
  .get("/:workspaceId/membership-candidates", rateLimitLookup, async (c) => {
    const id = c.req.param("workspaceId"),
      user = c.get("user"),
      email = (c.req.query("email") ?? "").trim().toLowerCase();
    // One authorization-bearing read: the viewer's own membership row is the
    // predicate, so a manager demoted or removed before this statement ran reads
    // nothing instead of what their old role allowed. This is no directory:
    // it answers only for one exact address, and never for an account that already
    // holds a membership, so the list cannot offer someone the member list already shows.
    // Only public identity columns leave the server, and since an address is changed without verification, when
    // the account's current one was set (`emailSince`, its signup when never changed) so a picker can show it.
    const { results } =
      email === ""
        ? { results: [] }
        : await c.env.DB.prepare(
            `SELECT u.id,u.email,u.name,u.github_login AS githubLogin,u.avatar_version AS avatarVersion,
              COALESCE(u.email_changed_at,u.created_at) AS emailSince
         FROM workspace_members viewer
         JOIN users u ON u.id<>viewer.user_id AND u.email=?
        WHERE viewer.workspace_id=? AND viewer.user_id=? AND viewer.role='admin'
          AND NOT EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=viewer.workspace_id AND m.user_id=u.id)`,
          )
            .bind(email, id, user.id)
            .all();
    // An empty answer is a legitimate one, so denial is only claimed once the
    // manager read disagrees — the distinction the invite list makes as well.
    if (results.length === 0 && !(await requireWorkspaceAdmin(c.env, user.id, id)))
      return c.json({ error: "forbidden" } as const, 403);
    return c.json({ candidates: results });
  })
  .patch("/:workspaceId/members/:userId", async (c) => {
    const parsed = RoleSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid request" } as const, 400);
    const id = c.req.param("workspaceId"),
      target = c.req.param("userId"),
      actor = c.get("user");
    try {
      // An attempt with this id is answered from the journal first: a lost response
      // must replay its recorded outcome even if the caller's own role has since
      // changed, and the id must never be reused for a different mutation.
      const resumed = await resolveAccessChangeAttempt(c.env, actor, parsed.data.operationId, "workspace-member-role", {
        workspaceId: id,
        userId: target,
        role: parsed.data.role,
      });
      const refused = (reason: unknown) =>
        reason === ACCESS_CHANGE_ABORT.lastAdmin
          ? c.json(LAST_ADMIN, 409)
          : reason === ACCESS_CHANGE_ABORT.forbidden
            ? c.json({ error: "forbidden" } as const, 403)
            : c.json({ error: "member not found" } as const, 404);
      if (resumed) return answerAttempt(c, resumed, refused, (r) => c.json(r));
      const workspace = await requireWorkspaceAdmin(c.env, actor.id, id);
      if (!workspace) return c.json({ error: "forbidden" } as const, 403);
      // A non-member (someone who just left, say) is refused before anything is reserved, as a removal is.
      if (!(await workspaceRecord(c.env, target, id))?.role) return c.json({ error: "member not found" } as const, 404);
      // The same rule the commit and the database enforce, applied first so the person is told what to do.
      if (parsed.data.role === "member" && (await isLastAdmin(c.env, id, target))) return c.json(LAST_ADMIN, 409);
      // The role they already hold changes nothing: no fence, and no demotion to revoke admin links for.
      if (await isSettledMember(c.env, id, target, parsed.data.role))
        return c.json(alreadyMember(parsed.data.operationId, { ok: true }));
      if (!(await underAccessChangeLimit(c))) return c.json({ error: "too many requests" } as const, 429);
      return answerAttempt(
        c,
        await runAccessChange(c.env, actor, {
          operationId: parsed.data.operationId,
          kind: "workspace-member-role",
          payload: { workspaceId: id, userId: target, role: parsed.data.role },
          workspaceIds: [id],
          inheritWorkspaceBoards: true,
        }),
        refused,
        (r) => c.json(r),
      );
    } catch (e) {
      if (e instanceof AccessChangeConflict) return c.json(ACCESS_CONFLICT, 409);
      throw e;
    }
  })
  .delete("/:workspaceId/members/:userId", async (c) => {
    const parsed = RemoveSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid request" } as const, 400);
    const id = c.req.param("workspaceId"),
      target = c.req.param("userId"),
      actor = c.get("user");
    try {
      const resumed = await resolveAccessChangeAttempt(
        c.env,
        actor,
        parsed.data.operationId,
        "workspace-member-remove",
        { workspaceId: id, userId: target },
      );
      const refused = (reason: unknown) =>
        reason === ACCESS_CHANGE_ABORT.lastAdmin
          ? c.json(LAST_ADMIN, 409)
          : reason === ACCESS_CHANGE_ABORT.forbidden
            ? c.json({ error: "forbidden" } as const, 403)
            : reason === ACCESS_CHANGE_ABORT.memberNotFound
              ? c.json({ error: "member not found" } as const, 404)
              : c.json(ACCESS_CONFLICT, 409);
      if (resumed) return answerAttempt(c, resumed, refused, (r) => c.json(r));
      // An admin removes anyone; any member removes themselves, which is leaving.
      const self = await workspaceRecord(c.env, actor.id, id);
      if (self?.role !== "admin" && !(self?.role && target === actor.id))
        return c.json({ error: "forbidden" } as const, 403);
      if (await isLastAdmin(c.env, id, target)) return c.json(LAST_ADMIN, 409);
      // A non-member is refused before the change reserves anything, so no board is fenced; the commit re-checks.
      if (target !== actor.id && !(await workspaceRecord(c.env, target, id))?.role)
        return c.json({ error: "member not found" } as const, 404);
      if (!(await underAccessChangeLimit(c))) return c.json({ error: "too many requests" } as const, 429);
      return answerAttempt(
        c,
        await runAccessChange(c.env, actor, {
          operationId: parsed.data.operationId,
          kind: "workspace-member-remove",
          payload: { workspaceId: id, userId: target },
          workspaceIds: [id],
          inheritWorkspaceBoards: true,
        }),
        refused,
        (r) => c.json(r),
      );
    } catch (e) {
      if (e instanceof AccessChangeConflict) return c.json(ACCESS_CONFLICT, 409);
      throw e;
    }
  })
  .get("/:workspaceId/invites", async (c) => {
    const id = c.req.param("workspaceId"),
      user = c.get("user");
    const { results } = await c.env.DB.prepare(
      `SELECT wi.id,wi.role,wi.invited_by AS invitedBy,wi.created_at AS createdAt,wi.expires_at AS expiresAt FROM workspace_invites wi JOIN workspace_members wm ON wm.workspace_id=wi.workspace_id AND wm.user_id=? AND wm.role='admin' WHERE wi.workspace_id=? AND ${LIVE_INVITE} ORDER BY wi.created_at,wi.id`,
    )
      .bind(user.id, id, Date.now())
      .all();
    if (results.length === 0 && !(await requireWorkspaceAdmin(c.env, user.id, id)))
      return c.json({ error: "forbidden" } as const, 403);
    return c.json({ invites: results });
  })
  .post("/:workspaceId/invites", async (c) => {
    const parsed = InviteCreateSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: "invalid request" } as const, 400);
    const id = c.req.param("workspaceId"),
      actor = c.get("user");
    if (!(await underAuthLimit(c, `create:${actor.id}`))) return c.json({ error: "too many requests" } as const, 429);
    const token = createInviteToken(),
      now = Date.now(),
      invite = {
        id: crypto.randomUUID(),
        role: parsed.data.role,
        invitedBy: actor.id,
        createdAt: now,
        expiresAt: now + INVITE_TTL_MS,
      };
    // The manager predicate and the transition lock are part of the insert: the
    // token is only returned when its row is really there, so an issuance that
    // raced a membership change can never hand out a link that grants nothing.
    // The live and total caps are counted in the same statement.
    const { meta } = await c.env.DB.prepare(
      `INSERT INTO workspace_invites(id,workspace_id,role,token_hash,invited_by,created_at,expires_at)
      SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM workspace_members wm WHERE wm.workspace_id=? AND wm.user_id=? AND wm.role='admin')
        AND NOT EXISTS(SELECT 1 FROM access_change_scopes WHERE workspace_id=?)
        AND (SELECT COUNT(*) FROM workspace_invites WHERE workspace_id=? AND revoked_at IS NULL AND expires_at>?)<?
        AND (SELECT COUNT(*) FROM workspace_invites WHERE workspace_id=?)<?`,
    )
      .bind(
        invite.id,
        id,
        invite.role,
        await sha256Hex(token),
        actor.id,
        now,
        invite.expiresAt,
        id,
        actor.id,
        id,
        id,
        now,
        LIVE_WORKSPACE_INVITE_CAP,
        id,
        TOTAL_WORKSPACE_INVITE_CAP,
      )
      .run();
    if (meta.changes !== 1) {
      if (!(await requireWorkspaceAdmin(c.env, actor.id, id))) return c.json({ error: "forbidden" } as const, 403);
      const counts = await c.env.DB.prepare(
        `SELECT COUNT(*) AS total,COUNT(CASE WHEN revoked_at IS NULL AND expires_at>? THEN 1 END) AS live FROM workspace_invites WHERE workspace_id=?`,
      )
        .bind(now, id)
        .first<{ total: number; live: number }>();
      // Checked first: revoking frees no room under the total cap, so "revoke one" would be false here.
      if ((counts?.total ?? 0) >= TOTAL_WORKSPACE_INVITE_CAP) return c.json(INVITE_CHURN_LIMIT, 409);
      if ((counts?.live ?? 0) >= LIVE_WORKSPACE_INVITE_CAP) return c.json(INVITE_LIMIT, 409);
      return c.json(ACCESS_CONFLICT, 409);
    }
    return c.json({ invite, token }, 201);
  })
  .delete("/:workspaceId/invites/:inviteId", async (c) => {
    const id = c.req.param("workspaceId"),
      inviteId = c.req.param("inviteId"),
      user = c.get("user");
    const { meta } = await c.env.DB.prepare(
      `UPDATE workspace_invites SET revoked_at=? WHERE id=? AND workspace_id=? AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM workspace_members wm WHERE wm.workspace_id=workspace_invites.workspace_id AND wm.user_id=? AND wm.role='admin') AND NOT EXISTS(SELECT 1 FROM access_change_scopes WHERE workspace_id=?)`,
    )
      .bind(Date.now(), inviteId, id, user.id, id)
      .run();
    if (meta.changes === 1) return c.json({ ok: true } as const);
    if (!(await requireWorkspaceAdmin(c.env, user.id, id))) return c.json({ error: "forbidden" } as const, 403);
    if (await c.env.DB.prepare(`SELECT 1 AS present FROM access_change_scopes WHERE workspace_id=?`).bind(id).first())
      return c.json(ACCESS_CONFLICT, 409);
    const row = await c.env.DB.prepare(
      `SELECT revoked_at AS revokedAt FROM workspace_invites WHERE id=? AND workspace_id=?`,
    )
      .bind(inviteId, id)
      .first<{ revokedAt: number | null }>();
    if (!row) return c.json({ error: "invite not found" } as const, 404);
    // Only a row that is already revoked is the outcome the caller asked for (an
    // expired one is revoked by the update itself). A live one means a scope was
    // held for the update and released since: the link still works, so retry.
    return row.revokedAt === null ? c.json(ACCESS_CONFLICT, 409) : c.json({ ok: true } as const);
  })
  .post("/:workspaceId/invites/inspect", async (c) => {
    const parsed = InviteTokenSchema.omit({ operationId: true }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(INVITE_UNAVAILABLE, 400);
    const id = c.req.param("workspaceId"),
      invite = await c.env.DB.prepare(
        `SELECT wi.id,wi.workspace_id AS workspaceId,wi.role,wi.invited_by AS invitedBy,wi.created_at AS createdAt,wi.expires_at AS expiresAt,wi.revoked_at AS revokedAt,w.name AS workspaceName FROM workspace_invites wi JOIN workspaces w ON w.id=wi.workspace_id WHERE wi.workspace_id=? AND wi.token_hash=? AND ${LIVE_INVITE}`,
      )
        .bind(id, await sha256Hex(parsed.data.token), Date.now())
        .first<InviteRecord & { workspaceName: string }>();
    if (!invite) return c.json(INVITE_UNAVAILABLE, 400);
    return c.json(
      { workspaceName: invite.workspaceName, role: invite.role, expiresAt: invite.expiresAt },
      { headers: { "Cache-Control": "no-store" } },
    );
  })
  .post("/:workspaceId/invites/accept", async (c) => {
    const parsed = InviteTokenSchema.required({ operationId: true }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(INVITE_UNAVAILABLE, 400);
    const id = c.req.param("workspaceId"),
      actor = c.get("user"),
      hash = await sha256Hex(parsed.data.token);
    try {
      // A repeated acceptance with the same attempt id is answered from the journal:
      // the invite may already be consumed by that very attempt.
      const resumed = await resolveAccessChangeAttempt(
        c.env,
        actor,
        parsed.data.operationId,
        "workspace-invite-accept",
        { workspaceId: id, inviteHash: hash },
      );
      // A replay answers what the first attempt answered.
      const refused = (reason: unknown) =>
        reason === ACCESS_CHANGE_ABORT.forbidden
          ? c.json({ error: "forbidden" } as const, 403)
          : reason === ACCESS_CHANGE_ABORT.memberNotPromoted
            ? c.json(NOT_PROMOTED, 409)
            : c.json(INVITE_UNAVAILABLE, 400);
      if (resumed) return answerAttempt(c, resumed, refused, (r) => c.json(r));
      const invite = await c.env.DB.prepare(
        `SELECT wi.id,wi.workspace_id AS workspaceId,wi.role,wi.invited_by AS invitedBy,wi.created_at AS createdAt,wi.expires_at AS expiresAt,wi.revoked_at AS revokedAt FROM workspace_invites wi WHERE wi.workspace_id=? AND wi.token_hash=? AND ${LIVE_INVITE}`,
      )
        .bind(id, hash, Date.now())
        .first<InviteRecord>();
      if (!invite) return c.json(INVITE_UNAVAILABLE, 400);
      if (await isSettledMember(c.env, id, actor.id)) {
        // An admin invite promised the admin role: a plain member cannot take it by accepting.
        if (invite.role === "admin" && !(await isSettledMember(c.env, id, actor.id, "admin")))
          return c.json(NOT_PROMOTED, 409);
        return c.json(alreadyMember(parsed.data.operationId, { workspaceId: id }));
      }
      if (!(await underAccessChangeLimit(c))) return c.json({ error: "too many requests" } as const, 429);
      return answerAttempt(
        c,
        await runAccessChange(c.env, actor, {
          operationId: parsed.data.operationId,
          kind: "workspace-invite-accept",
          payload: { workspaceId: id, inviteId: invite.id, inviteHash: hash },
          workspaceIds: [id],
          inheritWorkspaceBoards: true,
        }),
        refused,
        (r) => c.json(r),
      );
    } catch (e) {
      if (e instanceof AccessChangeConflict) return c.json(ACCESS_CONFLICT, 409);
      throw e;
    }
  });
