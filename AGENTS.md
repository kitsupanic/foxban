# Project rules — foxban

For contributors and coding agents alike.

## Hard rules

- Stack is locked — see `docs/decisions/`. Do not substitute technologies.
- Workers runtime is NOT Node: no `fs`/`net`/Node-only packages in `apps/api/src`.
- All board mutations go through the BoardDO — never write board state to D1. (Except the browser-only demo, ADR 0021.)
- Card/column data never lives in D1.
- WebSocket Hibernation API only — never legacy `ws.addEventListener`.
- Ordering via fractional indexing (string keys); a move writes one row.
- TypeScript strict mode everywhere.
- Keep the API's `AppType` export stable — the `hc` client depends on it.
- No instance-specific values in committed files (emails, domains, resource ids). They come from the deployer's env — see ADR 0017. (Except the README demo link, ADR 0021.)

## Where things are

- `docs/architecture.md` — how it works; the hub, with parts in `docs/architecture/` (web, api, github, board-do, protocol)
- `docs/self-hosting.md` — running an instance: admins, settings, GitHub, updates
- `docs/testing.md` — test approach
- `docs/mcp.md` — the MCP endpoint
- `docs/decisions/` — why (ADRs)
- `GLOSSARY.md` — project terms

## Process

- Before coding: read `docs/architecture.md`, then the part under `docs/architecture/` for the area you touch.
- Load-bearing choice made or reversed: add an ADR in `docs/decisions/`.
- Run `pnpm format`, `pnpm typecheck` and `pnpm test` before you call a change done.
