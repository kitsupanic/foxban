# 0109 — Version numbers are not task keys; an aborted transfer's copies are collected at once

## Status
Accepted — 2026-12-02; amends 0048, 0104.

## Context
The twenty-fourth audit found these problems.

- **Version numbers read as task keys.** A dot was allowed after a task number, so the dependency-bot branch `dependabot/npm_and_yarn/opentelemetry/api-1.9.0` named `API-1`. A board keyed `API`, `CORE`, `REACT` or `NEXT` got every dependency bump's branch and PR on a real card, and unlinking did not help: each bump has a new branch.
- **Uploads had no rate limit.** The staging check counts saved attachments, not open leases, so a script could fill R2 with unclaimed uploads, each kept for an hour and each leaving a tombstone row.
- **An aborted transfer's copies lived for an hour.** The abort left the destination's staged leases alone, and a live lease is served, so members of the destination board could download copies of a card that never arrived, and every retry made another full copy.
- **Any installation event cleared a repo's name date.** `connectRepos` set `name_at` to the payload's date, which installation events lack, so a late event from before a rename restored the old name (the guard of 0104).
- **The description bound summed every description** on each growing save or restore.
- **A label rename checked each of its cards for a transfer lock** one query at a time.
- **Markdown drew any attachment path as an image**, so an embed of a zip made every viewer fetch it.
- The repo read by id was written out in four places.

## Decision
- A task key may not be followed by a dot and a digit. `FOX-12.` and `fox-12.fix` still name FOX-12.
- `POST /boards/:id/attachments` spends the per-user `upload:<userId>` key on `AUTH_RATE_LIMITER` (429).
- The destination's abort (new or repeated `-1` receipt) marks that transfer's unclaimed staged leases deleted and due, then drains the cleanup. Deletion still goes only through the destination's own collector, so 0048's "no foreground compensation deletion" holds; its "the staging row stays collectible until expiry" no longer does.
- `connectRepos` keeps the stored `name_at` when the payload has no date and the name is unchanged.
- Schema v34 adds `board_description_total`, one row kept by triggers on `cards` insert, delete and update of `description` or `archived_at`, filled once from the existing rows. The bound reads that row. Changing `descriptionBytesSql` needs a schema step that rebuilds the triggers.
- The label lock check is one query that joins `card_transfer_locks`.
- Markdown renders an `<img>` only for a source in the card's own previewable images; any other source is a link.
- `readLiveRepo` in `github-repos.ts` reads a repo by id and stores a changed name for the webhook, development-info and route paths. The backfill keeps its own copy: it counts its GitHub budget between the read and the rename.

## Consequences
- A key followed by a version-like `.1` (`FOX-12.1`) no longer links.
- A user uploads at most 30 attachments a minute; the web shows the usual upload failure.
- An image copied from another card's description, or a non-canonical form of an attachment URL, shows as a link.
- If a retry's abort collects a key before an overlapping call's copy writes it, the late bytes sit behind a tombstone (never served) until the reconcile sweep deletes them again.
- A test that drops a `cards` column must drop the description-total triggers first; SQLite refuses otherwise.
