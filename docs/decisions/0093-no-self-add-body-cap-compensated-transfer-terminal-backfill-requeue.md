# 0093 — Nobody adds themselves to a board; request bodies are capped; a compensated transfer answers terminal; a repair asked for mid-run is kept

## Status
Accepted — 2026-11-29; amends 0048, 0064, 0066, 0071, 0087 and 0088.

## Context
The eighth audit found these problems.

- **Self-add.** `POST /boards/:id/members` let anyone who could open a board add themselves. A workspace removal takes only the rows on boards the person created (0087), and a demotion takes none. An admin who added themselves to every Private board kept all of them after being demoted or removed.
- **Unbounded bodies.** JSON routes, including the unauthenticated `/auth/login` and `/auth/signup`, read the whole body before any field length was checked. A 90 MB body could evict the isolate.
- **Compensated transfer.** A transfer that failed after prepare fenced the destination as aborted and released the source, then returned the original refusal uncoded. The client kept the transfer id (0048 rotates only on a terminal signal), and the retry met 410 "transfer operation was aborted".
- **Repair during a run.** `enqueueBackfill` did nothing for a repo already queued, and a finished run deleted the row. A webhook that failed while the run was past that pull request left the card stale for good.
- **Noise keys.** Key-shaped text (`UTF-8`, `SHA-256`, `node-20`) counted toward the backfill's 100-PR cap and toward the 20-key cap per text, so real keys were crowded out.
- **Late `installation` events.** Only `installation_repositories` checked that the installation could still reach the repos (0088). A late or redelivered `installation created` rewrote repos to a dead installation id.
- **Frozen-board reads.** While an access change holds a board, the BoardDO answers 503 with `Retry-After`. The card comment, activity and development reads and the upload staging turned that into a bare 500.
- **Admin signup.** A signup for a registered `ADMIN_EMAILS` address answered 409 while any other address without an invite answered 403, which confirmed the admin's address to a stranger.
- **Primary rate limit.** GitHub's hourly limit sends no `Retry-After`, so the backfill retried every minute until the reset.

## Decision
- **No self-add.** Adding yourself answers `403 cannot add self to board`. The route, the reservation, `evaluateCommit` and the commit assertion all refuse it, and the candidate list never offers the viewer. A person who wants an explicit row on a board is added by someone else.
- **Body cap.** Hono's `bodyLimit` refuses a body past 1 MiB with 413 on every route except the four that bound their own body: the attachment upload, the avatar upload, `POST /mcp` and the GitHub webhook. A new raw-body route must bound itself and join that list.
- **Terminal after compensation.** When the fence answered aborted and the source was released, the refusal keeps its status and text and carries `transfer_terminal`, so the client rotates the id at once. This replaces `access_change_pending` on a compensated import refusal. A prepare refusal, a finalize failure and a failed compensation stay uncoded: their id is still live.
- **Re-queue generation.** `github_backfill_queue.requested_at` (migration 0031) moves strictly forward on every enqueue. A claim returns it, and `finish` deletes the row only if it still matches. Otherwise the row becomes due again with fresh attempts, at the back of the queue. A row that only waits keeps its place and hold-off.
- **Real keys only.** `extractTaskKeys` takes the set of real board keys; only those are kept and counted toward the 20. The backfill reads the keyed boards once per repo run and counts a pull request toward the 100 only if it is routed or names a real board.
- **Reachability on every add path.** Every `installation` action that connects repos first mints a token scoped to them, with the same 404/422 fallback to a full refresh.
- **Over-long branch names.** `writeBranch` skips a name the board's schema would refuse (over 255 characters) instead of failing the repo's run.
- **503 passes through.** A BoardDO 503 on a read throws `BoardRetryError`; the app's `onError` answers 503 with `Retry-After: 2` and the board's body. The upload passes a 503 from staging through the same way.
- **One signup answer.** A taken admin address answers the same `403 INVITE_REQUIRED`. The invite path's 409 stays: it needs a valid invite.
- **Wait for the reset.** With no `Retry-After` and `x-ratelimit-remaining: 0`, the retry delay is the time until `x-ratelimit-reset`, capped at `MAX_RETRY_AFTER_MS`.

## Consequences
- An admin cannot put themselves on a Private board to be assignable there; another member adds them.
- A self-added row written before this change stays until someone removes it.
- Every `installation` event that connects repos costs one more GitHub call. An install listing more than 500 repos falls back to the full refresh.
- The webhook's board-key lookup is no longer capped before D1; GitHub's own text limits bound it.
- A request that arrives during a killed fifth backfill attempt is still lost: the claim of a killed run drops the row without knowing its generation.
- A late `suspend` delivered after an `unsuspend` for the same installation still disconnects it.
- The write-back routes may now send a `Retry-After` of up to an hour on a primary-limit refusal.

Rejected: a `granted_by` column and deleting self-granted rows on removal (a schema change and two more delete paths for what one refusal prevents). Rejected: per-route try/catch for the 503 (it would change each route's typed response and the `AppType` the `hc` client depends on).
