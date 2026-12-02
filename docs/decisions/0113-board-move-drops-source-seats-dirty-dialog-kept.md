# 0113 — A board move drops the source's manager seats; a dirty card dialog outlives its card; webhook work is held open

## Status
Accepted — 2026-12-02; amends 0064, 0094, 0109.

## Context
The twenty-eighth audit found these problems.

- **A board move kept other people's manager seats.** The move handled the owner's seat and the mover's, but left every other `role='manager'` row. A seat follows membership in the board's workspace (0094), and a removal or demotion there deletes seats only on that workspace's boards, so once the board had left nothing could take the seat back. A plain member of the destination who held such a seat managed the board there, granted by no admin of it; one outside the destination kept opening a Private board.
- **A manual link or unlink during an access change answered 502.** The board answers 503 with a retry; `changeCardLink` folded every 5xx into 502, unlike every other board call.
- **The avatar upload had no rate limit**, though each one is an R2 write and several D1 writes (0109 limited the attachment upload for this).
- **A card dialog with unsaved text vanished when the card left the active list.** Another member archiving it, deleting its column or transferring it unmounted the dialog in the same render, and the drafts went without the discard guard.
- **Branch events can pass GitHub's 10 seconds.** A keyed push, create or delete reads GitHub three times in a row (token, repo by id, branch), each with an 8 s timeout; the docs said two calls. When GitHub hangs up, the runtime may cancel the unfinished writes and the repair queueing.
- **MCP `move_task` to the column a card is already last in** wrote a new key, logged a reorder and announced a move, though the order did not change. `complete_subtask` already guarded this.
- **Image compression read and decoded any file in full** before the size check: a 100 MB panorama could take hundreds of MB of memory on a phone, only to be refused.
- **Activity, comment and development reads of a board being deleted answered 500**, since the board's 410 became a plain error.
- **A rename and a tick in one `checklist.update`** logged the completion under the old text.

## Decision
- The board-move commit deletes every manager row on the board except the mover's, before the optional grant. The mover's own seat keeps 0094's rules.
- `changeCardLink` passes a 503 through; the routes answer it with `Retry-After: 2`.
- `POST /me/avatar` takes from the per-user `upload:` budget shared with attachments.
- While the open card's dialog holds unsaved edits, it stays open on the card as last seen (its archived copy when the board has one) with a notice that changes will not save; closing or discarding returns the old behaviour. The archived copy alone is not enough: a `card.delete` leaves the active list a frame before `cards.archived` arrives.
- The webhook holds its dispatch open with `ctx.waitUntil`, still awaiting it for the answer, so the writes and the repair run after GitHub hangs up.
- `move_task` without a placement returns the current task, sending nothing, when the card is already last in the target column.
- Compression skips the animation scan for JPEG, scans only the first 64 KiB of PNG and WebP, and returns a file over four times the image cap undecoded, for the caller's size check to refuse.
- `readFailure` answers a board's 410 as a 404.
- The completion entry names the item by the text the same message leaves it with.

## Consequences
- After a move, only the mover and destination roles manage the board; others who managed it in the source must be given a seat again there.
- A dialog over a card that is gone keeps its text until closed; saving from it is refused and the recovery notice keeps the text.
- A PNG with more than 64 KiB of chunks before `acTL` reads as still and is re-encoded to its first frame (a `shortcut:`).
- An avatar file over 40 MiB is uploaded unshrunk and refused by the server.
