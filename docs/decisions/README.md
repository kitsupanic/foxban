# Architecture Decision Records

Each load-bearing choice gets one numbered file: `NNNN-slug.md`. Small rules and feature behaviour live in [docs/architecture/](../architecture/), not here.

Template sections: `## Status` (Accepted), `## Context`, `## Decision`, `## Consequences` (rejected alternatives go here). Keep entries to 5–25 lines of text, not counting blank lines.

When a decision is made or reversed, add a new numbered file, or rewrite the ADR it changes so it states the current decision on its own. A fully superseded ADR is deleted.

## Index

- [0001 — Cloudflare over GCP](0001-cloudflare-over-gcp.md)
- [0002 — React SPA, no SSR](0002-react-spa-no-ssr.md)
- [0003 — Hono on Workers](0003-hono-on-workers.md)
- [0004 — One Durable Object per board, board state in DO SQLite](0004-do-per-board-sqlite.md)
- [0005 — WebSocket Hibernation API](0005-websocket-hibernation.md)
- [0006 — Fractional indexing for ordering](0006-fractional-indexing.md)
- [0007 — Last-write-wins over CRDTs](0007-lww-over-crdt.md)
- [0008 — Session-cookie auth](0008-session-cookie-auth.md)
- [0009 — Pin TypeScript to ^6 (not 7) at the workspace root](0009-typescript-6-pin.md)
- [0010 — Client-generated ids/positions, verbatim mutation broadcast](0010-client-generated-ids-verbatim-broadcast.md)
- [0011 — Email+password auth: PBKDF2, sessions checked at connect](0011-email-password-auth.md)
- [0012 — Invite-link signup gating, env-configured admins](0012-invite-link-signup-gating.md)
- [0013 — Cross-board card transfer via Worker saga](0013-cross-board-card-transfer-saga.md)
- [0014 — Global PresenceDO for member presence and timezone rail](0014-global-presence-do.md)
- [0015 — Realtime protocol versioning and unsynchronized reconnection circuit breaker](0015-realtime-protocol-versioning-and-circuit-breaker.md)
- [0016 — Authenticated agent MCP access](0016-agent-mcp-access.md)
- [0017 — Instance config lives outside the repo](0017-instance-config-outside-the-repo.md)
- [0018 — One instance GitHub App, key-linked development info, webhooks](0018-instance-github-app-webhook-development-info.md)
- [0019 — Workspace model](0019-workspace-model.md)
- [0020 — One settlement module for authored operations](0020-authored-operation-settlement.md)
- [0021 — The demo runs entirely in the visitor's browser](0021-browser-only-demo.md)
- [0022 — CI checks every pull request; nothing deploys from CI](0022-ci-checks-pull-requests.md)
- [0023 — Prettier formats all code and docs](0023-prettier-formatting.md)
