# 0127 — A position key must leave room beside it; a recovery pass fits the free plan's query limit; a retried create answers the first one

## Status
Accepted — 2026-12-04; amends 0076, 0091, 0104, 0123, 0126.

## Context
The forty-second audit read the repo by theme, not by area. It found one defect any member could use against a board, and these.

- **A member could make a board unloadable.** `Position` only checked that the library accepts the key. After `z` × 64 the next key has 65 characters, `subtask.create` was not rebalanced (0076), and a transfer import appended after it. Every client refuses a snapshot with a 65-character key.
- **A kept tombstone could be a dead row** (0126): the test was per card, so a deleted root whose replies were all loaded stayed after its last reply on a card with unloaded older comments.
- **A recovery pass could pass the free plan's 50 D1 queries per invocation.** One operation driven to the end costs 14 queries (17 when its commit fails); a pass took 20 operations.
- **Opening a card read its whole activity history twice** to list its assignees (0091 paged the rows, not this read).
- **Two address buckets could fill one account's sign-in limit** (30 per address, 50 per account): IPv4 and IPv6 of one host, or two /64s of one delegated prefix (0123).
- **A create retried after a lost response** made a second workspace, or answered "board key already exists" for the caller's own new board. A retried workspace delete answered "forbidden".
- A column rename had no length cap and a five-digit due-date year was sent; the board refused both with no message.
- A failed `GET /me` on load showed the router's default error screen.
- Root `pnpm test` did not run the deploy script's tests; the API suite allowed `.only`; nothing pinned the PBKDF2 format (0011) or which job each cron starts.
- GitHub text was cut inside a surrogate pair; a name of invisible characters was accepted; initials could be three letters or half a symbol.
- The three action menus were copies that had drifted; the API tests redefined the same helpers per file; seven browser tests slept.

## Decision
- `Position` refuses a key whose next key before or after it is longer than 64 characters. `subtask.create` joins the rebalance. A transfer import rebalances the destination column when its new key is longer than 40, sends `positions.rebalanced` after `card.imported`, and refuses with 409 if no key fits. Schema v41 shortens stored long keys once, at the 40-character threshold, so a board that already holds one loads again.
- The client records, per card, the cursor its comments are loaded to. A deleted root is kept after its last loaded reply only when comments are unloaded and it sorts before that cursor. With no cursor known, it is kept unless a loaded reply sorts at or before it.
- A recovery pass drives the two oldest operations: 10 queries of housekeeping and 2 × 17 stay under 50. Rows it does not reach keep their place.
- Schema v40 adds a partial index on assignee changes, and the contributors read is one scan of it.
- IPv6 clients are counted by their /48. The per-account limit is 100 a minute, so filling it takes four address buckets. An attacker with four networks can still do it; the limit also caps guessing from many addresses.
- `POST /workspaces` answers the caller's own workspace of that name made in the last two minutes instead of a second one. `POST /boards` answers the caller's own board of that key, name and workspace made in the last two minutes instead of 409. Ids stay server-made: a board id names its Durable Object. The client refreshes its lists after a failed create or delete, and a failed workspace delete whose workspace is gone counts as done.
- The rename box stops at 200 characters. A due date is sent only as `YYYY-MM-DD`; anything else resets the field.
- The root route has an error screen with "Try again".
- Root `pnpm test` runs `scripts/*.test.mjs`. The API suite sets `allowOnly: false`. Tests pin `pbkdf2:100000:` and a stored hash of another round count, and call `scheduled` with each cron of `wrangler.jsonc`; an unknown cron is logged.
- GitHub text is cut before a lone high surrogate. A name needs a character that is not format, control, default-ignorable or whitespace. Initials are whole graphemes, one per word.
- The menus share `useMenuButton`; Up from the column menu's button goes to its last item, as in the others. The API tests share `test/http-kit.ts`. The slept waits use the fake clock.

## Consequences
- A backlog of access changes drains at two a minute. A waiting user's own read still drives their operation at once.
- A user who makes two workspaces of one name within two minutes gets the first one back.
- A removed member's retried workspace delete also counts as done, and sends them Home.
- A client key that was valid before and is now refused (`z` × 64 and its mirror) can only come from a hand-written client.
- Where a provider gives each customer less than a /48, the customers of one /48 share the 30 sign-ins a minute.
- A reply stamped before its parent (a client clock a few seconds off, 0077) can sit on an unloaded page while the parent is inside the loaded range. The client then drops the tombstone the board keeps; it returns with the older page.
- Every route error shows the root's screen. It says "could not reach" only for a failed sign-in check or a dropped network.
- The GitHub backfill counts D1 queries with its other calls against 1,000, not 50. It is not changed here.
