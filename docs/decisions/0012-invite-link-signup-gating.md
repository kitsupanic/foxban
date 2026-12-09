# 0012 — Invite-link signup gating, env-configured admins

## Status

Accepted

## Context

Signup on a public URL must be gated (ADR 0011). We chose single-use invite links generated from an admin panel over a shared invite code, an email allowlist, or Cloudflare Access.

## Decision

- D1 `invites` table; `used_at IS NULL` is the spendable predicate. Tokens are 32 random bytes base64url, stored only as their SHA-256: the link exists only in the response that made it, so a read of D1 hands over no usable link. Spent rows are kept as the audit trail.
- Signup consumes the token atomically with user creation in one `DB.batch` (conditional UPDATE claim + EXISTS-guarded INSERT); the claim also needs the invite's creator to still be a configured admin. Every invite failure is the same generic 403 — no token-status oracle.
- Admins are configured, not stored: `ADMIN_EMAILS` env var (comma list of exact addresses, case-insensitive; a `*@domain` entry is ignored, since nobody verifies an email and a wildcard would let a stranger sign up as admin). A listed address signs up without an invite nobody could have minted; with no usable entry a no-invite signup answers `ADMIN_NOT_CONFIGURED`. Prod value is a secret; dev/e2e override in the committed `apps/api/.dev.vars` (not a secret).
- Auth endpoints rate-limited per IP via a Workers ratelimit binding; the middleware stands aside when the binding or a real `CF-Connecting-IP` is absent, so `wrangler dev` and the test pools are unthrottled.

## Consequences

Signup is closed without an invite; board membership remains a separate grant. A listed address nobody has registered goes to whoever signs up with it first, so the deployer signs up right after deploying and checks no account holds an address before listing it. Rejected: shared invite code (not revocable per person), email allowlist (redeploy per person), Cloudflare Access (double login for a small-team board), stored `is_admin` flag (bootstrap problem the env var avoids), encrypting tokens so links stay copyable (moves the secret to a key instead of removing it).
