# 0097 — Relations and attachments are bounded; a password-less credential needs GitHub; backfill resumes on a stable list; a deliberate resync does not wait for the close

## Status
Accepted — 2026-11-30; amends 0027, 0082, 0090, 0095 and 0096.

## Context
The twelfth audit found these problems.

- **Unbounded rows.** 0095 bounds the rows the snapshot carries, but not `card_relations` or `attachments`. A member who adds about 200k relations pushes the snapshot past the 32 MiB frame cap, and from then on every connect fails. Unlinking needs the UI, and the UI needs the snapshot, so recovery took raw SQL.
- **Credentials from a stolen session.** 0090 asks for the current password before issuing an agent credential, but an account with no password (GitHub only) skipped the check. A stolen session cookie could mint a 90-day token for every board, and signing out does not revoke it.
- **Backfill skipped PRs.** Open PRs were listed newest-updated first and a paused run resumed at a page number. A PR updated between drains moved to page 1 and was never read. Comments and reviews send no `pull_request` event, so nothing repaired it.
- **Backfill cap before its repair targets.** Routed branches, the ones a lost `delete` left on a card, came after GitHub's alphabetical list, and the PR cap returned from the whole run before the closed list was read. Big repos never reached the items the repair exists for.
- **Deliberate resync waited for a dead socket.** The 4000 close of 0096 went to a socket that was usually already dead. The browser reports such a close as 1006, possibly seconds later. Until then the board looked connected but dropped every edit, and the 1006 was then charged to the failure budget.
- **Presence never resynced** after sleep or a network change, so the member rail and `workspace.invalidated` hints went stale.
- **Smaller.**
  - A deleted attachment stayed downloadable through the legacy `boardId/id` key fallback until the cleanup alarm removed the bytes.
  - `attachment.create` stored the type and size the client sent, not the ones the upload measured.
  - A branch whose URL passed 2,048 characters failed the whole repo's backfill on every retry.
  - A board's 403/404/409/410 on upload staging became 500, a deleted transfer destination became 503 "retry", and an old bare-id comment cursor became 500 instead of 0096's 400.
  - Transfer finalize queued R2 cleanup without setting the alarm first; the MCP receipt alarm was set after the commit.
  - The minute cron swept 5 users' expired sessions, up to 2,500 board calls in one invocation next to access-change recovery.
  - The GitHub App's webhook secret and private key could not be replaced.
  - Attachment downloads were cached for a year and survived sign-out.
  - Access changes wrote one D1 row per acknowledged board.

## Decision
- **Bounds.** `BOARD_ROW_LIMITS` adds 6,000 `card_relations` and 2,000 `attachments`. Measured rows are about 171 bytes per relation and 442 per attachment (200-character name), which keeps the 0095 budget under 32 MiB. `subtask.create` counts against both cards and relations. Transfer import counts the bundle's attachments.
- **Credential proof.** An account with no password must have a GitHub confirmation on its session (`github_reauth_until > now`, as for a first password) to issue a credential. Issuing spends it in the same batch, so one confirmation issues one credential. The refusal is `401 { code: "GITHUB_REAUTH_REQUIRED" }`. `POST /auth/github/reauth?returnTo=mcp-server` stores purpose `reauth-mcp-server` and returns to `/mcp-server?github=reauthed|reauth-error`. A confirmation is not tied to its purpose; both uses need the same proof.
- **Stable backfill.** The open list is `sort=created&direction=desc`, so a big repo reads its newest open PRs; the closed list keeps `updated desc` for its window. An update cannot reorder the open list: a new PR goes in front (the rest move later and a resumed run reads some again), a closed one shifts the rest up a place. A resumed list starts one page early (writes are idempotent), and the resume page skips the byte check so every drain moves on. A run still reads at most `MAX_KEYED` (100) PRs, so it fits the ops ceiling as before, but repair targets get their share: routed PRs and key-named PRs each get half of that cap across both lists. Routed branches are read first, under a cap of 100 of their own next to the 100 key-named ones. A full cap skips the rest instead of ending the run, so the closed list is still read.
- **Direct resync.** A deliberate resync detaches the socket's handlers, closes it with 4000 and runs the close path at once. Presence does the same on `online`, or on visible after more than 30 s hidden, with a fresh failure budget.
- **Smaller.**
  - The board answers 410 for an attachment with a cleanup row and no live lease, and the download answers 404 without the fallback.
  - Staging stores the measured type and size (board schema v32). `attachment.create` with different values is refused; a lease staged before v32 is accepted.
  - `writeBranch` skips a head whose URL fails `DevelopmentBranchSchema`.
  - Upload staging passes 403/404/409/410 through, transfer options answer 410 for a deleted destination, and the comment cursor must match `^\d{1,15}:.+$` (15 digits stay a safe integer, which the board requires).
  - Both finalize paths set the alarm before their transaction, and the MCP route schedules its receipt alarm before the command.
  - The cron sweeps one user per run.
  - `PATCH /github-app` (Admin) replaces the webhook secret (trimmed), the private key or both. A new key must pass `GET /app` first; nothing is saved otherwise.
  - Attachment downloads are `private, no-cache` with the object's `ETag`; a matching `If-None-Match` answers 304 without the bytes.
  - An upload to a board at its attachment bound is refused at staging (409, the row-bound message), before R2 receives the bytes. A transfer's stage is not; its import checks the bundle.
  - Access changes write each chunk's acknowledgements in one `json_each` update.
  - Lean: one-row last-position read on import, dead checks and exports gone, `accessPendingResponse(c)` used by every pending answer, one D1 read for a transfer destination.

## Consequences
- A board already past a new bound keeps working, but refuses new relations or attachments until some are removed.
- A GitHub-only user goes through GitHub once per token.
- A closed PR on a page the run has not read yet can still move to page 1 between drains. Fixing that means re-reading page 1 on every resume, which can stall a drain with budget for one page.
- A repo with more than 50 routed PRs or 100 routed branches reads only the first ones the routing table returns per run; the rest wait for their webhooks.
- A resumed open list does not see PRs opened since the pause; their own webhooks link them.
- Expired sessions are swept at one user a minute from the cron plus one per sign-in.
- An old client's bare comment cursor now gets the 400 that 0096 described.
