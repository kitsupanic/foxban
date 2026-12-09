# Testing & tooling

## Local dev

`wrangler dev`. Miniflare simulates DOs and D1; some behaviors differ from prod — test WS hibernation in a deployed preview before relying on it.

## Test layers

Three layers run separately. Nothing about them is interchangeable: the first
two are cheap and automatic, the third is manual and owns real services.

### API integration — `apps/api/test`

Vitest + `@cloudflare/vitest-plugin`, executing against the real Workers
runtime with BoardDO SQLite storage, D1 and R2 bindings. Priority target: board
mutation logic in the DO — CRUD, fractional-index moves, snapshot correctness.
Run with `pnpm --filter @foxban/api test`. These are integration tests against a
real runtime; do not describe them as isolated unit tests.

Who may open a board is one rule written in several places, so
`workspace-admin-private-boards.test.ts` runs every kind of viewer (workspace
admin, workspace member, board member, Guest, Operator, stranger) against every
surface of a Private board: the list, by key, by id, the WebSocket connect, the
member, candidate and transfer reads, and the write routes. A row that disagrees
with the others is the bug. It also proves a role change drops open connections
and tells the people it affects.

Admin is an exact address on `ADMIN_EMAILS`. The vitest config lists `*@wild.test` (which must stay ignored) and `Mixed@Case.Test`; the suite's own admins live on `@foxban.test`, and `test/admin-signups.ts` (a setup file) lists each such address as its signup goes through `SELF.fetch`, by wrapping `SELF` with `vi.mock`. The Worker and the Durable Objects read the same `env`, so both see the entry. A signup that does not go through `SELF.fetch` (a direct `worker.fetch`) must list its address itself, as `auth.test.ts` does for the GitHub cases.

The common HTTP helpers live in `test/http-kit.ts`: `ORIGIN`, `PASSWORD`, `request`/`post`/`get` through `SELF`, `cookieOf`, a password `signup` (so a `@foxban.test` one is an admin, as above) and `stub` for a board's Durable Object. A suite whose helper differs in what its tests rely on (another return shape, no invite, a direct `worker.fetch`) keeps its own.

The BoardDO socket suites are `test/board-do*.test.ts`, one file per subject (core protocol, activity, card details, transfer, subtasks, ordering, workflow, columns, attachments, pull requests, lifecycle). Their shared fixtures live in `test/board-do-kit.ts`: `connect` (a real hibernatable socket, with `seedIdentity` writing the D1 rows it needs), the frame waiters (`awaitBroadcast`, `awaitMatching`, `awaitError`, …), `snapshotOf`, `mcpCommand` and the rest; each suite registers `closeOpenClients` after each test.

MCP coverage uses the published `@modelcontextprotocol/client` 2.0.0 against
`SELF.fetch`, real D1 migrations and real BoardDO SQLite. `mcp.test.ts` proves
transport negotiation/discovery and the read/task/comment/subtask-completion/label-management paths;
`agent-credentials.test.ts` covers session-only issuance/list/revocation and
digest storage. BoardDO regressions protect the MCP receipt table and the shared browser
mutation path.

Races between two requests are tested by pausing one request's D1 binding rather than by hoping two `SELF.fetch` calls overlap: `workerWithPausedD1` in `paused-d1.ts` (shared by the race suites such as `workspace-delete.test.ts`, `workspace-roles.test.ts` and `password-change-races.test.ts`, and by suites that count an invocation's D1 queries, such as `agent-credentials.test.ts`) calls the Worker with `env.DB` wrapped so a hook runs before the n-th statement or batch, and the test runs the competing request (a board created or moved in, or the delete) at every gap in turn. A check-then-delete version of the workspace delete fails it at exactly the gap between the check and the delete. The same sweep runs a demotion of the inviter at every gap of an invite acceptance, and a second time as a direct write that skips the workspace lock, so the reservation's check and the commit's check are each shown to be needed.

The local rate limiter counts in fixed one-minute windows aligned to the wall clock, so a test that spends a limit and then expects a 429 first calls `startInFreshRateWindow` from `http-kit.ts`, which waits for the next window when the current one is nearly over.

### Service-free web logic — `apps/web/test`

Playwright's runner under `apps/web/playwright.logic.config.ts` (project
`logic`, `workers: 1`, `retries: 0`, `forbidOnly: true`, list reporter). That
config declares no `webServer`, no browser or device configuration and no global
hooks. The specs drive production modules directly — `applyMutation`,
`reconcileArchivedCards` and `purgeArchivedCards`,
`createBoardReconciler`, `taskKey` and `cardForTaskKey` — and request no
Playwright fixtures, so a run launches no browser, applies no D1 migrations,
takes no E2E lock and binds no port.

```bash
pnpm --filter @foxban/web test
```

Artifacts go to `apps/web/test-results-logic/` (git-ignored), separate from the
focused browser lane's `test-results`. An empty selection fails: neither this
config nor the focused lane passes with no tests.

This layer reuses the installed `@playwright/test` runner rather than adding
Vitest to `apps/web`, which would be a second runner for specs that already pass
under the first. It is `@foxban/web`'s `test` script, so a broken logic config
fails root `pnpm test`; that is intended. A spec that requests no Playwright
fixture belongs here, not in `apps/web/e2e/`, where even a focused run would
start the whole stack and take the E2E lock.

### Manual browser E2E — `apps/web/e2e`

Chromium journeys against the real local stack (Wrangler API, Vite, GitHub
stub). Never automatic — see [Playwright lanes](#playwright-lanes).

Timer-driven UI is proven with Playwright's fake clock, never a sleep:
`await page.clock.install()` **before** the first navigation, then
`await page.clock.fastForward(…)` to fire the pending timer while the page
keeps its real network. GitHub development info has no timer to prove: nothing
polls (ADR 0018), so `github-board.spec.ts` drives it the way GitHub does. The
stub (`github-stub.mjs`) hands the instance its App (a real RSA key, so the
Worker's App JWT is checked), answers the Worker's reads, and sends **signed**
webhooks to the real Worker: through `/_test/deliver`, through `/_test/pr-state`
for a pull request moving, and by itself when the Worker creates a branch or a
pull request. A card or board front then updates live, with no reload. A forged
delivery (wrong secret) is proven refused by the Worker's status.

Root `pnpm test` (`pnpm -r --if-present test`, then `node --test scripts/*.test.mjs`)
runs the first two layers and the deploy script's own tests: the API layer still
exercises the real Workers runtime in-process, while the logic layer starts nothing. What `pnpm test` does not do is launch a browser or the
local application stack. Full validation is root `pnpm test` **plus** the manual
`pnpm --filter @foxban/web test:e2e` gate.

## What we deliberately don't test

- UI pixel tests.
- Load tests (each deployment serves one small team).
- Tailwind utility classes: the task-type stripe and description-counter tests
  assert picker text, `data-task-type` state, exact byte counts and persistence
  rather than the classes that render them.
- Exact wording of the two `CommentSchema` body/deleted invariant messages: that
  test asserts parse outcome, issue count and `path: ["body"]` instead. Other
  error contracts — status codes, `code` discriminators such as
  `transfer_terminal`, and the specific messages tests already rely on — remain
  asserted.

## Deploy

CI runs `pnpm typecheck` and `pnpm test` on every pull request and push to `main`, and deploys nothing (ADR 0022). Run them yourself before you open a pull request, plus `pnpm --filter @foxban/web test:e2e` for UI changes and `pnpm test:demo` for changes the demo could feel (ADR 0021). The normal build fails on any import of demo code (a Vite plugin) and when its output contains the demo's markers, and `build:demo` fails when the demo build lacks it (`apps/web/scripts/check-no-demo.mjs`), so `pnpm build`, `pnpm run deploy` and `pnpm run deploy:demo` all check it. Deploy an instance with `pnpm run deploy` (`scripts/deploy.mjs`) or the Deploy to Cloudflare button, and the demo with `DEMO_DOMAIN=… pnpm run deploy:demo` (`scripts/deploy-demo.mjs`).

`pnpm run deploy` reads the instance's values from `.env.deploy` or the environment (see `.env.deploy.example`). It ensures the D1 database and R2 bucket exist, applies D1 migrations (`wrangler d1 migrations apply DB --remote`) before deploying the Worker and assets, so a failed migration ships no code, then uploads secrets. `ADMIN_EMAILS=… node scripts/deploy.mjs --dry-run` prints the generated config and commands without touching Cloudflare. Before deploying over an instance with data, take a D1 export (`wrangler d1 export DB --remote --output <path>`) and keep it outside the repository.

## Playwright lanes

Three public browser commands, run from the repository root (no `affected` or
`last-failed` lanes: a hard-coded "affected" list and a focused-lane
`--last-failed` that is never the gate's state both mislead):

```bash
pnpm --filter @foxban/web run test:e2e        # authoritative full two-shard gate
pnpm --filter @foxban/web run test:e2e:smoke  # bounded representative selection, one stack
pnpm --filter @foxban/web run test:e2e:focus boards.spec.ts
```

`test:e2e:focus` is the generic focused entry point: it forwards every argument
to Playwright through `apps/web/e2e/run-focused.mjs`, so pass files and
`--grep` filters directly, with no extra `--` separator. Paths are resolved from
`apps/web`.

The demo build ([ADR 0021](decisions/0021-browser-only-demo.md)) has its own lane, with no
instance, database or GitHub stub behind it:

```bash
pnpm test:demo                                 # builds the demo, serves it, runs apps/web/e2e-demo/
```

`test:demo` runs `apps/web/playwright.demo.config.ts` (`DEMO_PORT`, default 4174)
over `apps/web/e2e-demo/`. It starts nothing but `vite preview`, so it takes no E2E lock.

The demo's copy of the board's mutation rules (`apps/web/src/demo/board-mutations.ts`) is held to the server's by one
table of accept/refuse cases, `packages/shared/test/mutation-parity.ts`, run by both `apps/api/test/mutation-parity.test.ts`
(the mutation pipeline) and `apps/web/test/mutation-parity.spec.ts` (the demo server). Both check each case's answer,
its refusal's wording when it names one, and the rows it names after an accepted change; the demo suite also fails
when a client message type has no case. Add a case when a rule is added. A case marked `knownMismatch` records a demo
answer known to be wrong: the demo suite asserts that answer until it is fixed. The demo's card history
(`apps/web/src/demo/card-history.ts`) is held to the server's the same way, by `packages/shared/test/history-parity.ts`
and its two runners, `history-parity.test.ts` and `history-parity.spec.ts`.

The table leaves out what the demo deliberately does not keep: the comment clock, the size and row bounds
(board descriptions, rows per table, comments per card), transfer locks, and the column-manager check (the demo's
visitor manages the board). It also leaves out an assignee's board membership, which the server checks outside the
mutation pipeline, so the API suite cannot run it.

Two diagnostics run directly with Node rather than as package scripts:

```bash
node apps/web/e2e/run-e2e.mjs --smoke   # full two-shard lifecycle, bounded selection
node apps/web/e2e/run-shards.mjs 1      # one standalone shard, ephemeral state (or 2)
```

Timed JSON output is a diagnostic env var on the focused wrapper rather than its
own lane. Create the output directory before invoking it:

```bash
mkdir -p apps/web/test-results
PLAYWRIGHT_JSON_REPORT=test-results/timed-report.json node apps/web/e2e/run-focused.mjs boards.spec.ts
```

The resulting `apps/web/test-results/timed-report.json` is git-ignored.

### Rerunning failures after the full gate

The full `test:e2e` lane is authoritative, and its `--last-failed` state is not
reusable: each shard runs in a coordinator-owned output directory that is
removed only after a successful full gate, while any `--last-failed` state under
`apps/web/test-results` belongs to the focused lane, not to the gate. Never
treat a focused `--last-failed` rerun as a rerun of the gate's failures.

**Preserve the failed run before rerunning anything.** A failed gate copies its
blobs, persistence and artifacts to `apps/web/test-results/failed-e2e-<runId>`
(`failed-standalone-<runId>` for standalone shards), which is _inside_ the
focused lane's default `outputDir` (`apps/web/test-results`). Playwright clears
that directory when a focused run starts, so the retained state is destroyed by
the very rerun you are about to do. Move it somewhere else first — the merged
HTML report in `apps/web/playwright-report/` survives, but the run state does
not:

```bash
mv apps/web/test-results/failed-e2e-<runId> <a directory outside apps/web/test-results>
```

Then take the exact file and full test title from the merged report and rerun
them explicitly:

```bash
pnpm --filter @foxban/web run test:e2e:focus card-details.spec.ts --grep 'exact full test title$'
```

An exact rerun is composite evidence, not a clean full run; a failed gate stays
failed until a full gate passes.

### The authoritative two-shard gate

`test:e2e` (`apps/web/e2e/run-e2e.mjs`) runs shard 1/2 and shard 2/2 concurrently, each in its own isolated stack, then merges their blob reports into `apps/web/playwright-report/`; it fails if either shard or the merge fails. `test:e2e:smoke` and `test:e2e:focus` run one stack through `apps/web/e2e/run-focused.mjs`. Run the browser lanes only through these commands: a raw `playwright test` against the browser config skips the lock and stack ownership below (the service-free logic config is the exception).

What matters when running or debugging locally:

- **One run at a time.** Every browser lane takes a lock directory, `foxban-e2e.lock` in the OS temp directory (`E2E_LOCK_DIR` overrides it). A lock left behind by a crashed run is never taken over automatically: check no run is still going, then remove it (`rm -rf <tmpdir>/foxban-e2e.lock`).
- **Fixed ports on 127.0.0.1**, checked free before anything starts: shard 1 uses API 8787, Vite 5173, GitHub stub 8788 and inspector 9233; shard 2 uses 8790, 5174, 8791 and 9234; the focused lanes use 8787, 5173 and 8788. Stop a local `wrangler dev` or Vite first.
- **Fresh state.** Each run migrates its own fresh Wrangler `--persist-to` directory and never reuses state; services are started directly (not through `pnpm … dev`) and polled until ready, never slept on.
- **Shared stack per shard.** Each shard runs two workers (`E2E_WORKERS` overrides; three flaked under load), so tests in a shard share one instance: find anything instance-wide, such as account invites, by its own id, never by count or position. There are no test retries and no inflated timeouts.
- **Failures keep their state** under `apps/web/test-results/failed-e2e-<runId>` (`failed-standalone-<runId>` for a standalone shard) until the next focused run clears `test-results`; see [Rerunning failures after the full gate](#rerunning-failures-after-the-full-gate). A successful run removes its state.
- **Teardown** kills each shard's whole process group, so no Vite or browser helper outlives the run. An interrupted standalone run exits 130 (SIGINT) or 143 (SIGTERM).

The documented `apps/api/scripts/mcp-client.mjs` helper is a local developer
client. Validate it against the owned local stack or development deployment
with credentials supplied only through environment variables. It deliberately
does not retry mutations or rotate operation keys.

## Cloudflare GraphQL analytics telemetry

For investigating Durable Object activity, quota usage, and reconnect cycles, query Cloudflare's GraphQL analytics API:

- **Periodic storage and message traffic**: Query `durableObjectsPeriodicGroups` with `sum.rowsRead`, `sum.rowsWritten`, and `sum.outboundWebsocketMsgCount`, filtered by `date` and `namespaceId`, grouped by object name (`dimensions.objectId` or `dimensions.objectName`) and hour (`dimensions.datetimeHour`).
- **Invocations and response statuses**: Query `durableObjectsInvocationsAdaptiveGroups` with `sum.requests` and `sum.errors`, grouped by object name, `dimensions.status`, `dimensions.type`, and `dimensions.datetimeHour`. Reconnect storms characteristically exhibit thousands of `responseStreamDisconnected` HTTP status invocations matched with hibernation invocations and high row reads.

Do not persist account IDs or raw object UUIDs in general documentation.
