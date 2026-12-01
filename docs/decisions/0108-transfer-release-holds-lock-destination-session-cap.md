# 0108 — A transfer release settles only the lock's destination; sessions and creations are capped

## Status
Accepted — 2026-12-02; amends 0081, 0082.

## Context
The twenty-third audit found these problems.

- **A release could free a card another board holds.** The source release fenced the destination named in the request, not the one on the card's lock. A reused transfer id whose receipt on another board belonged to another operation answered "terminal", and the release freed the lock. The real destination, which may have committed the card, was never fenced. The card then lived on both boards.
- **An old PR link whose repo is gone was retried on every card open.** The repo read (token mint or `GET /repositories/{id}`) failed before the PR-level 404 that drops the link.
- **Creating workspaces and boards had no limit.** A script could add rows without end.
- **`released_emails` grew on every email change.** Only a listed admin's address is ever read from it.
- **Live sessions per user had no cap.** Every sign-in adds a 30-day row; the sweeps only remove expired ones.
- **A made-up state wiped a GitHub flow in progress.** The callback cleared the session's stored state and cookie whatever the state was, so a cross-site navigation to `/auth/github/callback?state=x` broke the user's real round trip.
- **Web: a stale "Updating access…".** The board socket started in the access-changing state, so a board revisited from the cache showed the access banner, and kept it with "Updating access…" after the socket gave up instead of "Could not connect.". An access-change close also left unconfirmed changes on screen while it waited.
- **`--dry-run` deployed on Workers Builds.**

## Decision
- The source release uses the destination on the lock, refuses (409 terminal, lock kept) a request that names another one, and `settleLock` re-checks the lock's destination. A legacy lock with no destination keeps the old behaviour.
- Legacy-link adoption drops the link when the repo is gone: a token mint 422 or a repo read 404. Other failures keep it for the next read, a token 404 included: the stored installation id may be stale after a reinstall.
- `POST /workspaces` and `POST /boards` share the per-user `create:<userId>` key on `AUTH_RATE_LIMITER`.
- An email change records the old address only when it is a listed admin.
- A sign-in keeps the user's newest 50 sessions and deletes up to 100 of the rest in the same batch (the most one revocation names; later sign-ins trim more), then revokes their sockets (0082). Such a sign-in skips its expired-row sweep, so one invocation still runs one user's fan-out.
- The GitHub callback clears the stored state only when the state brought matches it (live or expired), and takes the flow cookie only once a state was spent. A state that matches nothing clears nothing (amends 0081's "a failed attempt spends it").
- The board socket starts ready; only a 4010 close or a pending probe marks access as changing, and giving up resets it. An access-change close shows only confirmed state.
- `scripts/deploy.mjs --dry-run` on the button path only prints what it would do.

## Consequences
- A member repeating a release toward the wrong board gets a retryable 500 until the real transfer finishes or its alarm settles it.
- A 51st device signed in ends the oldest session.
- A user creates at most 30 workspaces and boards a minute.
