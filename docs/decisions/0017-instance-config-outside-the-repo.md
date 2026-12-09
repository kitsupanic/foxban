# 0017 — Instance config lives outside the repo

## Status

Accepted

## Context

foxban is open source: a free Kanban anyone can run on their own Cloudflare account. Each instance has its own values: admin email, custom domains, D1 ids, rate-limit namespace. Those can't ship in a public repo.

## Decision

- The committed `wrangler.jsonc` holds only safe defaults that deploy to `workers.dev`: no domain, no emails, no resource ids.
- Each instance supplies its own values from one of two places:
  - a clone deploys with `node scripts/deploy.mjs`, which reads the deployer's untracked `.env.deploy` (see `.env.deploy.example`; the environment overrides it), creates the D1 database and R2 bucket if missing, writes a git-ignored `wrangler.generated.jsonc` with those values, then builds, migrates, deploys and uploads secrets;
  - the Deploy to Cloudflare button provisions D1 and R2 into the committed config and prompts for `ADMIN_EMAILS` as a secret; the same script then only adds the GitHub App sealing key if the Worker has none.
- Separate instances (for example dev and production) are separate `.env.deploy` values (`WORKER_NAME`, `D1_DATABASE_NAME`, `CUSTOM_DOMAIN`, `RATE_LIMIT_NAMESPACE_ID`, …), not `env.*` blocks in the config. CI only checks (typecheck and test) and deploys nothing (ADR 0022).

## Consequences

Every instance deploys from the public code. Rejected: a private fork holding the real config (drifts from upstream).
