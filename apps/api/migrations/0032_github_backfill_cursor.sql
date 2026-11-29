-- A backfill run stops after about 1 MB of GitHub JSON (the free plan's 10 ms CPU limit) and saves where it stopped,
-- `open:3`, `closed:1` or `branches:1` (the list and page to read next), so the next run resumes there instead of
-- re-reading from page 1. NULL means start at the beginning; a new request for the repo clears it.
ALTER TABLE github_backfill_queue ADD COLUMN cursor TEXT;
