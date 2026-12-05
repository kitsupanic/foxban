import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, newPasswordProblem } from "@foxban/shared";
import {
  adminEmails,
  appOrigin,
  createUserWithInvite,
  endSession,
  fetchGitHubUser,
  hashPassword,
  hostCookie,
  INVITE_TTL_MS,
  isAdminEmail,
  NO_PASSWORD_HASH,
  rateLimitAuth,
  SPENDABLE_INVITE,
  requestSessionHash,
  requireAuth,
  requireCurrentPassword,
  reservePasswordAttempt,
  sha256Hex,
  signUpWithGitHub,
  startSession,
  toAuthUser,
  underAccountLimit,
  underIpLimit,
  verifyPassword,
  verifyUserPassword,
  revokeRealtimeSessions,
  readSessionUser,
  SESSION_USER_COLS,
  toSessionUser,
  type AppEnv,
  type SessionUser,
  type SessionUserRow,
} from "./auth";
import { getInstanceGitHubAppSummary, loadInstanceGitHubApp } from "./github-app";

/**
 * Every string is bounded — an unbounded body reaches PBKDF2 and D1 otherwise.
 */
const EmailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));
const PasswordSchema = z.string().max(PASSWORD_MAX_LENGTH);
const NewPasswordSchema = PasswordSchema.min(PASSWORD_MIN_LENGTH).refine(
  (password) => newPasswordProblem(password) === null,
  { message: "password is too predictable" },
);


// Something must show: a name of only invisible characters (U+200B, U+2060, U+3164, U+2800) would be a blank member.
// Only checked, never stripped, so a joiner inside a real name (an emoji sequence, a Persian name) is kept.
export const NameSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((name) => name.replace(/[\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}⠀\s]/gu, "").length > 0, { message: "name is blank" });

const SignupSchema = z.object({
  email: EmailSchema,
  password: NewPasswordSchema,
  name: NameSchema,
  // Bounded well above a 43-character base64url token; the value is only ever
  // compared against a stored one, never parsed.
  invite: z.string().max(256).optional(),
});
// Login only looks the address up, so it checks no format: a GitHub signup keeps GitHub's verified address as it is,
// and one `z.email()` refuses (`first~last@example.com`) must still sign in with the password it set.
const LoginSchema = z.object({ email: z.string().trim().toLowerCase().max(254), password: PasswordSchema.min(1) });
const EmailChangeSchema = z.object({
  email: EmailSchema,
  currentPassword: PasswordSchema.min(1),
});
const PasswordChangeSchema = z.object({
  // Absent only for an account with no password yet (ADR 0065); the route decides which accounts may omit it.
  currentPassword: PasswordSchema.min(1).optional(),
  newPassword: NewPasswordSchema,
});

/** A GitHub round trip (state cookie, and the stored link state) is good for ten minutes. */
const GITHUB_FLOW_TTL_SECONDS = 600;
/** A reauthorization the account's own GitHub id approved lets a password-less account set its first password, once, within this long (ADR 0081). */
const GITHUB_REAUTH_TTL_MS = 600_000;
/** Absent only for an account with no password (ADR 0065); the route decides which accounts may omit it (ADR 0081). */
const GitHubLinkSchema = z.object({ currentPassword: PasswordSchema.min(1).optional() });
/**
 * Which page a reauthorization goes back to: Profile (a first password) unless the MCP page started it for an agent
 * credential. Optional as a whole so Profile's bare call keeps its type.
 */
const GitHubReauthQuerySchema = z.object({ returnTo: z.literal("mcp-server").optional() }).optional();
/** What a stored GitHub state was started for; a reauthorization's purpose also names the page it returns to. */
type GitHubFlowPurpose = "link" | "reauth" | "reauth-mcp-server";

const GITHUB_STATE_COOKIE = "github_oauth_state";
const GITHUB_LOGIN_STATE_COOKIE = "github_login_state";
/** The signup invite the person holds, kept across the GitHub round trip next to the state. */
const GITHUB_LOGIN_INVITE_COOKIE = "github_login_invite";
/** The workspace invitation (`<workspaceId>.<token>`) the login page holds in its `#workspaceInvite=`, which a full-page GitHub round trip would lose. */
const GITHUB_LOGIN_WORKSPACE_INVITE_COOKIE = "github_login_workspace_invite";
/** Both halves are ids or base64url tokens, so a match is safe to put in a redirect as it is. */
const WORKSPACE_CONTINUATION = /^([\w-]{1,64})\.([\w-]{1,128})$/;

/**
 * Verified against when the email is unknown, so a login attempt costs the same
 * PBKDF2 work either way. Fixed bytes with the production iteration count — it
 * is not a hash of any password, and no input can match it.
 */
const DUMMY_PASSWORD_HASH =
  "pbkdf2:100000:WlpaWlpaWlpaWlpaWlpaWg==:paWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaU=";

/**
 * Every invite failure answers with this, so signup cannot be used to probe
 * whether a token exists, is spent, or was never minted.
 */
const INVITE_REQUIRED = { error: "a valid invite is required to sign up" } as const;

/** An account made with GitHub has no password until it sets one (ADR 0065); what needs a password to prove itself is refused until then. */
export const passwordRequired = (error: string) => ({ error, code: "PASSWORD_REQUIRED" }) as const;

/** A password-less account sets its first password, or issues an agent credential, only after approving its own GitHub account on this session (ADR 0081); the web says so and offers the GitHub step again. */
export const GITHUB_REAUTH_REQUIRED = { error: "confirm with GitHub first", code: "GITHUB_REAUTH_REQUIRED" } as const;

/**
 * Refuses a password-less account whose session holds no live GitHub confirmation (ADR 0081); an account with a password
 * passes, it proves itself with that. The caller checks the confirmation again in the write that uses it, and spends it there.
 */
export async function refuseWithoutGitHubReauth(c: Context<AppEnv>, user: SessionUser, sessionHash: string) {
  if (user.hasPassword || (await c.env.DB.prepare("SELECT 1 FROM sessions WHERE id = ? AND github_reauth_until > ?").bind(sessionHash, Date.now()).first())) {
    return null;
  }
  return c.json(GITHUB_REAUTH_REQUIRED, 401);
}

/** A fresh instance with no `ADMIN_EMAILS` can never admit its first user; say so. */
const ADMIN_NOT_CONFIGURED = { error: "no admin is configured", code: "ADMIN_NOT_CONFIGURED" } as const;

/** Keeps `value` in a flow cookie for the GitHub round trip. Lax, so it comes back on GitHub's redirect to the callback. */
function setFlowCookie(c: Context<AppEnv>, name: string, value: string) {
  const cookie = hostCookie(c, name);
  setCookie(c, cookie.name, value, { ...cookie.attributes, maxAge: GITHUB_FLOW_TTL_SECONDS });
}

/** Keeps `value` in a flow cookie for the round trip; with none, clears what an abandoned attempt left behind. */
function carryInFlowCookie(c: Context<AppEnv>, name: string, value: string | undefined) {
  const cookie = hostCookie(c, name);
  if (value) setFlowCookie(c, name, value);
  else if (getCookie(c, cookie.name)) deleteCookie(c, cookie.name, cookie.attributes);
}

/** Reads a flow cookie and clears it, so it is good for one callback. */
export function takeFlowCookie(c: Context<AppEnv>, name: string): string | undefined {
  const cookie = hostCookie(c, name);
  const value = getCookie(c, cookie.name);
  if (value !== undefined) deleteCookie(c, cookie.name, cookie.attributes);
  return value;
}

/** Starts a GitHub round trip: a fresh `state` also kept in `stateCookie` (the pairing the callback checks), and the authorize URL that carries it. */
function beginGitHubFlow(c: Context<AppEnv>, clientId: string, stateCookie: string, callbackPath: string) {
  const state = crypto.randomUUID();
  setFlowCookie(c, stateCookie, state);
  const url = new URL("/login/oauth/authorize", c.env.GITHUB_OAUTH_BASE);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", `${appOrigin(c.env, c.req.url)}${callbackPath}`);
  url.searchParams.set("state", state);
  return { state, url: url.toString() };
}

/**
 * Keeps the flow's state hash, expiry and purpose on the caller's session. The state cookie alone is no proof:
 * anyone can set one in their own browser. This row is what the callback checks, and its purpose picks what the
 * one callback URL does, so a state started for a link never grants a reauthorization or the other way round.
 * Nothing is kept when the password is no longer `passwordHash`, the one the start checked.
 */
async function storeGitHubFlow(c: Context<AppEnv>, state: string, purpose: GitHubFlowPurpose, passwordHash: string) {
  await c.env.DB.prepare(
    `UPDATE sessions SET github_link_state_hash = ?, github_link_expires_at = ?, github_link_purpose = ?
      WHERE id = ? AND EXISTS (SELECT 1 FROM users WHERE users.id = sessions.user_id AND password_hash = ?)`,
  )
    .bind(await sha256Hex(state), Date.now() + GITHUB_FLOW_TTL_SECONDS * 1000, purpose, await requestSessionHash(c), passwordHash)
    .run();
}

export const authRouter = new Hono<AppEnv>()
  .post("/auth/signup", rateLimitAuth, zValidator("json", SignupSchema), async (c) => {
    const { email, password, name, invite } = c.req.valid("json");
    const user = toAuthUser(c.env, { id: crypto.randomUUID(), email, name, githubLogin: null, avatarVersion: null, timezone: null, hasPassword: true });
    const now = Date.now();
    try {
      // A listed address an email change moved off (an entry nobody removed after its Admin changed address) is
      // no longer the deployer's word for whoever claims it next. Admin access follows the address, so not even an
      // invite opens it: it signs up again only once the deployer takes it off ADMIN_EMAILS.
      // The lookup runs for every signup, not only a listed one, so a refusal's timing does not say whether the
      // address is a listed admin with an account.
      const taken = await c.env.DB.prepare(
        "SELECT EXISTS (SELECT 1 FROM users WHERE email = ?1) AS taken, EXISTS (SELECT 1 FROM released_emails WHERE email = ?1) AS released",
      )
        .bind(email)
        .first<{ taken: number; released: number }>();
      const listed = user.isAdmin ? taken : null;
      // A taken admin address answers as any taken address does, so the signup form does not say which addresses
      // are listed admins: without an invite or with a bad one 403 invite-required, with a spendable invite 409
      // already-registered (where another address's insert fails on the unique email and rolls its claim back). It
      // hashes and reads the invite as the other path hashes and runs its batch, so the timing says nothing either,
      // and the invite is only read, never claimed. A released address that has no account answers the same 409:
      // a free address would be created (200), which a released one must not be, and 409 is an answer any address
      // can give, where a 403 to a spendable invite would mark the address as special.
      if (listed?.taken || listed?.released) {
        if (!invite) return c.json(INVITE_REQUIRED, 403);
        await hashPassword(password);
        const spendable = await c.env.DB.prepare(`SELECT 1 FROM invites WHERE ${SPENDABLE_INVITE}`)
          .bind(await sha256Hex(invite), now - INVITE_TTL_MS, JSON.stringify(adminEmails(c.env)))
          .first();
        return spendable ? c.json({ error: "email already registered" }, 409) : c.json(INVITE_REQUIRED, 403);
      }
      if (listed) {
        // ADMIN_EMAILS is the authorization; an invite passed anyway is ignored
        // and left unspent, so nobody has to mint one for the first account.
        await c.env.DB.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)")
          .bind(user.id, email, name, await hashPassword(password), now)
          .run();
      } else {
        if (!invite) {
          // Only for the no-invite case, so it reveals nothing about any token.
          const noAdmin = adminEmails(c.env).length === 0;
          return c.json(noAdmin ? ADMIN_NOT_CONFIGURED : INVITE_REQUIRED, 403);
        }
        // Hashed only now, so a request without an invite costs no hashing.
        const passwordHash = await hashPassword(password);
        // A failing INSERT (duplicate email) rolls the invite claim back with the batch.
        if (!(await createUserWithInvite(c.env, invite, { id: user.id, email, name, passwordHash }, now))) {
          return c.json(INVITE_REQUIRED, 403);
        }
      }
    } catch (error) {
      // D1 surfaces the users.email uniqueness index as a constraint error.
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        return c.json({ error: "email already registered" }, 409);
      }
      throw error;
    }
    await startSession(c, user.id);
    return c.json(user);
  })
  .post("/auth/login", rateLimitAuth, zValidator("json", LoginSchema), async (c) => {
    const { email, password } = c.req.valid("json");
    // The per-IP limit alone lets many addresses guess one account's password together. The binding is the cheap
    // per-location gate; the attempt counted in D1 before the check holds the cap across locations (ADR 0129), for an
    // unknown email too, so its 429 does not say which accounts exist either.
    if (!(await underAccountLimit(c, email)) || !(await reservePasswordAttempt(c.env, email))) {
      return c.json({ error: "too many requests" } as const, 429);
    }
    const row = await c.env.DB.prepare(`SELECT ${SESSION_USER_COLS}, password_hash AS passwordHash FROM users WHERE email = ?`)
      .bind(email)
      .first<SessionUserRow & { passwordHash: string }>();
    // An unknown email still pays for one PBKDF2 derivation, so the response time
    // does not reveal which accounts exist. Both failures answer the same 401.
    // A GitHub-only account has the marker, which verifies instantly; it pays for a derivation too.
    const stored = row && row.passwordHash !== NO_PASSWORD_HASH ? row.passwordHash : DUMMY_PASSWORD_HASH;
    const ok = await verifyPassword(password, stored);
    if (!row || !ok) {
      return c.json({ error: "invalid credentials" }, 401);
    }
    if (!(await startSession(c, row.id, { passwordHash: stored }))) {
      return c.json({ error: "invalid credentials" }, 401);
    }
    const { passwordHash: _passwordHash, ...user } = row;
    return c.json(toAuthUser(c.env, toSessionUser(user)));
  })
  .post("/auth/logout", async (c) => {
    await endSession(c);
    return c.json({ ok: true });
  })
  .post(
    "/auth/email",
    requireAuth,
    rateLimitAuth,
    zValidator("json", EmailChangeSchema),
    async (c) => {
      const { email: nextEmail, currentPassword } = c.req.valid("json");
      const user = c.get("user");
      if (!(await underAccountLimit(c, user.email))) return c.json({ error: "too many requests" } as const, 429);
      // No password to prove ownership with (ADR 0065): refused before any admin or duplicate inspection too.
      if (!user.hasPassword) return c.json(passwordRequired("set a password before changing your email"), 403);
      // Current password must be verified before any admin or duplicate inspection,
      // so an invalid password cannot be used to probe whether an address is taken
      // or configured as an admin.
      if (!(await reservePasswordAttempt(c.env, user.email))) return c.json({ error: "too many requests" } as const, 429);
      const verifiedHash = await verifyUserPassword(c.env, user.id, currentPassword);
      if (!verifiedHash) {
        return c.json({ error: "invalid credentials" }, 401);
      }

      const nextListed = isAdminEmail(c.env, nextEmail);
      if (isAdminEmail(c.env, user.email) !== nextListed) {
        // A taken address answers as any taken address does, so this does not say it is a listed admin's. So does a
        // listed one an Admin moved off, as at signup.
        const taken = await c.env.DB.prepare(
          "SELECT 1 FROM users WHERE email = ?1 UNION ALL SELECT 1 FROM released_emails WHERE email = ?1 AND ?2 = 1",
        )
          .bind(nextEmail, nextListed ? 1 : 0)
          .first();
        return taken
          ? c.json({ error: "email already registered" }, 409)
          : c.json({ error: "email cannot change administrator access" }, 403);
      }

      try {
        const now = Date.now();
        // `email_changed_at` is what the add-member pickers show ("email since"), so a no-op change leaves it.
        const update = c.env.DB.prepare(
          "UPDATE users SET email_changed_at = CASE WHEN email = ?1 THEN email_changed_at ELSE ?2 END, email = ?1 WHERE id = ?3 AND password_hash = ?4",
        ).bind(nextEmail, now, user.id, verifiedHash);
        // The address moved off is remembered, read from the row inside the same batch so it is the one this change
        // replaces: a listed admin address left behind must not admit a stranger's no-invite signup (see /auth/signup).
        // Only an admin's matters (admin status cannot change here, checked above), so nobody else's adds a row.
        const statements = isAdminEmail(c.env, user.email)
          ? [
              c.env.DB.prepare(
                "INSERT OR REPLACE INTO released_emails (email, released_at) SELECT email, ? FROM users WHERE id = ? AND password_hash = ? AND email <> ?",
              ).bind(now, user.id, verifiedHash, nextEmail),
              update,
            ]
          : [update];
        const updated = (await c.env.DB.batch(statements)).at(-1);
        if (updated?.meta.changes !== 1) {
          return c.json({ error: "invalid credentials" }, 401);
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
          return c.json({ error: "email already registered" }, 409);
        }
        throw error;
      }

      const updatedUser: SessionUser = { ...user, email: nextEmail };
      return c.json(toAuthUser(c.env, updatedUser));
    },
  )
  .post(
    "/auth/password",
    requireAuth,
    rateLimitAuth,
    zValidator("json", PasswordChangeSchema),
    async (c) => {
      const { currentPassword, newPassword } = c.req.valid("json");
      const user = c.get("user");
      if (!(await underAccountLimit(c, user.email))) return c.json({ error: "too many requests" } as const, 429);
      const sessionHash = await requestSessionHash(c);
      // An account with no password has no secret to prove, and the session alone must not be enough: a first
      // password is a new sign-in credential. It has to have approved its own GitHub account on this session
      // just now (ADR 0081, amending 0065); the callback leaves that proof, and the batch below spends it.
      // The compare-and-set against the marker lets only one first password win. Anything else must present the current one.
      const unconfirmed = await refuseWithoutGitHubReauth(c, user, sessionHash);
      if (unconfirmed) return unconfirmed;
      // Only a password that is checked is counted against the cap on password checks (ADR 0129), before the check.
      if (user.hasPassword && currentPassword !== undefined && !(await reservePasswordAttempt(c.env, user.email))) {
        return c.json({ error: "too many requests" } as const, 429);
      }
      const verifiedHash = user.hasPassword
        ? currentPassword === undefined ? null : await verifyUserPassword(c.env, user.id, currentPassword)
        : NO_PASSWORD_HASH;
      if (!verifiedHash) {
        return c.json({ error: "invalid credentials" }, 401);
      }

      const newHash = await hashPassword(newPassword);

      const [updateResult] = await c.env.DB.batch([
        // The marker case checks the proof again in the same statement, so it cannot expire or be spent between the read above and here.
        c.env.DB.prepare(
          `UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?
              AND (password_hash != ? OR EXISTS (SELECT 1 FROM sessions WHERE id = ? AND github_reauth_until > ?))`,
        ).bind(newHash, user.id, verifiedHash, NO_PASSWORD_HASH, sessionHash, Date.now()),
        // A linked GitHub id is a sign-in credential too, and linking one needs only the password (ADR 0081): whoever
        // knew the old password may have linked their own GitHub. A change drops the link; the owner links again.
        // A first password keeps it, since that account was just proved by its own GitHub.
        ...(user.hasPassword
          ? [c.env.DB.prepare("UPDATE users SET github_user_id = NULL, github_login = NULL WHERE id = ? AND password_hash = ?").bind(user.id, newHash)]
          : []),
        c.env.DB.prepare(
          `DELETE FROM sessions
            WHERE user_id = ?
              AND id != ?
              AND EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ?)`,
        ).bind(user.id, sessionHash, user.id, newHash),
        // An agent credential is a sign-in no session row holds, so the change ends every one of them too (ADR 0090).
        c.env.DB.prepare(
          `UPDATE agent_credentials SET revoked_at = COALESCE(revoked_at, ?)
            WHERE user_id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ?)`,
        ).bind(Date.now(), user.id, user.id, newHash),
        // The kept session's GitHub confirmation is spent, and a link it began under the old password must not finish.
        c.env.DB.prepare(
          `UPDATE sessions SET github_reauth_until = NULL, github_link_state_hash = NULL, github_link_expires_at = NULL, github_link_purpose = NULL
            WHERE id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ?)`,
        ).bind(sessionHash, user.id, newHash),
      ]);

      if (updateResult?.meta.changes !== 1) {
        return c.json({ error: "invalid credentials" }, 401);
      }
      // The other sessions' rows are gone; their open sockets must go too (ADR 0082).
      revokeRealtimeSessions(c.env, c.executionCtx, user.id, { exceptSessionHash: sessionHash });

      return c.json({ ok: true });
    },
  )
  // The instance GitHub App's user sign-in flow, and the only writer of `users.github_login`.
  // A linked GitHub id is a sign-in credential (ADR 0065), so linking is proved twice (ADR 0081): the account's
  // current password before the flow starts, and a state the server stored against this session for the callback.
  // The callback is navigated to by the browser; the starts are JSON calls that answer the GitHub URL.
  // Both starts share the one callback URL, which the App's registered callback list already holds: what the callback does follows from the purpose stored with the state.
  .post("/auth/github/link", requireAuth, rateLimitAuth, zValidator("json", GitHubLinkSchema), async (c) => {
    const { currentPassword } = c.req.valid("json");
    const user = c.get("user");
    // An account with no password has nothing to prove (ADR 0065); the callback only lets it fill an empty slot.
    const verifiedHash = await requireCurrentPassword(c, user, currentPassword);
    if (typeof verifiedHash !== "string") return verifiedHash;
    // No App yet (an Admin creates it, ADR 0064): the feature is off, not broken.
    const githubApp = await getInstanceGitHubAppSummary(c.env);
    if (!githubApp) return c.json({ error: "GitHub is not configured" } as const, 503);
    const { state, url } = beginGitHubFlow(c, githubApp.clientId, GITHUB_STATE_COOKIE, "/auth/github/callback");
    await storeGitHubFlow(c, state, "link", verifiedHash);
    return c.json({ url });
  })
  // The step before a password-less account's first password or agent credential (ADR 0081): the same round trip as a
  // link, but the callback only checks that GitHub approved the account's own id. Refused for an account that has a password.
  .post("/auth/github/reauth", requireAuth, rateLimitAuth, zValidator("query", GitHubReauthQuerySchema), async (c) => {
    const user = c.get("user");
    if (!(await underAccountLimit(c, user.email))) return c.json({ error: "too many requests" } as const, 429);
    if (user.hasPassword) return c.json({ error: "this account already has a password" } as const, 400);
    const githubApp = await getInstanceGitHubAppSummary(c.env);
    if (!githubApp) return c.json({ error: "GitHub is not configured" } as const, 503);
    const { state, url } = beginGitHubFlow(c, githubApp.clientId, GITHUB_STATE_COOKIE, "/auth/github/callback");
    await storeGitHubFlow(c, state, c.req.valid("query")?.returnTo === "mcp-server" ? "reauth-mcp-server" : "reauth", NO_PASSWORD_HASH);
    return c.json({ url });
  })
  // Not behind `requireAuth`: a session that ended during the round trip is a full-page navigation, so it gets the
  // error redirect (its state cookie cleared) rather than a JSON 401.
  .get("/auth/github/callback", async (c) => {
    const fail = (reason: "error" | "taken" | "reauth-error" = "error", page = "/profile") => c.redirect(`${appOrigin(c.env, c.req.url)}${page}?github=${reason}`);
    const state = c.req.query("state");
    const code = c.req.query("code");
    // Read, not taken: a callback with a state that spends nothing (a cross-site navigation with a made-up one) must
    // leave this session's flow in progress, its cookie included.
    const expected = getCookie(c, hostCookie(c, GITHUB_STATE_COOKIE).name);
    const sessionHash = await requestSessionHash(c);
    const user = await readSessionUser(c);
    if (!user) {
      takeFlowCookie(c, GITHUB_STATE_COOKIE);
      return fail();
    }
    // The stored state is single use: the first callback that brings it spends it, whatever comes of the rest, and an
    // expired one is spent too. The first statement answers the purpose it was stored with only when it was this one
    // that spent it live (RETURNING shows the row after the update, so it leaves the purpose for the last statement to
    // clear, which it does only once the state is gone). A state that matches nothing clears nothing: a cross-site
    // navigation with a made-up one must not end this session's flow in progress.
    const stateHash = await sha256Hex(state ?? "");
    // The password stored at that moment comes back too: the link below is written only while it still is.
    const [spent, expired] = await c.env.DB.batch<{ purpose: string; passwordHash: string }>([
      c.env.DB.prepare(
        `UPDATE sessions SET github_link_state_hash = NULL, github_link_expires_at = NULL
          WHERE id = ? AND github_link_state_hash = ? AND github_link_expires_at > ?
          RETURNING github_link_purpose AS purpose, (SELECT password_hash FROM users WHERE users.id = sessions.user_id) AS passwordHash`,
      ).bind(sessionHash, stateHash, Date.now()),
      c.env.DB.prepare("UPDATE sessions SET github_link_state_hash = NULL, github_link_expires_at = NULL WHERE id = ? AND github_link_state_hash = ? RETURNING github_link_purpose AS purpose").bind(sessionHash, stateHash),
      c.env.DB.prepare("UPDATE sessions SET github_link_purpose = NULL WHERE id = ? AND github_link_state_hash IS NULL").bind(sessionHash),
    ]);
    const flow = spent?.results[0];
    if (flow?.purpose !== "link" && flow?.purpose !== "reauth" && flow?.purpose !== "reauth-mcp-server") {
      // The second statement spent it instead: this session's own state, too late. A reauth still goes back to the
      // page it started from, with the reason that page shows.
      const late = expired?.results[0]?.purpose;
      if (late === "reauth-mcp-server") return fail("reauth-error", "/mcp-server");
      return fail(late === "reauth" ? "reauth-error" : "error");
    }
    const { purpose, passwordHash } = flow;
    takeFlowCookie(c, GITHUB_STATE_COOKIE);
    const reauth = purpose !== "link";
    const failure = reauth ? "reauth-error" : "error";
    const page = purpose === "reauth-mcp-server" ? "/mcp-server" : "/profile";
    // The row was spent, so the purpose is known: from here a reauth failure is `reauth-error`. A state that does
    // not match the cookie is not this person's flow and stays `error`, but on the page this session started from
    // (the MCP page knows only `reauth-error`).
    if (!state || !expected || state !== expected) return fail(purpose === "reauth-mcp-server" ? "reauth-error" : "error", page);
    // No code: GitHub sent `error=access_denied` (the person pressed Cancel) or something else.
    if (!code) return fail(failure, page);
    // A missing or unreadable App record is a misconfigured instance, not a server error to the person linking.
    const githubApp = await loadInstanceGitHubApp(c.env).catch(() => null);
    if (!githubApp) return fail(failure, page);
    const account = await fetchGitHubUser(c.env, githubApp, code, `${appOrigin(c.env, c.req.url)}/auth/github/callback`);
    if (account === null) return fail(failure, page);
    if (reauth) {
      // The proof is that GitHub approved the account this one signs in with. Nothing is linked or renamed here,
      // and an account with no stored id (nothing to match) never gets one.
      const { meta } = await c.env.DB.prepare(
        "UPDATE sessions SET github_reauth_until = ? WHERE id = ? AND EXISTS (SELECT 1 FROM users WHERE users.id = sessions.user_id AND users.github_user_id = ?)",
      )
        .bind(Date.now() + GITHUB_REAUTH_TTL_MS, sessionHash, account.id)
        .run();
      return meta.changes === 1 ? c.redirect(`${appOrigin(c.env, c.req.url)}${page}?github=reauthed`) : fail("reauth-error", page);
    }
    try {
      // Fills an empty slot or follows a rename of the same account. It never replaces another GitHub id: that
      // needs an explicit disconnect first, which needs a password to exist (ADR 0081).
      const { meta } = await c.env.DB.prepare(
        `UPDATE users SET github_login = ?, github_user_id = ?
          WHERE id = ? AND (github_user_id IS NULL OR github_user_id = ?)
            AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND user_id = users.id) AND password_hash = ?`,
      )
        .bind(account.login, account.id, user.id, account.id, sessionHash, passwordHash)
        .run();
      if (meta.changes === 0) return fail();
    } catch (error) {
      // The unique index on github_user_id: another foxban account already has this GitHub account.
      if (String(error).includes("UNIQUE constraint failed")) return fail("taken");
      throw error;
    }
    return c.redirect(`${appOrigin(c.env, c.req.url)}/profile`);
  })
  // Signing in with the instance GitHub App (ADR 0065): public, so the callback is rate limited per IP like login; the start only reads the App summary and redirects, so it is not.
  // A script sets its own state cookie, so the cookie does not bound the callback: each junk request would cost a D1 read, decrypts and a POST to GitHub.
  // The limit is spent only once the query's state matches the cookie, since a mismatch stops before any of that.
  // Both are full-page navigations, so every outcome, the limit included, is a redirect to /login, where `?github=` carries the reason.
  // `?invite=` is the signup page's link: an unknown GitHub account may sign up with it (ADR 0065).
  // `?workspaceInvite=<workspaceId>.<token>` is the login or signup page's pending workspace invitation: the person lands on its join page once signed in.
  .get("/auth/github/login/start", async (c) => {
    const queried = c.req.query("workspaceInvite");
    const workspaceInvite = queried !== undefined && WORKSPACE_CONTINUATION.test(queried) ? queried : undefined;
    const githubApp = await getInstanceGitHubAppSummary(c.env);
    if (!githubApp) return c.redirect(`${appOrigin(c.env, c.req.url)}/login?github=unavailable${workspaceInvite ? `#workspaceInvite=${workspaceInvite}` : ""}`);
    // Anything left behind by an abandoned attempt must not ride along with this one.
    carryInFlowCookie(c, GITHUB_LOGIN_INVITE_COOKIE, c.req.query("invite"));
    carryInFlowCookie(c, GITHUB_LOGIN_WORKSPACE_INVITE_COOKIE, workspaceInvite);
    return c.redirect(beginGitHubFlow(c, githubApp.clientId, GITHUB_LOGIN_STATE_COOKIE, "/auth/github/login/callback").url);
  })
  .get("/auth/github/login/callback", async (c) => {
    const origin = appOrigin(c.env, c.req.url);
    const { state, code, error } = c.req.query();
    // Read, not taken, until the state matches: a made-up one (a cross-site navigation) or a rate-limited callback
    // must leave the sign-in in progress, its cookies included, as the link callback does.
    const readFlowCookie = (name: string) => getCookie(c, hostCookie(c, name).name);
    const expected = readFlowCookie(GITHUB_LOGIN_STATE_COOKIE);
    const invite = readFlowCookie(GITHUB_LOGIN_INVITE_COOKIE);
    const joining = WORKSPACE_CONTINUATION.exec(readFlowCookie(GITHUB_LOGIN_WORKSPACE_INVITE_COOKIE) ?? "");
    // A failed round trip goes back holding the invitation again, so a retry keeps it: to the signup page with its
    // invite when it had one (spent once the state matched), to the login page otherwise and when the e-mail already has an account.
    const fail = (reason: "error" | "cancelled" | "unlinked" | "exists" | "rate-limited" = "error") => {
      const hash = joining ? `#workspaceInvite=${joining[0]}` : "";
      return c.redirect(
        invite && reason !== "exists"
          ? `${origin}/signup?invite=${encodeURIComponent(invite)}&github=${reason}${hash}`
          : `${origin}/login?github=${reason}${hash}`,
      );
    };
    const signedIn = () => c.redirect(joining ? `${origin}/join-workspace/${joining[1]}#invite=${joining[2]}` : `${origin}/`);
    // A state that does not match costs nothing past this line, so it spends no limit: any site can load this URL (as an
    // image, say), and that must not use up the per-address sign-in limit of everyone behind the visitor's address.
    if (!state || !expected || state !== expected) return fail();
    // A matching pair still spends it (a script sets its own state cookie), before the flow cookies are taken, so a
    // rate-limited callback leaves the sign-in to retry. Its own reason, so people behind one busy office address are
    // told to wait rather than that GitHub failed.
    if (!(await underIpLimit(c))) return fail("rate-limited");
    // The state matched: this callback spends the flow, whatever comes of the rest.
    for (const name of [GITHUB_LOGIN_STATE_COOKIE, GITHUB_LOGIN_INVITE_COOKIE, GITHUB_LOGIN_WORKSPACE_INVITE_COOKIE]) takeFlowCookie(c, name);
    // GitHub sends `error=access_denied` when the person presses Cancel on its approval page.
    if (error) return fail(error === "access_denied" ? "cancelled" : "error");
    if (!code) return fail();
    // A missing or unreadable App record is a misconfigured instance, not a server error to the person signing in.
    const githubApp = await loadInstanceGitHubApp(c.env).catch(() => null);
    if (!githubApp) return fail();
    const account = await fetchGitHubUser(c.env, githubApp, code, `${origin}/auth/github/login/callback`);
    if (account === null) return fail();
    // The numeric id is the key: a login name can be renamed away and handed to someone else.
    const row = await c.env.DB.prepare("SELECT id, github_login AS githubLogin FROM users WHERE github_user_id = ?")
      .bind(account.id)
      .first<{ id: string; githubLogin: string | null }>();
    if (!row) {
      // Not linked to any account: signing up, which the invite (and no GitHub-side e-mail match) allows.
      const created = await signUpWithGitHub(c.env, account, invite);
      if (!created.ok) return fail(created.problem);
      await startSession(c, created.userId);
      return signedIn();
    }
    // Follow a rename, so the avatar stays the account owner's. Both statements re-check the link, so a disconnect
    // that commits after the lookup above neither gets a login written onto the account nor a session.
    if (row.githubLogin !== account.login) {
      await c.env.DB.prepare("UPDATE users SET github_login = ? WHERE id = ? AND github_user_id = ?").bind(account.login, row.id, account.id).run();
    }
    if (!(await startSession(c, row.id, { githubUserId: account.id }))) return fail();
    return signedIn();
  });
