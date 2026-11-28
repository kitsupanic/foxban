# 0091 — Access changes are rate limited per actor; a board bounds its description bytes; card activity is paged

## Status
Accepted — 2026-11-28; amends 0064, 0073 and 0090.

## Context
The sixth audit found five limits that did not hold at the expected load.

- **Access changes.** Every real access change closes every socket on the board, or on every board of the workspace (4010). 0090 stopped the no-op version of the loop. A real change still had no limit: a guest could add and remove another guest over and over, and a member with a live invite could leave and rejoin. Either one kept a board, or a whole workspace, closed for everyone.
- **Board size.** Each description is capped at 100,000 bytes, but nothing capped the board. The snapshot sends every active card's description in one WebSocket message. Past the platform's message cap, every open failed. A failed fan-out send was swallowed and the socket stayed open, so that client silently missed frames and never resynced.
- **Card activity.** `GET /boards/:id/cards/:cardId/activity` returned every row. Rows are deleted only with their card, so a card an agent updates every minute grows by about 1,400 rows a day.
- **Backfill on the free plan.** 0064's drain assumed the Paid subrequest limit. On the free plan, `fetch` throws a plain "Too many subrequests" error once the cap is hit. The failure path took that error for the repo's own failure, so every repo left in the queue spent an attempt within the same drain.
- **Uploads.** An attachment upload was read in full and then copied into one buffer. A 50 MB file held more than 100 MB of a 128 MB isolate.

## Decision
- **Access-change limit.** Before a route starts a new access change it calls `underAccessChangeLimit(c)` (`apps/api/src/auth.ts`). That is the auth limiter under the key `access:<userId>`: 10 a minute per actor. Over the limit, the route answers `429 { error: "too many requests" }`. The check runs after the journal replay, the no-op answers (0090) and the route's refusals, so it never counts a replay, a no-op or a denial. It covers board member add and remove, and workspace member add, role change, remove (and leave) and invite accept. Board access-mode changes and board moves need manage rights, so they are not limited.
- **Board description bound.** `checkMutation` (`mutation-gate.ts`) refuses a `card.update` that grows a description, and a `card.restore`, when the active cards' description bytes together would pass `BOARD_DESCRIPTION_MAX_BYTES` (16 MiB). An edit that does not grow the card never runs the sum. The refusal is `forbidden` with a message, on the socket and through MCP alike. A transfer import is not checked.
- **Failed sends resync.** When a fan-out or broadcast send throws, the BoardDO closes that socket with `1011 "Resync"`. The client reconnects with backoff and gets a fresh snapshot. After 3 failed reconnects with no good snapshot, the client stops, so a board that can never be sent does not loop. A snapshot send that throws in `acceptSocket` closes the new socket with 1011 instead of throwing out of the upgrade.
- **Paged activity.** The route takes an optional `before` (a sequence) and answers the newest 100 rows older than it, in sequence order, with `nextBefore` (null on the last page). The first page also carries `creatorId` and `assigneeIds`, read over the card's whole history, so the modal's contributors do not depend on which pages are loaded. The web shows "Show older activity" at the older end of the list. Live `activity.recorded` frames still merge into the first page. The transfer bundle still carries the full history.
- **Backfill.** `afterFailure` treats a platform subrequest-cap error (an `Error` that is not a `GitHubApiError`, with "too many subrequests" in its message) like `BudgetSpent`. If earlier repos in this drain spent the calls, the repo is refunded and the drain stops. Otherwise it counts an attempt and is held. On the free plan the queue moves about a dozen small repos per minute. A repo that needs more calls than one invocation allows is dropped after 5 attempts, as before.
- **Streamed uploads.** An upload whose `Content-Length` is within the limit streams into R2 through `FixedLengthStream`. Any other upload uses the bounded reader as before.

## Consequences
- A person making more than 10 real membership changes a minute is told to slow down. Admin tooling that bulk-adds members goes through the workspace add route and meets the same limit.
- A board whose active descriptions reach 16 MiB refuses growing edits until someone shortens or archives tasks. Boards already over the bound still open while their snapshot fits the platform cap.
- A card with long history shows its newest 100 entries first. Loaded older pages are dropped when the cache refetches, for example on reconnect.
- An upload whose body is shorter or longer than its declared length fails the R2 put.

Rejected: a separate GitHub-call budget sized to the free plan (it would cap Paid instances needlessly, or need a new setting). Rejected: closing on a failed send with 4000 (it reconnects without counting a failure, so a board that can never be sent would loop forever).
