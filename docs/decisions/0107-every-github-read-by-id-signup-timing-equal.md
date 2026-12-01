# 0107 — Every GitHub read resolves the repo by id; every no-invite signup costs the same

## Status
Accepted — 2026-12-01; amends 0041, 0085, 0106.

## Context
The twenty-second audit found these problems.

- **Two GitHub reads still used a name that may be stale.** 0106 moved backfill and write-back to a read by id. Two paths were missed:
  - Adopting an old per-board PR link (0041) and the manual link read the PR by the name stored in D1. After a rename where another repo took the old name, the read went to that repo. Adoption then dropped valid links for good on the 404 or base mismatch.
  - The branch webhook read the branch by the event's name. A late or redelivered event after such a rename read the other repo. A 404 removed the real branch from cards.
- **Signup timing still showed which admins have an account.** Without an invite, a listed admin address ran one D1 read before its 403. Any other address answered at once.
- **The admin Invites page listed dead invites.** An invite only works while its creator is still in `ADMIN_EMAILS` (0085). The page still showed the invites of a removed admin as active.
- **A transfer retry could loop.** A lock that could not be settled got a new expiry from the time its alarm pass started. A slow pass of up to 50 locks wrote expiries already in the past, so the alarm fired again at once.
- **An old transfer id got a retryable 500.** When its receipt was terminal and a newer transfer held the card, the source answered "lock mismatch" to the release. `run` read that as a failed release, which 0106 answers with a retryable 500.
- **The deploy script kept trailing comments.** `ADMIN_EMAILS=me@x.com # me` was stored as `me@x.com # me`. A quoted value followed by a comment swallowed the next lines. The deploy passed with no working admin.
- **Web: comment upload state and an unguarded page load.** One upload flag covered the new-comment box and comment edits. An image in an edit kept an accepted comment's text in the box, so Send posted it again. "Load older comments" wrote the board into the cache after the view was gone, even after a confirmed denial.

## Decision
- Legacy-link adoption, the manual link and the branch webhook first read the repo by id and use the name from that answer. A changed name is stored with `renameRepo`, as 0106 does. A manual link whose pasted URL names the repo by a name it no longer has answers `wrong_repository`: that name may now belong to another repo.
- Every signup runs the `taken`/`released` query. Only an admin address uses the result.
- `GET /invites` lists an unspent invite only while its creator is still an admin.
- A lock that stays unresolved expires `TRANSFER_RETRY_DELAY_MS` after the moment it is written.
- The source release answers `ok` when a different transfer holds the card's lock, as it does when there is no lock: this id's lock is already gone. The old id then gets its terminal answer. The release's other terminal answers keep the lock and are unchanged.
- `.env.deploy` values end at their closing quote (a `\"` does not close one). An unquoted value drops a ` # comment` that follows a space.
- The composer and comment edits each have their own upload flag. "Load older comments" writes nothing after its socket is torn down.

## Consequences
- The branch webhook, legacy adoption and the manual link each make one more GitHub call.
- Every signup without an invite costs one D1 read.
- An unquoted `.env.deploy` value can no longer hold ` #`.
