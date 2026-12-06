# 0132 — The demo runs entirely in the visitor's browser

## Status
Accepted — 2026-12-05.

## Context
foxban is open source, and people deciding whether to run it want to try a board before deploying their own instance. No board can be opened without a signed-in account (ADR 0008), and signup needs an invite (ADR 0012). A hosted demo on a real instance would need either a throwaway account per visitor or anonymous access to boards. Anonymous access would touch the board access check, comment authorship (0074) and history actors: about 25 server and 12 web call sites. Both options would also need cleanup, creation limits and a bill.

## Decision
- The demo is a separate build of the web app (`vite --mode demo`) with no instance behind it. A fake backend in `apps/web/src/demo/` answers the REST routes and the board socket. The `hc` client, the socket factory and the demo shell module are aliased in only in demo mode, so the production bundle never contains it; outside demo mode the build fails on any import of `src/demo/` or the sample board.
- Each visitor gets one demo board, copied from the sample board, kept in localStorage with its card history (the last 100 entries per card, plus the entries that name its creator and assignees). "Start over" reloads the sample board. Each change re-reads the saved board, so a tab never overwrites a change it has read; `BroadcastChannel` only carries frames between them, tagged with the board's id and revision, so a socket that would apply a change twice or out of order resyncs instead. Each fresh board (a new visitor's, or Start over) gets a random id: a tab whose saved board, or another tab's message, names another id than the one it opened on reloads the page rather than carry on over a board it never showed.
- The fake refuses changes with its own copy of the BoardDO's rules (`src/demo/board-mutations.ts`), held to the server's by the shared mutation and card history parity tables (docs/testing.md), so a server rule change needs the matching demo change. It acknowledges the rest and lets the client's own `applyMutation` apply them. It builds every activity kind the panel displays from the state before the change. Both handle every message type exhaustively, so a new message type fails `pnpm typecheck` until the fake handles it; a new activity kind fails the history parity coverage test in `pnpm test` (attachment and subtask-completion kinds aside, which the demo never records). A Playwright smoke test runs against the demo build (`pnpm test:demo`), run locally like the other suites (0070).
- The visitor is a fixed "You", with two made-up teammates who are board members only. Attachments, GitHub, invites, MCP, workspace admin, Profile, Sign out and Transfer card show "not available in the demo".
- It deploys as a static-assets Worker from a maintainer's machine with `pnpm run deploy:demo`, since there is no CI (0070). The domain comes from `DEMO_DOMAIN` in the deployer's environment, never a committed file (0063); nothing deploys while it is unset. The README links to the project's own demo; that link is not instance config.

## Consequences
- This is the one place board changes do not go through the BoardDO: a demo board is never a real board, and nothing it does reaches a server.
- The demo shows the UI and board logic, not real multi-user sync, accounts, permissions or server limits. The last sample card points people to self-hosting for those.
- Rejected: a shared hosted board (one visitor can wreck it for all), throwaway accounts on a demo instance (cleanup, limits and cost for little gain over the browser), and anonymous board access (rewrites the most-audited access path).
