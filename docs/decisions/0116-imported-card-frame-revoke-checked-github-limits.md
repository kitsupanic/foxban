# 0116 — An imported card gets its own frame; an invite revoke checks the row; GitHub and transfer routes are rate limited

## Status
Accepted — 2026-12-03; amends 0038, 0064, 0097, 0113, 0115.

## Context
The thirty-first audit found these defects.

- **An invite revoke could report success while the link still worked.** When the guarded `UPDATE` changed no row because an access change held the workspace, the route re-checked admin and the scope, then answered `{ok:true}` if the invite row existed. It never looked at `revoked_at`. If the access change ended between the `UPDATE` and the scope check, the admin was told the link was revoked, and it kept working for up to 7 days.
- **A pasted image could drop out of a draft.** The editor inserts the image markup itself once the upload resolves, and it returned early if it had unmounted. Switching to full screen, Preview or the History tab during an upload unmounted it: the attachment was created, but the description or comment had no embed and no error showed.
- **An import sent the whole board.** A committed transfer import broadcast a `snapshot` to every destination socket. On a live socket a snapshot replaces the base and reloads every open card's queries, and a big board's snapshot is tens of MB per socket per import.
- **Per-member GitHub and transfer routes had no rate limit.** The manual PR link, create-branch and create-pull-request each mint a token and call GitHub; a transfer can copy 1 GiB of R2. One member looping them could spend the instance's GitHub quota for every board.
- **A resumed backfill read its resume page unchecked in any position.** ADR 0115's unchecked resume page was meant for a repo claimed first in a drain. A repo claimed after others parsed it on top of their pages, past the per-drain byte budget, or past the 30 s `waitUntil` limit.
- Smaller items:
  - The upload route's specific refusals (board full, too many requests, busy) all showed as "Could not upload the attachment."
  - The stage check for a full board counted committed attachments only, so ten uploads dropped onto a board one short of 2,000 all went to R2 and nine were refused afterwards.
  - An MCP `move_task` with a placement naming the card's current neighbour rewrote its key, logged it and broadcast it (ADR 0113 covered only the tail move).

## Decision
- The revoke's last check reads `revoked_at`: a revoked row answers 200, a live one 409 `ACCESS_CONFLICT` (retry), a missing one 404.
- `MarkdownEditor` takes `onUploadedAfterUnmount`. An upload that finishes after the editor unmounted hands its embed to the owning draft (card description, comment composer, reply and edit lanes), which appends it.
- A first import broadcasts `card.imported` with the card, its checklist items, attachments, comment count, the labels its joins name and those joins. Clients replace that card's rows and add missing labels. It settles no mutation. The realtime protocol version is 15.
- The three GitHub routes spend `github:<userId>` and the transfer route `transfer:<userId>` on `AUTH_RATE_LIMITER` before any GitHub or board work.
- A resumed PR list whose resume page would be read unchecked throws `BudgetSpent` unless the repo was claimed first in its drain (`opsAtClaim === 0`), matching the branch phase. The attempt is refunded and the repo keeps its cursor and its place.
- The upload client shows the server's reason for 409 and 413, and short copy for 429 and 503. The stage check counts the board's live non-transfer upload leases with its attachments. `move_task` with a placement returns the task unchanged when its neighbour on that side already is the anchor.

## Consequences
- Clients older than version 15 are refused at connect and reload.
- A resumed repo behind another waits one drain more.
- A member gets 429 sooner when working fast with several GitHub actions, since the three routes share one budget.
- An image that finishes after its draft was discarded is not resurrected: the attachment stays in the card's list.
- An upload whose R2 write fails keeps its lease, so it holds an attachment slot until the lease expires (1 hour). This matters only on a board within a few attachments of 2,000.

Rejected: disabling full screen and the History tab during an upload (it blocks the user instead of keeping their image); one snapshot per import batch (still a whole board, still settles nothing better).
