# 0105 — A GitHub link needs a live session; a transfer imports only its own staged key

## Status
Accepted — 2026-12-01; amends 0081, 0104.

## Context
The twentieth audit found these problems.

- **A GitHub link could land after a password change.** The link callback reads the session, spends its state and asks GitHub for the account. Only then does it write `github_user_id`. A password change in that window deletes the session and clears the link (0104), but the late write still linked the account, so whoever started the link could still sign in with GitHub.
- **Transfer import accepted a lease under the plain upload key.** The coordinator always stages attachments under the transfer key. The fallback to `board/<id>` ran only in tests, and it could adopt a lease that no transfer staged.
- **Column changes redrew every card.** While roles are automatic, every column create, move or delete gave each card a new object, even when nothing on the card changed.
- **Backfill read D1 twice per pull request** for board keys and routes that the run had already loaded.
- Smaller items: login built the session user by hand, `read_task` had three copies of its byte-capped paging loop, the manifest callback rewrote `takeFlowCookie`, board routes retyped the operation-id rule, and MCP task commands read the whole task just to check that it exists.

## Decision
- The link write runs only while the calling session row still exists: `AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND user_id = users.id)`. This is the guard that agent credentials already use (0090). A link whose session is gone fails with `?github=error`.
- `importTransfer` accepts only a lease under the transfer key. Without one, it answers the existing 409.
- The reducer keeps a card or column object when its role fields are unchanged.
- `handlePullRequestEvent` takes the boards and routes that the backfill already loaded. The webhook path reads them as before. `MAX_PR_COST` drops the two reads it reserved.
- The smaller items reuse the existing helpers: `SESSION_USER_COLS`/`toSessionUser`, `takeFlowCookie` and `OperationIdSchema`. `read_task` uses one paging helper, and the existence check uses `readTaskRow` without the description.

## Consequences
- A link started from a session that a password change ended must be started again.
- A transfer staged by code older than the transfer key cannot import. No such code has been deployed, and leases are short-lived.
- Backfill handles about three times as many pull requests per run.
