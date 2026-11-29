# 0096 — A resumed or re-online socket resyncs; the comment cursor is a position; transfer destinations leave out the operator

## Status
Accepted — 2026-11-29; amends 0078, 0091 and 0095.

## Context
The eleventh audit found these problems.

- **Silent socket on resume.** 0095 notices a socket that died with no close event only when two of this client's own edits time out. After a phone sleeps or moves between networks the socket still reports open, so a viewer who only reads never resyncs, and an editor loses their first two edits to rollback.
- **Comment cursor by id.** The `before` cursor of a comment page (0095) was a comment id that the server looked up to find its position. When someone deleted that comment, the lookup found nothing, the page came back empty with no next cursor, and older comments could not be reached until the card was reopened.
- **Transfer destinations.** The destination list and the per-destination read leave out the operator term on purpose (a test says destinations follow what a user holds as member, Guest or workspace admin). The transfer POST used `findAccessibleBoard`, which counts the operator, so an instance Admin could move a card by a direct call to a board the list never offered.
- **Smaller.**
  - A PR made after a repo rename answered 502, because GitHub answers with the new name and the reply was checked against the stored one.
  - The card modal title and comment bodies had no client bound, so an over-long one was refused by the server and its retry could never pass.
  - "Today" for due dates waited on a timer that mobile browsers pause while asleep.
  - Every parent card rebuilt board-wide card and relation maps on each render.

## Decision
- **Resume resync.** When the page becomes visible after more than 30 s hidden, or the browser fires `online`, an open socket is closed with `BOARD_AUTHORED_RESYNC_CLOSE`. That close reconnects at once without using the failure budget, and the new snapshot replaces the board.
- **Position cursor.** The comment page `before` is `<createdAt>:<id>` and is compared as `(created_at, id) < (?, ?)` with no lookup. A malformed cursor answers 400. The response shape is unchanged.
- **One destination rule.** `isTransferDestination` in `index.ts` checks `boardOpenSql` without the operator term. The per-destination read and the transfer POST both use it, and the POST still uses `findAccessibleBoard` for the board row.
- **Smaller.**
  - The PR reply must be a github.com PR URL with the same number. The owner and repo are not compared.
  - The title input has `maxLength={200}`. Comments, replies and edits over 10,000 characters are refused before sending, with a message.
  - `useToday` also re-checks the day on `visibilitychange`.
  - Board-wide `cardsById` and child-to-relation maps are built once in `BoardView` and passed to each subtask family.
  - Lean: `getBranch` is gone (callers use `getBranchHead`), the PR schemas share one base, `COMMENT_COLUMNS` is the one comment select, and `DAY_MS` and `InstanceApp` are defined once.

## Consequences
- An open tab still running the old client sends a bare id as the comment cursor and gets a 400 until it reloads. The app-update check prompts that reload.
- An instance Admin moves cards only to boards they hold as member, Guest or workspace admin. They can still open any board as operator.
