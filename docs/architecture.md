# Architecture

Technical source of truth. Other docs link here instead of restating schemas or protocol details. For rationale behind these choices, see [decisions/](decisions/).

## Start here

Read this page first for the overview. Then read the part under [architecture/](architecture/) for the area you touch: [web](architecture/web.md), [api](architecture/api.md), [board-do](architecture/board-do.md), [protocol](architecture/protocol.md) or [github](architecture/github.md). Read [testing.md](testing.md) before you add or change a test, and [GLOSSARY.md](../GLOSSARY.md) when a term is unclear. Open the [ADRs](decisions/) only when you need to know why a choice was made.

Key source entry points:

- `apps/api/src/index.ts` — the Worker entry (`main` in `wrangler.jsonc`): Hono routes and the `AppType` export.
- `apps/api/src/board-do.ts` — the `BoardDO` class, one per board.
- `apps/web/src/components/BoardView.tsx` — the board view; routes are in `apps/web/src/router.tsx`.
- `packages/shared/src/protocol.ts` — the WebSocket protocol shared by both sides.

## System overview

```
React SPA ──REST (Hono RPC)──▶ Worker (Hono) ──▶ D1 (users, auth, board metadata)
    │                              │
    ├────WebSocket (per board)─────┼──▶ BoardDO (one per board)
    │                              │     ├─ WebSocket connections (hibernation)
    │                              │     └─ SQLite: columns, cards, ordering
    │                              │
    └────WebSocket (app-wide)──────┴──▶ PresenceDO (one global instance)
                                         ├─ WebSocket connections (hibernation)
                                         └─ SQLite: presence (last seen, timezone)
```

The SPA talks REST (Hono RPC) for auth and the board list, and opens one WebSocket per board for live state. The Worker routes `GET /boards/:id/ws` to the board's Durable Object via `idFromName(boardId)`. There is exactly one `BoardDO` per board; it owns all board state and all live connections to that board.

The one exception is the demo build, whose board lives in the visitor's browser and never reaches a BoardDO: see [The demo build](architecture/web.md#the-demo-build) and [ADR 0021](decisions/0021-browser-only-demo.md).

## Repo layout (monorepo)

```
apps/
  web/        # Vite + React SPA
  api/        # Hono Worker + Durable Object classes
packages/
  shared/     # Zod schemas + TS types (Board, Column, Card, WS message protocol)
wrangler.jsonc  # the Worker's config, at the repo root
```

pnpm workspaces; TypeScript strict mode everywhere. `apps/web` imports `AppType` from `apps/api` for the `hc` RPC client.

## Parts

Read the part for the area you touch.

- [Web](architecture/web.md) — the SPA: server state and the board socket, optimistic updates and reconciliation, the description editor, routes and Home.
- [API Worker](architecture/api.md) — auth, account routes, GitHub login and signup, workspace roles, board access, membership, column boundary, cross-board transfer, attachments in R2, and the authenticated MCP endpoint.
- [GitHub integration](architecture/github.md) — the instance GitHub App, webhooks, development info from pull requests and branches, backfill and write-back.
- [BoardDO, PresenceDO and data model](architecture/board-do.md) — the Durable Objects, the shared package, D1 and DO SQLite schemas, subtask families, archived cards and ordering.
- [WebSocket protocol](architecture/protocol.md) — entities, client and server messages, realtime versioning and reconnection, DO semantics, independent subtasks and explicit family completion.
