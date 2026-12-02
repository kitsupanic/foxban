# 0115 — Board grants record their granter; a save on a card that left the board is not reported saved

## Status
Accepted — 2026-12-02; amends 0066, 0093, 0098, 0099, 0113.

## Context
The thirtieth audit found these defects.

- **Mutual grants got around the no-self-add rule.** ADR 0093 refused self-adds so that a demoted or removed admin loses the Private boards they had added themselves to. But admin A could add B, and B could add A back. Neither is a self-add, and A kept every board after a demotion or removal through the row B granted.
- **A save on a card that left the board reported success.** A dialog kept open on a card that was moved to another board or purged (ADR 0113) still sent `card.update`. The server's `UPDATE … WHERE id = ?` matched no row and acked it. The client closed the dialog and the edits were lost. After a snapshot, the same kept-open dialog on an archived card replaced the description on screen with the snapshot's empty one (ADR 0089).
- **The webhook repair could be cut off.** Only `dispatch` was held open with `waitUntil`. `repairLater` ran after it, so it could be cancelled once GitHub hung up, even though ADR 0113 says it always runs.
- **A resumed backfill parsed two pages.** It re-reads the page before the resume page (the overlap), and the byte budget always passed on that first page. Two oversized pages could exceed the free plan's CPU limit on every run, until the repo was dropped.
- Smaller items:
  - The manual PR link looked a repo up by name before the picked id, so a stale row with the same name answered `wrong_repository`.
  - Unused signup invites were never deleted.
  - `column.delete` checked the transfer lock once per card, twice.
  - A transfer to a deleted column copied every attachment before it was refused.
  - A failed avatar batch that had in fact committed deleted the committed avatar.

## Decision
- `board_members.granted_by` (migration 0035) records who added each row with `board-member-add`. Creator and move seats, and rows from before this change, have NULL. When X is removed from a workspace or demoted, the same commit batch also deletes X's rows on that workspace's boards whose chain of granters leads back to X. It follows only the recorded `granted_by` rows, not other access a granter may also have. A row whose chain ends at NULL, or at someone other than X, stays (ADR 0066).
- The client's text save confirms that the card is still on the board, active or archived. A card that is gone gives "accepted-gone", so the draft is kept and the dialog says the save did not apply. Save, its keys and Retry are disabled while the dialog is kept open on a card that left the active list. In that state the draft does not follow the card.
- The webhook's repair runs inside the promise passed to `waitUntil`.
- A drain spent by the overlap page alone saves `open:<n>:overlap-read`. The next drain starts at the resume page without the overlap, so no drain parses two oversized pages.
- The manual link looks up the picked repo by id when one is given. The minute cron deletes unused signup invites 30 days after they expire. `column.delete` checks for a locked card with one JOIN and `LIMIT 1`. A transfer reads the destination's columns before it locks or copies anything. When the avatar batch throws, the route re-reads `avatar_version`: it keeps the new object if the batch committed, and answers 503 without a rollback if the re-read also fails.

## Consequences
- Rows granted before migration 0035 have no granter, so a loop built from them is not cut. It can be removed by hand.
- A loop is traced through rows that still exist. If B's row is removed after B added A back, A's row no longer leads to A and stays. A chain through someone who also has other access (an admin, the owner) is still cut, so it fails closed and the row is added back by hand.
- A page shift between the overlap re-read and the next drain is missed. A repo where every page is oversized takes about twice as many drains.
- A transfer costs one more subrequest.

Rejected: deleting all of a removed person's rows on the workspace's boards. That would undo ADR 0066's guest grants. Also rejected: documenting the mutual grant as an accepted limit.
