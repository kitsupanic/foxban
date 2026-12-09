import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import {
  adminEmails,
  appOrigin,
  createInviteToken,
  hostCookie,
  INVITE_TTL_MS,
  isAdminEmail,
  readSessionUser,
  requireAdmin,
  requireAuth,
  sha256Hex,
  type AppEnv,
} from "./auth";
import {
  GITHUB_ADMIN_PAGE_PATH,
  buildGitHubAppManifest,
  canCreateGitHubApp,
  createInstanceGitHubApp,
  getInstanceGitHubAppSummary,
  removeInstanceGitHubApp,
  replaceInstanceGitHubAppSecrets,
} from "./github-app";
import { takeFlowCookie } from "./auth-routes";
import { GITHUB_LOGIN_RE, GitHubApiError, createGitHubAppJwt, getAppOwner } from "./github";
import { enqueueBackfill, listConnectedRepos, refreshConnectedRepos } from "./github-repos";

const GITHUB_APP_MANIFEST_STATE_COOKIE = "github_app_manifest_state";

export const adminRouter = new Hono<AppEnv>()
  // Invites are global signup grants, not board invitations (those live under
  // /boards/:id/members), and only an admin ever sees or mints one. The table holds each token's
  // hash, so the raw token and its link exist only in the response that mints it; a row
  // is named by its hash (`id`).
  .get("/invites", requireAuth, requireAdmin, async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT token_hash AS id, created_at AS createdAt, created_at + ${INVITE_TTL_MS} AS expiresAt, used_by AS usedBy, used_at AS usedAt
         FROM invites
        WHERE used_at IS NOT NULL
           OR (created_at > ?
               AND EXISTS (SELECT 1 FROM users creator WHERE creator.id = invites.created_by AND creator.email IN (SELECT value FROM json_each(?))))
        ORDER BY created_at DESC, rowid DESC`,
    )
      .bind(Date.now() - INVITE_TTL_MS, JSON.stringify(adminEmails(c.env)))
      .all<{ id: string; createdAt: number; expiresAt: number; usedBy: string | null; usedAt: number | null }>();
    return c.json({ invites: results });
  })
  .post("/invites", requireAuth, requireAdmin, async (c) => {
    const token = createInviteToken();
    const id = await sha256Hex(token);
    const createdAt = Date.now();
    await c.env.DB.prepare("INSERT INTO invites (token_hash, created_by, created_at) VALUES (?, ?, ?)")
      .bind(id, c.get("user").id, createdAt)
      .run();
    return c.json({ id, token, createdAt, expiresAt: createdAt + INVITE_TTL_MS }, 201);
  })
  // The instance GitHub App (ADR 0018): created once by an Admin through GitHub's
  // app-manifest flow. Nothing here ever returns the App's secrets.
  .get("/github-app", requireAuth, requireAdmin, async (c) => {
    const app = await getInstanceGitHubAppSummary(c.env);
    // Opening the page re-reads the install's repos, so a missed webhook heals here.
    const refresh = app ? await refreshConnectedRepos(c.env) : null;
    return c.json({
      app: app && {
        ...app,
        installUrl: `${c.env.GITHUB_OAUTH_BASE}/apps/${app.slug}/installations/new`,
        repos: await listConnectedRepos(c.env),
        reposRefreshed: refresh !== null,
        // Who owns the App and which installs foxban skips for not being theirs (null when GitHub could not be asked).
        owner: refresh?.owner ?? null,
        ignoredAccounts: refresh?.ignoredAccounts ?? [],
        // The App's Advanced settings, where its owner can transfer it to another account.
        settingsUrl: refresh
          ? `${c.env.GITHUB_OAUTH_BASE}${refresh.ownerIsOrganization ? `/organizations/${refresh.owner}` : ""}/settings/apps/${app.slug}/advanced`
          : null,
      },
      canCreate: await canCreateGitHubApp(c.env),
    });
  })
  // Forgets the App so a new one can be created; GitHub keeps it until its owner deletes it there.
  .delete("/github-app", requireAuth, requireAdmin, async (c) =>
    (await removeInstanceGitHubApp(c.env)) ? c.json({ ok: true }) : c.json({ error: "no GitHub App" }, 404),
  )
  // Pastes a webhook secret, private key or client secret regenerated on GitHub. A new key must sign a JWT GitHub accepts
  // (`GET /app`) before it replaces the old one, so a wrong paste cannot cut the instance off GitHub. GitHub offers no
  // check for a client secret short of a user's sign-in code, so a wrong one shows as failed sign-ins (logged by `fetchGitHubUser`).
  .patch(
    "/github-app",
    requireAuth,
    requireAdmin,
    zValidator(
      "json",
      z
        .object({
          webhookSecret: z.string().trim().min(1).max(256).optional(),
          privateKey: z.string().trim().min(1).max(16_384).optional(),
          clientSecret: z.string().trim().min(1).max(256).optional(),
        })
        .refine(
          (body) =>
            body.webhookSecret !== undefined || body.privateKey !== undefined || body.clientSecret !== undefined,
          "send webhookSecret, privateKey or clientSecret",
        ),
    ),
    async (c) => {
      const app = await getInstanceGitHubAppSummary(c.env);
      if (!app) return c.json({ error: "no GitHub App" }, 404);
      const secrets = c.req.valid("json");
      if (secrets.privateKey !== undefined) {
        try {
          await createGitHubAppJwt(app.appId, secrets.privateKey);
        } catch {
          return c.json({ error: "not an RSA private key in PEM form" }, 400);
        }
        try {
          await getAppOwner(c.env.GITHUB_API_BASE, app.appId, secrets.privateKey);
        } catch (error) {
          if (error instanceof GitHubApiError && error.status < 500 && !error.isRateLimited)
            return c.json({ error: "GitHub refused this private key for the App" }, 400);
          return c.json({ error: "GitHub could not be asked to check the key; try again" }, 502);
        }
      }
      if (!(await replaceInstanceGitHubAppSecrets(c.env, secrets))) return c.json({ error: "no GitHub App" }, 404);
      // Every delivery between the secret changing on GitHub and here failed its signature, and GitHub does not retry
      // them. While the private key was dead, branch events could not be read and their queued repairs ran out of attempts.
      // A backfill of every connected repo reads back both.
      if (secrets.webhookSecret !== undefined || secrets.privateKey !== undefined)
        await enqueueBackfill(
          c.env,
          (await listConnectedRepos(c.env)).map((repo) => repo.id),
        );
      return c.json({ ok: true });
    },
  )
  // The browser posts the manifest to GitHub from a form, so the Admin page gets the
  // target URL (with the CSRF state) and the manifest, not a redirect.
  .post(
    "/github-app/manifest",
    requireAuth,
    requireAdmin,
    zValidator("json", z.object({ organization: z.string().regex(GITHUB_LOGIN_RE).optional() })),
    async (c) => {
      // No usable sealing key: the deploy script has not run since this feature shipped, or the key is not base64 of 32 bytes.
      if (!(await canCreateGitHubApp(c.env)))
        return c.json(
          {
            error:
              "GitHub App setup needs GITHUB_APP_ENCRYPTION_KEY (base64 of 32 bytes: openssl rand -base64 32); redeploy with pnpm run deploy",
          },
          503,
        );
      if (await getInstanceGitHubAppSummary(c.env))
        return c.json({ error: "this instance already has a GitHub App" }, 409);
      const state = crypto.randomUUID();
      const cookie = hostCookie(c, GITHUB_APP_MANIFEST_STATE_COOKIE);
      setCookie(c, cookie.name, state, { ...cookie.attributes, maxAge: 3600 }); // GitHub gives the whole manifest flow an hour
      const { organization } = c.req.valid("json");
      const target = new URL(
        organization ? `/organizations/${organization}/settings/apps/new` : "/settings/apps/new",
        c.env.GITHUB_OAUTH_BASE,
      );
      target.searchParams.set("state", state);
      return c.json({ url: target.toString(), manifest: buildGitHubAppManifest(appOrigin(c.env, c.req.url)) });
    },
  )
  // GitHub sends the Admin's browser here after "Create GitHub App" (the manifest's
  // redirect_url). Both the Admin session and the state cookie must match.
  // Not behind `requireAuth`: a session that ended while the Admin was on GitHub is a full-page navigation, so it gets
  // the error redirect rather than a JSON 401. The state cookie is kept: GitHub has made the App, and opening this
  // same URL again after signing in (within the cookie's hour) still stores it.
  .get("/auth/github-app/manifest/callback", async (c) => {
    const adminPage = `${appOrigin(c.env, c.req.url)}${GITHUB_ADMIN_PAGE_PATH}`;
    const fail = () => c.redirect(`${adminPage}?githubApp=error`);
    const user = await readSessionUser(c);
    if (!user) return fail();
    if (!isAdminEmail(c.env, user.email)) return c.json({ error: "forbidden" } as const, 403);
    const state = c.req.query("state");
    const code = c.req.query("code");
    // Read, not taken: a made-up `state` (a cross-site navigation) must leave the setup in progress, its cookie included.
    const expected = getCookie(c, hostCookie(c, GITHUB_APP_MANIFEST_STATE_COOKIE).name);
    if (!state || !expected || state !== expected) return fail();
    takeFlowCookie(c, GITHUB_APP_MANIFEST_STATE_COOKIE);
    if (!code || !(await canCreateGitHubApp(c.env))) return fail();
    try {
      return (await createInstanceGitHubApp(c.env, code)) ? c.redirect(`${adminPage}?githubApp=created`) : fail();
    } catch {
      return fail();
    }
  })
  .delete("/invites/:id", requireAuth, requireAdmin, async (c) => {
    // A spent invite stays as the audit trail of who used it, so revoking one is
    // as much a 404 as an id that never existed.
    const { meta } = await c.env.DB.prepare("DELETE FROM invites WHERE token_hash = ? AND used_at IS NULL")
      .bind(c.req.param("id"))
      .run();
    if (meta.changes !== 1) return c.json({ error: "invite not found" }, 404);
    return c.json({ ok: true });
  });
