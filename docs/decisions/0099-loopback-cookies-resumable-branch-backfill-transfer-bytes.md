# 0099 — Plain cookie names only on loopback; branch backfill resumes by name; a transfer is bounded by bytes

## Status
Accepted — 2026-11-30; amends 0091, 0097 and 0098.

## Context
The fourteenth audit found these problems.

- **Plain-http cookies.** 0098 gave the session and GitHub flow cookies `__Host-` names on https only, and picked plain names by protocol. A custom domain that still answers plain http therefore read a plain `session` cookie, which a sibling subdomain can plant with `Domain=<parent>`; same-origin writes pass the origin check, so a victim could work inside the attacker's account.
- **Branch backfill on the free plan.** The free plan allows 50 outside calls per invocation (and 1,000 to Cloudflare services). A branch costs one GitHub read, so a repo with about 45 key-named or routed branches hit the platform cap at the same point on every drain, counted an attempt each time and was dropped after 5. Using "create branch" on each card reaches that within weeks.
- **Connect without backfill.** Connecting a repo and queueing its backfill were two D1 calls; a failure between them left the repo connected and never queued.
- **Backfill read by a stale name.** The drain's token covered the whole installation, so a repo renamed away while a new repo took its old name had the new repo's PRs read and stored under its id.
- **Transfer size.** A transfer bounded the attachment count (0098) but not their bytes; 250 files of 50 MiB cannot be copied inside one request, and every retry copied everything again.
- **Smaller.**
  - An admin invite accepted by someone already a plain member answered "already a member" and left them a member, while the join page had promised admin.
  - A socket whose access read outlived a board delete was accepted on the empty board and never closed.
  - An image uploaded into a reply under a deleted (tombstoned) root closed the reply box and set the draft aside, though the server accepts that reply; a second reply editor showed during the upload.
  - Closing a card whose id holds `"` threw in the focus-restore selector.
  - `RATE_LIMIT_NAMESPACE_ID=0` passed the deploy check but was then treated as unset.

## Decision
- **Loopback cookies.** `hostCookie` uses plain names only when the request's hostname is `localhost`, `127.0.0.1` or `[::1]`. Every other host, http or https, uses the `__Host-` names with `Secure`; a browser never stores those over http, so a real host on plain http never authenticates.
- **Resumable branch backfill.** A drain counts its GitHub calls (token, list pages, branch reads) and pauses at 40 (`GITHUB_CALLS`) through the existing `DrainSpent` cursor. Branches are read in name order, and the cursor `branches:1:<name>` records the last one read, so the next drain resumes after it (a plain `branches:1` still means the branch phase from the start). Routed branches are no longer read first and the two caps of 100 branches per run are gone: every key-named or routed branch is read once across drains. The platform's "Too many subrequests" handling from 0091 stays as a backstop.
- **Connect and queue together.** `connectRepos(env, installationId, repos, queue)` writes the repos and the backfill queue rows in one D1 batch.
- **Repo-scoped backfill token.** Each claimed repo gets a token scoped to its id, so a stale name answers 404 and goes through the normal failure path instead of returning another repo's data.
- **Transfer bytes.** A transfer also refuses with 409, before staging and through the normal compensation, when its attachments sum to more than 1 GiB (`MAX_TRANSFER_ATTACHMENT_BYTES`).
- **Smaller.**
  - An admin invite accepted by a plain member answers 409 ("You are already a member of this workspace. Ask an admin to make you an admin."); a member or admin invite to someone who already has that role still answers `alreadyMember`.
  - `acceptSocket` re-checks `deleting` after its access read and answers 410.
  - The reply upload treats a tombstoned target as present; only a target missing from the list orphans the draft.
  - Focus-restore selectors escape card ids with `CSS.escape`.
  - The deploy script rejects a set `RATE_LIMIT_NAMESPACE_ID` below 1.
  - Lean: one `OPERATION_COLUMNS` list for both access-change reads, one board-client stage call, one focus-restore helper and one comment-generation helper in the web app, a redundant `instanceof` removed, and exports used only in their own file dropped.

## Consequences
- Running the API on a LAN address or a custom hostname over plain http no longer signs anyone in; use localhost or https.
- A repo with many branches takes several drains (about 39 branches each) to finish its backfill, instead of being dropped. A resumed branch phase lists all branch names again before reading on.
- A card whose attachments pass 1 GiB cannot be moved until some are deleted.
