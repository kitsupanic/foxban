# 0100 — Board bounds count escaped JSON; a paused backfill goes to the back; an admin invite never commits as a member

## Status
Accepted — 2026-11-30; amends 0088, 0095, 0097 and 0099.

## Context
The fifteenth audit found these problems.

- **Escaped snapshot size.** 0095 and 0097 bound a board's descriptions (16 MiB) and rows so the snapshot stays under the 32 MiB WebSocket frame. Both counted stored UTF-8 bytes, but the snapshot is JSON: a control character such as `\u0001` is written as six bytes, `"` and `\` as two. Sixty 100,000-character descriptions of `\u0001` passed the bound and made a 36 MB snapshot, so no one could open the board; 16 MiB of `"` alone reaches 32 MiB. The row budget also assumed 36-character ids and ASCII titles, while ids may be 64 characters and a title character up to three bytes.
- **Columns unbounded.** 0095 left columns without a row limit.
- **Backfill fairness.** 0099's `pause` made a repo that spent the drain's budget due again but kept its `queued_at`, so the claim (oldest first) picked the same repo on every drain. A repo with a few thousand branches held the queue for hours, and webhook repairs for other repos waited behind it.
- **Stale multi-repo removal.** On a refused scoped token, `applyRemoved` disconnected every named repo before re-reading the installation. When the re-read failed, a repo reselected since stayed disconnected: GitHub does not redeliver, and only the Admin page re-reads.
- **Admin invite during another access change.** 0099's refusal of an admin invite to a plain member ran only when no other access change held the workspace. Otherwise the access-change commit's `INSERT OR IGNORE` did nothing and answered "committed".
- **Smaller.**
  - A transfer whose destination was deleted mid-way answered 500 instead of 410.
  - The attachment route passed every request header to R2 as `onlyIf`, so a failed `If-Match` or `If-Unmodified-Since` was answered with an empty 304.
  - A comment reread that finished after "Show older comments" dropped the older page.
  - The web reducer did not restamp `updatedAt` when a card became a subtask, so a lost save after reconnect was reported as overwritten.
  - A comment claimed each sign-in sweeps more sessions than it adds.

## Decision
- **Escaped bounds.** Descriptions are measured as JSON: `octet_length(json_quote(description))` in SQL and `descriptionWireBytes` (the UTF-8 length of `JSON.stringify`) for an incoming edit or transfer import. Inbound client messages refuse C0 control characters other than tab, newline and carriage return in titles, descriptions, comments, checklist text, label names and file names. Inbound ids (`InboundIdentifier`, client messages and MCP write inputs) are limited to `[A-Za-z0-9_.:-]`, so a client-chosen id costs no more than its 64 characters. Stored-entity schemas are unchanged, so rows saved before still load. The web client strips those control characters from outgoing text in `sendMutation` (a paste from a word processor carries `\v` or `\f`), and checklist-to-subtask conversion compares against the stored text with them stripped.
- **Rebalanced budget.** Measured worst case per row (64-character ids and positions, 200 three-byte characters): `BOARD_DESCRIPTION_MAX_BYTES` is 8 MiB escaped, and `BOARD_ROW_LIMITS` are cards 5,000, checklist items 10,000, labels 500, label joins 10,000, relations 6,000, attachments 2,000 and columns 200 (new). Together they stay under the 32 MiB frame.
- **Fair backfill.** `pause` also sets `queued_at` to now, so a paused repo goes to the back and other due repos take turns.
- **Re-read before removing.** For a multi-repo removal whose scoped token is refused, `applyRemoved` re-reads the installation first and lets that re-read drop what GitHub no longer lists. If it cannot read GitHub, the delivery fails and nothing is dropped. If the re-read hit its page cap (partial, so it drops nothing, 0088), the named repos are disconnected as delivered. A single repo, or an error other than 404/422, still disconnects as before.
- **Invite role in the commit.** `evaluateCommit` aborts a `workspace-invite-accept` with `memberNotPromoted` when the actor is a plain member and the invite is for admin, and the commit's assertion requires the actor to hold admin or the invite's role. The route answers the same 409 as 0099.
- **Smaller.**
  - `importRefusal` maps 410 to a terminal "destination board was deleted".
  - The attachment route passes only `If-None-Match` to R2.
  - The comment reread retries when the loaded cursor moved during its read.
  - The reducer restamps `updatedAt` on a subtask link, as the server does.
  - The sign-in sweep comment now matches `SWEEP_BATCH.signIn = 1` (kept at 1 for 0082's subrequest budget).

## Consequences
- A board's active descriptions hold at most 8 MiB as JSON, less raw text when it is full of quotes or backslashes. Boards already past a new limit keep their rows; only growth is refused.
- Text with control characters is refused by the server, including from MCP. An MCP retry of an operation accepted before this change with such text is refused instead of answered from its receipt.
- A repo with many branches finishes its backfill later when other repos are queued, since they now take turns.
- When the re-read fails after a stale multi-repo removal, a repo that really was removed stays connected until the Admin page re-reads; it receives no events, so this costs nothing.
