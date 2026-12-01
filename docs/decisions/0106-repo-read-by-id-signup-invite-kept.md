# 0106 — A repo is read by id before its name is used; a failed GitHub sign-up keeps its invite

## Status
Accepted — 2026-12-01; amends 0064, 0065, 0071, 0099.

## Context
The twenty-first audit found these problems.

- **A stale repo name could read another repo.** Backfill and the write-back routes call GitHub by the `full_name` stored in D1. The code assumed a token scoped to one repo (`repository_ids`) makes a stale name answer 404. It does not for public repos: any installation token reads them. So if a connected repo was renamed and a public repo took its old name, a backfill read that repo's PRs and branches and wrote them to cards as the connected repo's. It also removed the connected repo's real branches from cards. The write-back routes could find another repo's PR as the "existing" one.
- **Signup timing showed which admins have an account.** A signup with an invite for a taken or released admin address answered 403 after one D1 read. For any other address, the same 403 came after a PBKDF2 hash.
- **A failed "Sign up with GitHub" lost the invite.** The callback spends the invite cookie first. After a cancel or an error it sent the person to `/login`, whose retry starts with no invite and ends in `?github=unlinked`.
- **A transfer whose destination had already aborted kept the source lock.** If a compensation's release failed, the retry saw the 410 (or 409) receipt and answered terminal without releasing. The next id was refused for the lock's 5-minute TTL.
- **The delete prompt said subtasks are archived too.** Archive is per card (0057).
- Smaller items: `placements()` had a scope nobody passed, `add_comment` copied `COMMENT_COLUMNS` by hand, and `access-changes.ts` exported four types nobody imports, plus an alias.

## Decision
- Backfill and both write-back routes first read the repo by id (`GET /repositories/{id}`) with the scoped token. Every later call uses the name (and default branch) from that answer. A changed name is stored with `renameRepo`, ordered by `updated_at` (0104). Backfill counts the read in its 40-call cap. create-pull-request reuses it for the default branch, so its call count is unchanged.
- The admin-taken refusal hashes the password when an invite was given, like every other invite refusal.
- A GitHub login callback that fails while it carried a signup invite redirects to `/signup?invite=<token>&github=<reason>`. The exception is `exists`, which still goes to `/login`. The signup page shows the reason.
- `run` releases the source lock before it answers a terminal 409 or 410 receipt. A failed release answers the retryable 500, as compensation does.
- The prompt says that subtasks stay on the board. The smaller items are deleted or reuse the existing helper.

## Consequences
- Each backfill run makes one more GitHub call per repo, and a drain claims one repo fewer when it is near the cap.
- A rename heals at the next backfill or write-back, not only at the next webhook or Admin page visit.
- The signup URL carries the invite token again after a failure, as it did when the person first opened it.
