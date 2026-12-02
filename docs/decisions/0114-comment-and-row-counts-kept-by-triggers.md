# 0114 — The snapshot's comment counts and the row bounds read trigger-kept counts

## Status
Accepted — 2026-12-02; amends 0078, 0097, 0109.

## Context
The twenty-ninth audit found two reads that scan whole tables on hot paths.

- **Every connect counted every comment on the board.** The snapshot's `commentCounts` came from `COUNT(*) … WHERE deleted = 0 GROUP BY card_id`. Comments are bounded per card (1,000, ADR 0098), not per board, so a board an agent comments on each run can hold tens of thousands. Every socket accept, reconnect and import broadcast read them all; at 50,000 comments, about 100 reconnects a day reach the free plan's 5 million rows read a day.
- **Every create counted its whole table.** The row bounds (`BOARD_ROW_LIMITS`, ADR 0097) ran `SELECT COUNT(*) FROM <table>` on each `card.create`, `checklist.create`, `label.assign` and the other creates. ADR 0109 replaced the description bound's SUM with a trigger-kept total for the same reason; the row bounds kept the scan.

## Decision
- Schema v36 adds `card_comment_counts(card_id PK, count)`, each card's active comments, kept by triggers on insert, delete and update of `deleted` or `card_id` on `comments`. A card with none has no row, as before. It is seeded once in the same step, and the snapshot reads it.
- Schema v37 adds `board_row_counts(table_name PK, rows)`, one row for each of the seven bounded tables, kept by insert and delete triggers and seeded once in the same step. `exceedsBoardRowBound` reads that row; a missing row throws rather than letting a create pass the bound.

## Consequences
- A connect reads one row per commented card, and a create reads one row for its bound.
- The bounded tables and `comments` must not be written with `INSERT OR REPLACE`, which would fire the insert trigger without the delete one. Nothing does today.
- A table added to `BOARD_ROW_LIMITS` needs a schema step that adds its triggers and its row.
