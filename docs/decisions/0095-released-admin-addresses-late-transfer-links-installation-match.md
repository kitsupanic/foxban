# 0095 — A released admin address stays closed; late links follow a transfer; repo events match their installation; batches, rows and comments are bounded

## Status
Accepted — 2026-11-29; amends 0071, 0078, 0088, 0091 and 0092.

## Context
The tenth audit found these problems.

- **Released admin address.** An Admin can only move from one listed address to another listed address. After the move, the old address is still in `ADMIN_EMAILS` but no account holds it, and a listed address signs up without an invite. A stranger could claim it and become an Admin.
- **Late transfer links.** GitHub webhook writes ignore the transfer lock. A push or a PR naming a card that was being transferred linked the source card. Finalize then deleted that card, so the link was lost, and later events kept routing to the old board.
- **Installation mismatch.** A repo event was accepted when its repo id was connected, whatever installation sent it. A stale row left behind by a repo transfer let an outside account's PR text reach private cards, and its branch events deleted branch links.
- **Late suspend.** `installation suspend` disconnected with no check, so a suspend that arrived after its unsuspend took a live installation down.
- **Unbounded work.** MCP ran every call of a JSON-RPC batch at once. Card comments were read in one unpaged response. A board's row count had no bound, so a runaway agent could push the snapshot past the 32 MiB frame cap. GitHub backfill had no CPU budget and shared its cron call with access-change recovery. A card with many links needed one D1 query per link to move.
- **Smaller.**
  - MCP receipts kept full task results for 30 days.
  - Common passwords passed the policy.
  - Pickers could not show that an address was claimed recently.
  - Expired sessions kept their sockets open.
  - Typing a due date sent one change per digit.
  - The Enter that confirms Japanese, Chinese or Korean input submitted fields.
  - A socket that died without a close event was never noticed.

## Decision
- **Released addresses.** A successful email change records the old address in `released_emails` (migration 0033), in the same batch as the update. A listed address found there does not sign up at all, not even with an invite, because admin access follows the address. It signs up again only once the deployer removes it from `ADMIN_EMAILS`.
- **Late links follow the transfer.** Before finalize, the saga reads the source card's development info. Every PR or branch the destination card lacks is written to the destination, under the destination task number. A failure keeps the lock and retries, the same as a failed finalize.
- **Installation match.** A repo event is dropped unless its `installation.id` equals the connected row's `installation_id`. A `suspend` first mints a token. If the mint works the event is stale and is ignored. A 403 or 404 disconnects. Any other error retries.
- **Bounds.**
  - MCP answers 400 to a JSON-RPC array.
  - Comments are paged like activity (0091), 100 per page with a `before` cursor. The settlement read rereads down to what the client has loaded (0078).
  - A board refuses creates past `BOARD_ROW_LIMITS` in `mutation-gate.ts`: 5,000 cards, 20,000 checklist items, 500 labels and 20,000 label joins. Transfer import checks the same limits. A retry of an existing id passes.
  - Backfill stops after about 1 MiB of parsed GitHub JSON per run, and resumes from a saved cursor (migration 0032). Every run reads at least one page.
  - Backfill runs on its own `*/2 * * * *` cron.
  - Routing pointers are written in one `DB.batch`.
- **Smaller.**
  - MCP receipts are kept 24 hours.
  - New passwords are checked against a bundled list of common roots, the whole password or a root plus up to six digits or symbols.
  - `users.email_changed_at` is shown as "email since" in pickers, next to the GitHub login.
  - Expired session rows are swept on sign-in and on the minute cron, and their sockets are revoked.
  - The due-date field sends only a year of at least 1000, or on blur or Enter.
  - Key handlers ignore key presses that belong to an IME composition (Japanese, Chinese or Korean input).
  - A second silent instant timeout in a row on an open socket closes it with 4000.

## Consequences
- An Admin who changes email must remove the old address from `ADMIN_EMAILS` before anyone can use it again, even with an invite.
- Some late links are still lost:
  - a link that lands between the carry read and finalize;
  - updates to links the destination already holds, until the next event;
  - links on a lock settled by the alarm.
  Each transfer now makes two more board calls.
- An MCP client that batches gets 400. The 2025-06-18 MCP revision has no batching.
- A replay more than 24 hours after the original call runs as a new call.
- One failed pointer statement fails the whole batch. It is logged, as before.
- Backfill runs every two minutes, not every minute.
- Relations, attachments and columns are not row-bounded yet.
