# 0104 — A password change unlinks GitHub; the client secret can be rotated; archives wait for their deadline

## Status
Accepted — 2026-12-01; amends 0072, 0081, 0090, 0091, 0097.

## Context
The nineteenth audit found these problems.

- **A password change left a GitHub link in place.** `POST /auth/github/link` needs only the current password (0081). Someone who knew it could link their own GitHub account, and after the owner changed the password, they could still sign in with "Log in with GitHub". 0081's list of what a password change leaves in place did not include this.
- **The GitHub App's client secret could not be replaced.** `PATCH /github-app` took only the webhook secret and the private key (0097). If the client secret leaked or GitHub revoked it, every GitHub sign-in failed and nothing was logged. The only way out was deleting the App, which drops every connected repo.
- **One office shared ten sign-ins a minute.** `AUTH_RATE_LIMITER` counted every sign-in route per IP at 10 a minute. A team behind one address locked itself out, and the GitHub callback showed this as a generic error.
- **A late webhook could put a renamed repo's old name back.** `renameRepo` wrote whatever name the payload carried, so a redelivered older event undid a rename.
- **Archiving ran a full cleanup pass right away.** `card.delete` and `column.delete` queue no R2 key; they only set a deadline 90 days out. They still set the alarm for now and started a drain. The deadline query `MIN(archived_at + ?)` could not use its index.
- **Board-wide bounds were checked twice per socket mutation**, once in the early gate and again in the transaction.
- **A failed avatar delete stopped the nightly reconcile** before that page's boards, the resume key and the lease sweep.
- Smaller items: a transfer with a long card id answered 500; a retry with nothing left to send kept "Unsaved title"; a YouTube link with a non-ASCII query showed a badge but no embed; plus duplicate helpers and dead checks.

## Decision
- A password **change** clears `github_user_id` and `github_login` in the same batch that deletes other sessions and revokes agent credentials. A **first** password, which is proven through GitHub, keeps the link. The profile page shows that GitHub was disconnected.
- `PATCH /github-app` also takes `clientSecret`. It is sealed like the others and cannot be checked up front, because GitHub offers no such check. A token answer that carries an `error` field is logged with GitHub's error code, never with the secret or the code.
- `AUTH_RATE_LIMITER` is 30 a minute. The same binding keys the per-user lookup limit (0072) and the access-change limit (0091), so those are 30 a minute too. The per-account limit (50) still caps guessing on one account. A 429 on the GitHub login callback redirects to `/login?github=rate-limited`.
- `github_repos.name_at` (migration 0034) holds GitHub's `repository.updated_at` from when the name was read. A repository event renames only when its `updated_at` is not older. The Admin re-read sets it. An installation event, which has no `updated_at`, leaves it NULL, so the next event wins.
- `card.delete` and `column.delete` schedule the alarm at their deadline (an earlier alarm stays) and run no drain. `attachment.delete` and `card.purge` keep "now plus drain". The query is now `MIN(archived_at) + ?`.
- The socket's early gate skips the size, row and comment bounds. The transactional pass refuses with the same `error` frame. When a message has two refusal reasons, a non-bound reason can now answer first.
- Each avatar in the reconcile has its own try/catch. Failures are reported together at the end of the run.

## Consequences
- An owner whose GitHub account was linked before a password change links it again from the profile page.
- An instance with a leaked client secret rotates it in place and keeps its connected repos.
- Per-user lookups and access changes allow 30 a minute instead of 10.
- An archive refused after the alarm was scheduled leaves a 90-day alarm behind, which finds nothing to do when it fires.
