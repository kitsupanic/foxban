# 0119 — The source board rewrites a moved card's attachment links; a new GitHub private key queues a backfill; pasted text wins over its picture

## Status
Accepted — 2026-12-03; amends 0048, 0069, 0088, 0098.

## Context
The thirty-fourth audit found these defects.

- **Moving a card with an attachment parsed all its text in the Worker.** 100 short comments took 11–15 ms, against the free plan's 10 ms of CPU per request. A killed request left the card locked for about 5 minutes.
- **A replaced private key repaired nothing.** While the old key was dead, each queued repair ran out of attempts and was dropped, so branch changes from that time never arrived.
- **A reinstall seen only by the admin page's re-read queued nothing.** Events had been dropped for the unknown installation, but the repo ids were already known.
- **Pasting spreadsheet cells uploaded a picture and dropped the text.** The clipboard holds both.
- Smaller items:
  - Typing in the pull request field hid the discard question but left Back pending, so the card closed by itself later.
  - Opening another card from a dirty one asked to discard twice.
  - Any 409 on a board create or edit was reported as a taken key.
  - A label save or delete while disconnected closed the editor.
  - Board shortcuts fired behind dialogs the board does not own.
  - A late echo's outcome was read from the cache before the echo was written, so an accepted checklist item was reported deleted.
  - Two search boxes took arrow keys from an input method.

## Decision
- `BoardDO.prepareTransfer` rewrites the bundle's attachment URLs: a Durable Object has 30 s of CPU. `rewriteAttachmentUrls` returns a text without the URL's prefix, an entity or an escape unparsed.
- A new private key queues every connected repo for backfill, as a new webhook secret does.
- The re-read queues a repo whose stored installation differs from the one listing it.
- A paste with plain text and text in its HTML is left to the browser. An image copied from a web page has HTML with no text, and still uploads.
- A server frame is written to the cache before its mutation's outcome is announced.

## Consequences
- Replacing a working private key re-reads every connected repo once.
- A picture copied together with text (from a word processor) must be copied alone to upload it.
