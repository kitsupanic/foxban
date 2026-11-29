# 0094 — A manager seat follows membership; socket frames are capped by their content; a no-op disconnect does nothing; a key rename follows the board

## Status
Accepted — 2026-11-29; amends 0010, 0065, 0088, 0090, 0092 and 0093.

## Context
The ninth audit found these problems.

- **Manager seat.** A board move gives a mover who neither owns the board nor is an Operator a `board_members` row with `role='manager'`. A demotion took no rows and a removal took only the rows on boards the target owns (0087). An admin who moved a Private board to a workspace of their own and back kept managing it after being demoted, and kept opening it after being removed. This is what 0093 set out to stop.
- **Padded frames.** The BoardDO relays an accepted mutation byte for byte (0010) and checked each field's length but not the frame's. A member could add megabytes of whitespace to a valid mutation, and every open socket on the board received it.
- **No-op disconnect.** `PATCH /me {"githubLogin":null}` ended the other sessions, revoked every agent credential and fanned out to every board the user can open, even when no GitHub account was linked. It had no rate limit.
- **Key rename.** The board route reads by key. After a rename, the old key answered 403, so every open viewer saw "You no longer have access", lost their drafts and had their caches cleared.
- **Late "removed".** An `installation_repositories` removal disconnected repos with no check. When it arrived after the "added" for the same repo, the repo stopped feeding cards.
- **Smaller.** Accepting an invite did not notify the joining user's other tabs. A checklist retry after a reconnect could overwrite a peer's newer text without the warning a card save shows. Close code 4003 was handled by the client but never sent. The description bound read every description on each save.

## Decision
- **Seat follows membership.** A removal or a leave deletes the target's manager rows on the workspace's boards, along with the creator rows (0087). A real demotion from admin deletes them too. The move grant is skipped when the mover already administers the destination. Manager rows have no other writer.
- **Frame cap by content.** A socket frame longer than its re-serialized JSON plus 1024 characters is refused with `frame too large`. The verbatim echo stays.
- **Disconnect only when linked.** The unlink is its own `UPDATE ... AND github_user_id IS NOT NULL`. The session delete and credential revoke in the same batch run only while a GitHub id is linked, and the realtime fan-out runs only when the unlink changed a row. The route sits behind `underAccountLimit`.
- **A rename follows the board.** When a key read is refused and the route knows the board id it was showing, the client reads `GET /boards/:id`. If that succeeds, it replaces the URL with the new key and keeps the board mounted. `BoardView` is keyed by board id, not the route shell by key.
- **Removal checks reachability.** A "removed" naming repos this installation connected first mints a token scoped to them, as an add does (0088, 0093); a removal naming none of them asks GitHub nothing. On success nothing is disconnected. On 404/422 the repos are disconnected, and a removal naming several repos then re-reads the installation so that the ones still reachable come back. On any other failure the removal is applied as delivered, because GitHub does not redeliver.
- **Smaller.** The invite acceptor is a captured recipient. A checklist retry whose item changed since the send is reported as rejected, with a warning. The 4003 path is deleted. The bound uses `octet_length`. Replay and fresh answers share one mapping per route, so an invite-accept replay of a forbidden abort answers 403, not 400.

## Consequences
- A plain member row that a move upgraded to manager is deleted, not downgraded, by a later demotion or removal.
- A demotion removes every manager seat of the target on that workspace's boards, including one earned while a plain member.
- A client that sends heavily `\u`-escaped JSON can be refused as too large. The web client uses `JSON.stringify` and is not affected.
- A repeated disconnect uses the account's shared limit with login and password changes.
- A late "removed" that meets a GitHub outage still disconnects a reachable repo, as before this change; the Admin page re-read heals it.
- A removal that lands during the admin page's re-read is undone until the next re-read (marked `shortcut:` in `github-repos.ts`).

Rejected: a `granted_by` column to tell move grants from other rows (move is the only writer of `manager`). Rejected: an absolute frame cap (it would need to track the largest legal `card.finish`).
