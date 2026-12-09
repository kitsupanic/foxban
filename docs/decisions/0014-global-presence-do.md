# 0014 — Global PresenceDO for member presence and timezone rail

## Status

Accepted

## Context

Members on different timezones need to see who is online, when others were last active, and each one's local time. Presence is app-wide (a user is online while any foxban tab is open), whereas board state is partitioned per BoardDO, and presence must not leak into the board protocol or board SQLite.

## Decision

1. **One global hibernating PresenceDO** (`PRESENCE_DO.idFromName("global")`, Hibernation API only). A user stays online while any of their sockets is open; when the last closes, `last_seen_at` is stamped in its SQLite `presence(user_id, last_seen_at, timezone)` and an offline update is sent.
2. **Its own protocol** in `packages/shared/src/presence.ts`, apart from board frames: `presence.snapshot { members }` and `presence.updated { member }`, `PresenceState = { userId, online, lastSeenAt, timezone }`. The client sends no messages; an unknown frame closes and resyncs.
3. **Who sees whom.** A viewer sees themself, and through each board they can open, its owner and the members of the board's own workspace who are on it (every workspace member on a Workspace board, those with a board grant on a Private one). A guest (a board grant without membership of the board's workspace) shows nothing through that board, so adding someone to a board by email cannot track them. An instance Admin (`x-foxban-is-admin`, set by the Worker) sees everyone. The DO reads this from D1 once per connecting snapshot and once per online/offline change, and fails closed: a failed read sends nothing.
4. **Timezone.** Nullable `users.timezone` is an explicit preference; null means the browser's IANA zone, passed as `/presence/ws?timezone=…` and validated with `Intl.DateTimeFormat`. The presence socket is the only source of members' effective timezones; board REST rows carry none.
5. **One socket per app.** `usePresenceSocket` mounts once at `AuthenticatedRoot`, so navigation never flaps it; it reconnects when the timezone preference changes and caches under `["presence"]`. Desktop shows a 256px right rail; narrow screens a Members drawer (`role="dialog"`, `aria-modal`) that joins the modal-suppression rules. Online members sort first, then by name.

## Consequences

Board protocol and board SQLite stay about cards and columns. Presence survives hibernation from socket attachments and last-seen rows. Each change costs one D1 read, fine for a small team. Status is never colour-only ("Online", "Last online …"). A direct workspace add still needs no acceptance, so a workspace member's presence remains visible to the workspace's people.
