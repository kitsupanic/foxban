# 0022 — CI checks every pull request; nothing deploys from CI

## Status

Accepted

## Context

Outside contributors open pull requests, and reviewers should not have to ask each one for local results. Deploying from CI would need per-instance secrets and GitHub Environments that a copy of the repo does not have.

## Decision

- `.github/workflows/ci.yml` runs `pnpm format:check`, `pnpm typecheck` and `pnpm test` on every pull request and every push to `main`, on Node 24 with the pnpm version from `packageManager`, with read-only permissions and a 30-minute cap.
- CI does not run the Playwright e2e or demo suites (`test:e2e`, `test:demo`); contributors run those locally for UI and demo changes.
- CI deploys nothing and needs no secrets. Instances deploy with `pnpm run deploy` or the Deploy to Cloudflare button; the demo deploys from a maintainer's machine with `pnpm run deploy:demo`.

## Consequences

A pull request shows whether typecheck and the API, logic and script tests pass. If the API suite times out on hosted runners, fix the slow tests or raise their timeouts; do not drop the workflow. Browser suites still depend on contributors running them.
