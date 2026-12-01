# 0102 — Connected repos are for workspace members; a renamed branch is gone; retry answers pass through

## Status
Accepted — 2026-12-01; amends 0064 and 0066.

## Context
The seventeenth audit found these problems.

- **Guests reached every connected repo.** ADR 0064 made connected repos instance-wide for "any board member", before ADR 0066 added Guests, who are promised one board only. `GET /boards/:id/connected-repos`, the manual pull-request link, create-branch and create-pull-request checked only `requireMember`. A Guest could list every private repo name, read any pull request's title and state by number, and create branches as `foxban[bot]`.
- **A renamed branch stayed on its card.** GitHub redirects a renamed branch's old name to the new branch, and `fetch` follows it. `getBranchHead` treated only a 404 as gone, so the old name read as alive with the new tip, and repair never removed it.
- **The webhook's branch read was not scoped.** Backfill mints a token for one repo id so a stale name answers 404; the webhook minted one for the whole installation.
- **Wrong answers for "retry" and "gone".**
  - `writeBackCard` turned the board's 503 (access changing) and 410 (deleted) into a 500.
  - A transfer's late-link step read the destination even when the source had nothing to carry, so a destination deleted after the import made every retry answer "needs retry".
  - A token mint refused with 404 or 422 (repo or installation gone) was reported as a retryable 502 or a missing pull request.
- **The card link opened on a stale board.** The deep-link guard checked `?card=` against the board's cached copy from an earlier visit, before this visit's snapshot, and removed a link to a card that had just been transferred in.
- **Smaller.**
  - The GitHub link callback answered a JSON 401 page when the session ended during the round trip.
  - The attachment download guessed `boardId/id` when the board had no record of the id.
  - MCP `list_boards` built capabilities from rows without role columns.
  - The comments query outlived its reconciler, so a revisited card briefly showed "No comments yet".
  - Dead or duplicate code: a staged-lease check in the cleanup drain that could never pass, three `task_number IS NOT NULL` guards, the test-only `loadFamily`, `createBranchRef`'s unread `sha`, the editor's copy of the upload checks, and `@dnd-kit/utilities` for one call.

## Decision
- Connected repos are for an Operator or a member of the board's workspace. `BoardCapabilities` gains `canUseRepositories`. `requireRepositoryAccess` refuses everyone else with `403 guests cannot use connected repositories` on the four routes, and the write recheck refuses someone who became a Guest during the GitHub reads. Reading development info and removing a link stay open to anyone who can open the board. The card panel hides the repo controls when the repo list is refused.
- `getBranchHead` treats an answer for a different name as gone. The webhook's branch read mints a token scoped to the one repo.
- `writeBackCard` passes a 503 through as a retry and treats 410 like 404. A late-link read starts with the source and stops when it holds nothing; a retry answer there is `ACCESS_CHANGING`. A refused token mint (`InstallationTokenError`, 404 or 422) is `409` "no longer has access".
- The deep-link guard waits for this mount's first snapshot (`synced` from `useBoardSocket`).
- The GitHub callback resolves the session itself (`readSessionUser`, shared with `requireAuth`) and redirects with `?github=error` when there is none.
- The attachment download answers 404 when the board has no record; it no longer guesses a key.
- The comments query has `gcTime: 0`. The dead and duplicate code above is removed.

## Consequences
- A Guest can no longer create branches or link pull requests from a card. A workspace member or an Operator does it for them.
- Every board answer carries `capabilities.canUseRepositories`.
- Reopening a card reads its comments again.
- A leftover R2 object the board has no record of is no longer served. Reconcile still deletes it.
