# 0129 — Password attempts are counted per account in D1 before the check, so the account cap is global

## Status
Accepted — 2026-12-05; extends the auth rate limits 0011 called for.

## Context
The per-account cap on password attempts (100 a minute) was only the `ACCOUNT_RATE_LIMITER` binding. Workers Rate Limiting counts per Cloudflare location, so an attacker who spreads requests over N locations gets N×100 guesses a minute at one account. The per-IP limit (30 a minute) does not help: the attacker brings many addresses.

## Decision
- A D1 table `password_attempts` (migration 0037) holds one row per account: the SHA-256 of the normalised address (`key_hash`, so no string a client sends is stored), the start of a fixed one-minute window and how many password checks were attempted in it. `WITHOUT ROWID`, no other index, so an attempt writes one row.
- Every password check (login, `POST /auth/email`, `POST /auth/password`, `POST /auth/github/link`, `POST /me/agent-credentials`) runs the binding first as the cheap gate: a request it refuses never reaches D1. Then, before any password work, `reservePasswordAttempt` counts the attempt in one statement, an `INSERT … ON CONFLICT DO UPDATE … RETURNING` that starts a window, adds to a current one, or starts a new one in place of one that is over, and gets the new count back. Over 100, the answer is the same `429 { error: "too many requests" }` and no password is checked.
- Reserve, then verify: concurrent attempts each take their own place in the count, so a burst fired at the start of a window gets 100 checks and no more. Reading the count before the check and counting a failure after it would let every attempt that read before any failure was written go ahead, so a burst would pass the cap.
- What is counted is attempts, not failures: a right password counts too, and nothing is taken back on success. 100 password checks a minute on one account is far above anything its owner does, so the owner's own sign-ins never come near the cap, and a refund would be a second write on the common path. A refused attempt is counted as well (it is the same statement); the window still ends a minute after it began.
- An address with no account is counted like any other, before the user is read, and still pays for the dummy PBKDF2, so neither the answers, their timing nor the queries they make say which accounts exist.
- `pruneLoginFailures` deletes up to 1,000 rows whose window is over a pass, from the minute cron (one more D1 query there): a daily pass could not keep up with attempts sprayed across many addresses.
- The count is not skipped for local requests as the bindings are: it is one write, and no dev loop checks a password 100 times a minute.

## Consequences
A login costs one more D1 query, the count, whichever way the check goes. Guessing at one account is capped at 100 checks a minute wherever it comes from, a burst included.

The lockout is now global. Before, a full binding locked the owner out only in the Cloudflare locations where it was full; now anyone who fills a minute's count (four address buckets at the per-IP limit are enough) locks the owner out of login, email and password change, GitHub linking and credential issuing everywhere, for the rest of that minute.

Every attempt that gets past the per-address binding is a D1 row write, and the prune's delete of its row later is another. One address bucket (an IPv4 address or an IPv6 /48) at its 30 a minute around the clock is about 43,200 writes a day, at one account; spraying a new address each time, about 86,400 with the deletes. The Workers Free plan includes 100,000 D1 row writes a day per Cloudflare account, so two buckets spraying addresses use more than all of it, and three at one account do too. Cloudflare's D1 documentation says that once the daily limit is reached, the account's D1 queries return errors until it resets at midnight UTC: foxban then cannot sign anyone in or check a session. On the Workers Paid plan writes past the included amount are billed instead. (The free plan's 100,000 Worker requests a day can be spent by anyone sending requests, with or without this table.)

Rejected: a Durable Object counter (one more stateful object and a round trip per login for what one D1 row does). Rejected: reading the count before the check and counting failures after it (check-then-write: a burst passes the cap). Rejected: taking a success back (a second write on the common path, for owners who never come near 100 checks a minute). Rejected: storing the address itself (a client chooses it, and the hash finds the row as well).
