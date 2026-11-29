# 0092 — A transfer import meets the board description bound; routing pointers settle after the write; unconfirmed access transitions count toward the reconnect budget

## Status
Accepted — 2026-11-29; amends 0041, 0088 and 0091.

## Context
The seventh audit found these problems.

- **Create pull request.** The route looked for an existing PR on the card's branch with `state=all`. After a branch's PR was merged and the branch got more commits, the button answered with the merged PR and never opened a new one.
- **Import past the bound.** 0091 bounds a board's active description bytes at 16 MiB but said "a transfer import is not checked". A full board still grew through transfers until its snapshot passed the platform's WebSocket message cap, and then nobody could open the board.
- **Routing pointers.** A manual PR link committed in the BoardDO, then wrote its D1 routing pointer. A failed D1 write answered 500 for a link that was saved. Two members linking and unlinking the same PR could land their D1 writes out of order and delete a pointer still needed. A manual link (a fork PR, 0088) has no other route, so its card froze. The webhook writes had the same post-commit pattern.
- **Repo refresh.** Opening the Admin GitHub page deleted every connected repo GitHub did not list. A repo connected by an `installation_repositories` webhook during that read was deleted with its queued backfill.
- **Reconnect while offline.** During an access transition, every close was free and retried every 2 s. Offline, the metadata read never confirmed the transition, so the board opened a socket and two REST reads every 2 s forever.
- **Save verification.** After a reconnect, a `card.update` was checked by comparing the card's text. If a peer saved after the lost echo, the save was reported unverified and Retry overwrote the peer's text. A `card.finish` was checked by exact position, which a rebalance changes.

## Decision
- **Open PRs only.** `getPullRequestForBranch` asks for `state=open`. A merged or closed PR on the branch no longer counts as the branch's PR, in the create route or its 422 fallback.
- **Import bound.** `importTransfer` refuses a card whose description would push the active descriptions past `BOARD_DESCRIPTION_MAX_BYTES` (`exceedsBoardDescriptionBound`, `mutation-gate.ts`). The refusal is a non-terminal 409, so the saga compensates and the card stays on its source board.
- **Pointer settle.** A manual PR link writes its D1 pointer before the transaction, then admits the actor again before it writes. Every post-commit pointer sync (manual link and unlink, branch unlink, webhook PR and branch writes, import, purge) goes through `settleDevelopmentRoutes`. It syncs, re-reads whether the board still holds the ref once the write lands, and syncs again if that changed. A failed pointer write is logged and not returned. A stale pointer is harmless; the next event drops it.
- **Refresh keeps new repos.** The refresh notes the time before its GitHub reads and deletes only repos connected before it (`connected_at < startedAt`). Each upsert refreshes `connected_at`. The backfill queue is then trimmed to the repos that remain.
- **Reconnect budget.** A transition close with probe `unknown` still polls every 2 s but counts one failure, so the loop stops after three. A 4010 close or a `pending` probe stays free and resets the count. The `online` and `visibilitychange` hooks restart a stopped loop.
- **Save verification.** A `card.update` whose card the snapshot shows written since the send (its `updatedAt` differs from the one recorded at send). That stamp is recorded only while the base card still holds the last snapshot's server stamp: echoes are applied with the client's clock, so a card a frame touched since records none and keeps the plain `verified-retry` verdict settles `rejected`, with a message that a retry replaces the card's current text. A retried description runs through `descriptionFor` again. A `card.finish` is checked by column only.
- **PresenceDO restart.** On start, rows with `last_seen_at` NULL whose user has no socket at all in the object (open or closing) are stamped with the current time. A closing socket is left to its own handler, which stamps and broadcasts the transition.

## Consequences
- A full destination board refuses incoming transfers with a message until someone shortens or archives tasks there.
- Every manual PR link makes one extra idempotent D1 insert and one extra admission read.
- The single re-check covers one interleaving. Two more writes landing out of order back to back could still leave a pointer stale until the next event.
- A save on a card that a peer only moved or re-prioritised after the send is reported as "changed" rather than unverified. Retry is still offered.
- After three unconfirmed transition closes, the board shows "Updating access…" with Retry until the network or the tab comes back.

Rejected: comparing the client's send time to the server's `updatedAt` (the clocks can differ). Rejected: a new "uncertain" outcome from a snapshot (it would lock the save lane for good).
