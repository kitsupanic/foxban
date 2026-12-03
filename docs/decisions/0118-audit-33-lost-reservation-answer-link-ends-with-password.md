# 0118 — A lost reservation answer is looked up, not called a conflict; a GitHub link in progress ends with the password; links to archived cards do not block a transfer

## Status
Accepted — 2026-12-03; amends 0038, 0062, 0090, 0104, 0105, 0115, 0117.

## Context
The thirty-third audit found these defects.

- **An access change could run after the user was told it did not.** Every failure of the reservation batch answered 409, which the client treats as refused. A batch that committed with its response lost, or a second request with the same operation id, left a reserved change that recovery then carried out.
- **A GitHub link outlived a password change.** The change clears the linked account, but a link flow begun on the kept session stayed valid for 10 minutes. Whoever held that session and the old password could link their own GitHub afterwards.
- **A presence connect read a workspace's members once per board.** About 2,500 D1 rows for 30 people and 20 boards, on every return to the tab.
- **A link to an archived card blocked a transfer.** The card does not show such a link, so nobody could remove it.
- **A card moved away and back could lose its images.** `card.imported` did not clear the client's record that the attachments were deleted, so the next save stripped their embeds.
- **The stale check on workflow roles never fired.** The client sent the live roles at save as the ones the choice was made against.
- **A refused save put the old text back in the editor.** The draft matched its own optimistic write, counted as clean, and followed the rollback.
- Smaller items:
  - The search box showed the URL's text, which lags a keystroke: typing mid-string and IME composition broke.
  - Enter in the assignee, timezone and token board searches submitted the form around them.
  - The update prompt focused Refresh, so a Space typed as it opened reloaded the page.
  - Leaving an untouched column title or checklist edit undid a peer's rename.
  - A live activity frame marked a history fresh that a reconnect had marked stale.
  - Each MCP write had its own cleanup alarm, and each alarm read every archived card.
  - Member changes wrote D1 once per four boards, against the free plan's 50 queries per invocation.
  - An email change answered 403 for a taken admin address and 409 for any other taken one.
  - The members and settings guards trusted a cached role.
  - Toolbar edits landed early in text with CRLF line endings.

## Decision
- After a reservation batch, failed or not, the operation row decides. A row with the same actor, kind and payload is driven on; none, or another, answers 409; a failed read answers 500, which the client keeps as unknown.
- A password change clears the kept session's GitHub flow. Starting a flow, writing the link and issuing an agent credential each require the password hash that was checked to be the stored one. A GitHub disconnect clears the flow too.
- The presence snapshot reads each workspace's members once per viewer.
- A transfer is refused only for a link to an active card. Other links go when the source card is finalized. A retry under the transfer's own lock does not ask again.
- The workflow dialog is an authored operation. It sends the roles shown at the user's first change, stays open until accepted, and shows a refusal.
- While a save is unsettled, a draft that matches the card still counts as edited.
- The alarm prunes MCP receipts up to an hour after their day. Access acknowledgements are written once, after the last board answered.
- An email change to a taken address, or a listed one an Admin moved off, answers 409 before the admin check.

## Consequences
- An MCP receipt is kept for up to 25 hours.
- A crash while boards are being asked repeats those calls; prepare and release are idempotent.
- The members and settings pages read the workspace once more on entry.
- A GitHub callback already waiting on GitHub when the account is disconnected can still link: that link was proved with the current password.

Rejected: rewriting the presence broadcast query too (fewer rows with many workspaces, slightly more with one); listing links to archived cards so they can be removed by hand.
