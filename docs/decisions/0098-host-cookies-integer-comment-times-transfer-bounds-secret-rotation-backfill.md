# 0098 — Cookies are host-only; comment times are whole numbers; a transfer is bounded; a new webhook secret re-reads every repo

## Status
Accepted — 2026-11-30; amends 0008, 0064, 0065, 0078, 0088, 0090, 0096 and 0097.

## Context
The thirteenth audit found these problems.

- **Planted cookies.** The session cookie and the GitHub flow cookies had plain names. A sibling subdomain (`evil.example.com` next to `kanban.example.com`) can set a `Domain=example.com` cookie. The GitHub login callback's only proof is the state cookie, so an attacker could plant their own state and code and sign a victim into the attacker's account; the App manifest callback had the same gap.
- **Fractional comment time.** `comment.create.createdAt` accepted any number within ±10 minutes. A fraction is stored, and the comment cursor `<createdAt>:<id>` then fails the Worker's `^\d{1,15}:` rule, so "show older" answered 400 on that card for everyone. An id containing a newline failed the same rule.
- **Untransferable cards.** A transfer copies each attachment in one Worker invocation (about 3 subrequests each). Past about 330 attachments the copy and then its compensation hit the subrequest cap, the client retried forever, and each retry copied everything again. A card with thousands of comments sent a bundle near the isolate's memory limit the same way.
- **Stage refusals.** A 503 `access_change_pending` or a 403 at the stage step became a terminal 500, while the same answer at import asked for a retry.
- **Webhook secret rotation.** Deliveries between changing the secret on GitHub and in foxban fail the signature check and are not redelivered, so a PR merged in that window stayed open on its card.
- **Smaller.**
  - Avatars were `Cache-Control: public` behind a session check.
  - Agent credential rows had no per-user cap and were never deleted.
  - Presence filtered each socket's view only at connect, so an invite or removal was not seen until reload.
  - A backfill checked its time budget only between repos; one slow repo ran past the `waitUntil` limit with no saved cursor.
  - A rate limit held only the refused repo; the next drain claimed another and was refused again.
  - A legacy (0041) PR link that could not be adopted (404, 422, other base) read GitHub on every card open.
  - MCP `get_task` and `complete_subtask` loaded the whole board's family to find one card's parent and children.
  - Comments per card had no bound.

## Decision
- **Host cookies.** On https the cookies are `__Host-session`, `__Host-github_oauth_state`, `__Host-github_login_state`, `__Host-github_login_invite`, `__Host-github_login_workspace_invite` and `__Host-github_app_manifest_state` (Secure, `Path=/`, no Domain), so no other host can set them. On http (local dev, tests) they keep their plain names. An https request never reads a plain name. `hostCookie(c, name)` in `auth.ts` gives the name and attributes; deletes carry `Secure`.
- **Whole-number comment times.** `comment.create.createdAt` and `comment.update.updatedAt` are `z.number().int()`. The cursor rule is `/^\d{1,15}:.+$/s`. Board schema v33 floors any fractional `created_at` and `updated_at` already stored, so old rows stop breaking the cursor.
- **Comment bound.** A card holds at most 1,000 comment rows (deleted roots kept for replies count). `comment.create` past it is refused like the row bounds ("This task holds the most comments it can (1,000). Delete some first."); a retry of a stored id passes. MCP `add_comment` goes through the same gate.
- **Transfer bounds.** After prepare and before anything is staged, a transfer refuses with 409 a card with more than 250 attachments (`MAX_TRANSFER_ATTACHMENTS`) or a bundle whose JSON passes 16 MiB characters (`MAX_TRANSFER_BUNDLE_CHARS`), through the normal compensation, so the source lock is released. A failed stage maps through `importRefusal` like import does.
- **Secret rotation.** `PATCH /github-app` with a new `webhookSecret` queues every connected repo for backfill.
- **Smaller.**
  - Avatars are `private, max-age=31536000, immutable`.
  - A user holds at most 50 live agent credentials (`LIVE_CREDENTIAL_CAP`; 409 `AGENT_CREDENTIAL_LIMIT`), checked in the insert. A refused issue does not spend a GitHub confirmation. The minute cron deletes credentials revoked or expired more than 30 days ago.
  - The GitHub-confirmation check for a first password and for a password-less credential is one helper, `refuseWithoutGitHubReauth`.
  - A presence invalidation also sends each matched socket a fresh snapshot and re-broadcasts each online target user. The invalidate answers first and the resync runs in `waitUntil`, with one D1 read for every viewer's visibility and one for every target's viewers; a failed read sends no snapshot, and each user's snapshot goes to all of that user's sockets at once.
  - The backfill's time budget is also checked where a cursor can be saved (before each PR list page and at the branch phase), and pauses with that cursor. A resumed page or branch phase always runs, so every drain moves on.
  - A rate limit holds every queued repo of the same installation until the same time; other installations keep running, and attempts are untouched.
  - A legacy PR link whose read answers 404 or 422, or whose PR has another base repo, is deleted from the board (`DELETE …/development/legacy-pull-request`). Token, 5xx and rate-limit failures keep it.
  - `get_task` and `complete_subtask` read only the card's own subtask relations (`cardFamily`), with the same parent, cycle and scope rules as `loadFamily`.
  - Lean: one `withSubtaskDone`, one `sendToAll`, one card-id loop in `board-api.ts`, one `isBareYouTubeLink`, the previewable-image list used directly, two exports dropped. The YouTube check cache is bounded by 16 MiB of key characters (one board's description budget) instead of 5,000 entries.

## Consequences
- Every https session is signed out once on deploy. A scripted session cookie (`docs/mcp.md`) is now `__Host-session=…`.
- A card past 1,000 comments, 250 attachments or 16 MiB of history cannot be moved or commented on until some are deleted.
- A rate limit on one repo delays the other repos of its installation.
- The time check sits only at page and phase boundaries. A branch phase that alone takes more than about 30 s still redoes that phase on every drain; a cursor inside the branch list would lift this.
- Presence removal reaches only the co-members the access change lists as targets; anyone else keeps a stale entry until reload.
