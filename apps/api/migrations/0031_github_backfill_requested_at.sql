-- A repair queued while its repo's backfill is running must not be lost (ADR 0064). Every enqueue moves
-- `requested_at` forward, also on a row already queued or leased; a run that finishes deletes the row only when
-- `requested_at` is still what its claim read, and otherwise makes the row due again, so the newer request runs.
ALTER TABLE github_backfill_queue ADD COLUMN requested_at INTEGER NOT NULL DEFAULT 0;
