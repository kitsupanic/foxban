# 0011 — Email+password auth: PBKDF2, sessions checked at connect

## Status

Accepted

## Context

ADR 0008 covers sessions; this covers credentials. The Workers runtime rules out bcrypt/argon2 npm packages (native/Node deps); each deployment serves one small team of trusted users, and signup needs an invite (ADR 0012), so operational simplicity outweighs hardened multi-tenant auth.

## Decision

- **Credentials:** email+password. Hashing via WebCrypto PBKDF2 (SHA-256, 100 000 iterations, 16-byte random salt), stored as `pbkdf2:100000:<salt b64>:<hash b64>`. Verification uses workerd's `crypto.subtle.timingSafeEqual` (present; XOR-accumulate fallback kept for non-workerd typings).
- **Sessions:** the cookie holds a 32-byte random hex id and D1 its SHA-256 (0008), 30-day expiry; cookie `__Host-session` (plain `session` only on a loopback host) HttpOnly/SameSite=Lax/Path=/, Secure.
- **Signup:** `POST /auth/signup` is unauthenticated but needs a single-use invite link; a configured admin address signs up without one (ADR 0012).
- **Checks at connect, not per message:** `GET /boards/:id/ws` checks auth + membership before the upgrade (plain curl gets 401/403, never 426). The BoardDO reads nothing from D1 per message. Open sockets are closed instead when access ends: an access change (member removal, role change, board move) fences the board and closes its sockets (4010), and a sign-out or password change closes the sockets of the sessions it ended (4011); each socket carries its session's hash for that.

## Consequences

- No native-dependency risk; hashing cost is bounded and acceptable per login on Workers.
- Signup must stay gated (invite links, ADR 0012) and auth endpoints rate-limited: open signup on a public URL exposes billable D1/DO resources and breaks the invite-only boundary. Password attempts are limited per IP by a binding and per account by a count in D1 taken before the check, since rate-limiting bindings count per Cloudflare location and a burst must not pass the cap. PBKDF2 cost is bounded by the free-tier 10ms CPU budget on workerd; the stored format encodes the iteration count, so a change keeps existing hashes verifying.
- Revocation of open sockets is best effort (a board that does not answer keeps its sockets until they reconnect). Rejected: per-message membership or session checks (a D1 read per mutation).
- Invariant: **every route that obtains a `BOARD_DO` stub must run `requireAuth` + `requireMember` first.** The DO itself is auth-free by design (hibernation economics); the Worker route is the entire boundary, so a second unguarded route would silently bypass auth.
- Login timing is equalized (unknown email verifies against a dummy hash), but account existence is still disclosed by signup's 409 — accepted, since signup needs an invite link anyway.
