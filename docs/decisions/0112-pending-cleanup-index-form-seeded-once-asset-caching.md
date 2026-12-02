# 0112 — Pending attachment cleanup has its own index; edited forms are kept; built assets are cached

## Status
Accepted — 2026-12-02; amends 0028, 0048.

## Context
The twenty-seventh audit found these problems.

- **Every board alarm walked every attachment tombstone.** A deleted object's `attachment_cleanup` row stays forever as a fence against re-staging its key (0028, 0048), with `delete_after = 0`. The only index was on `delete_after`, so the drain's due query and the next-wake query read every tombstone on each alarm. An old, busy board pays for every file it ever deleted.
- **Comment and history avatars ignored uploaded avatars.** They were drawn without the author's id and avatar version, unlike every other avatar.
- **The workspace settings form forgot typed edits.** It re-seeded its fields whenever the workspace query returned new data, including a focus refetch.
- **A failed avatar upload could not be retried with the same file.** The file input was cleared only on success, so picking the same file fired no change event.
- **Revoking an MCP token collapsed the token list to its first page.**
- **`SubtaskList` carried a nested-subtask view** (expand button, nested list, `depth` and `disclosure` props) that its only caller never shows.
- **The add-member dialog cleared its selection on a background refetch**, because it tested `isFetching`.
- **A revoked invite's link stayed on screen** with a working Copy button.
- **Built assets had no cache rule**, so browsers re-checked each hashed file on every load.

The audit first proposed pruning tombstones after 30 days. That would break 0028's rule that a deleted key is never published or staged again, so it was not done.

## Decision
- BoardDO schema v35 replaces `attachment_cleanup_due` with the partial index `attachment_cleanup_pending ON attachment_cleanup(delete_after) WHERE deleted_at IS NULL OR delete_after > 0`. The drain's due query is written as `(deleted_at IS NULL OR delete_after > 0) AND delete_after <= ?` (the same rows as before) so SQLite uses it. Tombstones are still never pruned.
- Comment and history avatars pass `userId` and `avatarVersion`.
- The workspace settings form takes newer server data only while its fields still hold what it last took (or saved); once the user edits, refetches leave the fields alone.
- The avatar file input is cleared as soon as a file is read.
- A token revoke refetches every loaded page of the list.
- The nested view is deleted from `SubtaskList`.
- The add-member dialog's loading state and selection reset use `isPending`.
- Revoking the invite shown as just issued hides it.
- `/assets/*` is served with `Cache-Control: public, max-age=31536000, immutable`; `index.html` keeps no cache rule, so a deploy is seen at once.

## Consequences
- The alarm's cleanup queries cost the pending rows, not the board's whole deletion history. Tombstones still take storage.
- An unedited form still picks up a rename made elsewhere, so saving only the access does not send back a stale cached name.
- A browser keeps a built asset for a year; a new deploy ships new file names.
