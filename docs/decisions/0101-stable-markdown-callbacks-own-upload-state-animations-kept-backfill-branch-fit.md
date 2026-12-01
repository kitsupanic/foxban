# 0101 — Stable Markdown callbacks, the panel's own upload state, animations kept, a resumed branch listing must fit

## Status
Accepted — 2026-12-01; amends 0038, 0048 and 0099.

## Context
The sixteenth audit found no high-severity defect. It found these problems.

- **Re-parsed Markdown.** `BoardView`'s `openAttachment` was a new function on every render. It reaches every `MarkdownContent` in the open card as `onOpenImage`, so the `memo` never held: each board frame re-parsed the open card's description and all its comments.
- **One upload state for two jobs.** `CardModal` used one `useMutation` for the Attachments panel and for every editor's image upload. A comment paste's "Image is too large" showed under "Attach file", an editor upload disabled the panel button, and a panel attach that failed after a newer editor upload showed no error.
- **Animations dropped.** `compressImage` skipped only GIFs. An animated WebP or PNG was decoded to its first frame, encoded smaller, and stored as a still image.
- **Safari avatars at full size.** When `toBlob` answered PNG instead of WebP (Safari), the original file was kept, so a 4 MB photo became the avatar every board viewer downloads.
- **Backfill branch listing over the call cap.** A run resumed in its branch phase lists up to 30 pages without checking the drain's budget. That fits only when it is the drain's first repo; after another repo it could pass the free plan's 50 outbound calls, and the run was thrown away.
- **Smaller.**
  - MCP copied the description and comment limits as literal numbers, so they would drift from the board's.
  - The transfer `generation` check could never fail: a lock is only rewritten by its own transfer, in the same transaction as its operation row.
  - The reconcile and stage routes checked their bodies by hand instead of with the route table's schemas.
  - About 25 exports were used only in their own file.
  - `docs/architecture/github.md` named a function that no longer exists.

## Decision
- `openAttachment` is a `useCallback` on `navigate`.
- Editor image uploads call `boardAttachments.upload` directly; the panel keeps its own `useMutation`.
- `compressImage` returns an animated WebP (VP8X animation flag) or animated PNG (`acTL` before the first `IDAT`) untouched, except for an avatar (`forceWebp`), which stays a small still. An encode in any type the server previews (PNG, JPEG, GIF, WebP) is kept, with its own content type and extension.
- A run resumed in its branch phase stops like a spent budget (`BudgetSpent`: attempt refunded, cursor and `queued_at` kept) when the drain's calls plus 30 pages would pass `GITHUB_CALLS`. Unlike `pause`, it keeps its place, so new work queued meanwhile cannot push it back forever; it is first in the next drain, where it always fits.
- MCP reuses the shared `Description`, `InboundDescription` and `CommentBody` schemas.
- The `generation` columns stay but are written as 1 and never read.
- Reconcile and stage bodies are zod schemas. A malformed reconcile entry now refuses the batch; only the cron sends it.

## Consequences
- A resumed branch listing that comes second in a drain waits for the next drain.
- Animated attachments keep their full size and are not compressed; an animated avatar is stored as its first frame, as before.
- Safari compresses attachments and avatars to PNG; attachments still keep whichever file is smaller.
