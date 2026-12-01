# 0103 — An attachment upload needs a length; a reply whose thread is deleted is kept

## Status
Accepted — 2026-12-01; amends 0091.

## Context
The eighteenth audit found these problems.

- **A chunked upload was held in memory twice.** ADR 0091 streams an attachment with a declared `Content-Length` into R2. A body with no length (chunked) still went through `readBoundedBody`, which keeps every chunk and then copies them into one buffer: about 100 MiB for a 50 MiB file, in an isolate with 128 MB. Any board member, a Guest included, could send two at once and get the isolate killed, failing every other request on it.
- **A typed reply could not be seen again.** When the comment being replied to and its thread root were both deleted by a peer, `reconcile()` raised the discard strip but left the reply targeting the deleted id. The composer only renders under a live comment (or a vanished one during an upload), so "Keep editing" kept text nobody could see, and the strip came back on every later comment change. The same deletion during an image upload already kept the text as an orphaned reply.

## Decision
- `POST /boards/:id/attachments` requires a `Content-Length`: `411 { error: "length required" }` without one, `413` past the type's limit, `400` when it is 0. The body always streams through `FixedLengthStream`. The web client sends a `Blob`, which always carries a length.
- `readBoundedBody` is unchanged. Its remaining callers (avatar 10 MiB, webhook 5 MiB, MCP 1 MiB, credentials 16 KiB) hold at most 20 MiB.
- With no anchor left, a reply holding text becomes the orphaned reply (offered as "Move to comment"), and the composer closes without the discard strip.

## Consequences
- A client that uploads a stream without a length gets 411 and must send a length.
- A reply whose thread is deleted shows as an unsent reply the user can move into a new comment or discard.
