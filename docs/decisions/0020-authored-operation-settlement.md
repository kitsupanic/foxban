# 0020 — One settlement module for authored operations

## Status

Accepted

## Context

Authored operations (title/description Save, comments, replies and comment edits, checklist text, card and column creation, family finish, uploads) are acceptance-aware: the submitted lane stays read-only and its exact draft survives until the server echo or authoritative verification settles it; a rejection or verified absence unlocks it for an explicit retry, nothing is resent on its own, and pending or changed text joins the modal's close guard. Hand-rolled per editor, each flow needs its own pending, generation and unsubscribe refs on top of `useBoardSocket`'s `sendMutation` / `subscribeMutation` / `retireTrackedMutation`. Such copies drift: a `send() === false` path that never retires its subscription, a flow that never retires on unmount, a retry that ignores a discarded draft. And none of it is testable outside Playwright.

## Decision

Authored operations go through one module, `apps/web/src/lib/authored-operation.ts`: a React-free core with a thin hook, sitting on top of `useBoardSocket`'s interface.

- One operation owns one lineage: it mints a mutationId per attempt and subscribes before sending. Every attempt stays live until the lineage ends, so a late echo of an unverified or retried attempt still settles it; the lineage retires all its ids when it is accepted, discarded, replaced by a new start, or unmounted. A rejected or unsent attempt is retired at once. Starting an operation that is already pending or uncertain is ignored.
- The caller passes a builder `(mutationId) => ClientMessage | null`, run on every attempt including retry; entity ids are chosen by the caller once per lineage. `null` settles without sending.
- State is `idle | pending | uncertain | failed | settled`. `failed` carries one reason: `rejected` (server text preferred), `unverified` (verified-retry), `not-connected`, or `accepted-gone` (an optional `confirm(liveBoardState)` returned false). Callers map reasons to their existing copy.
- After a reconnect an uncertain attempt is verified against the snapshot, except a comment write: the snapshot carries no comments, so it is checked against a fresh read of its card, and a card that cannot be read settles `unverified`.
- A failed lineage always keeps `retry()`; callers choose whether to show it. `onAccepted(sent)` gets the attempt's snapshot so the caller decides whether the draft is unchanged.
- A scope (one per CardModal, one per BoardView) creates operations, answers `hasActiveWork()`, and retires everything on unmount.

The core is tested service-free in `apps/web/test/authored-operation.spec.ts` with an in-process fake socket; e2e specs cover each flow. Every attempt is retired (no leaks on `send() === false` or unmount), retries honour discards, a late acceptance of an earlier attempt settles the lineage in every flow (each caller's `onAccepted` checks the draft is unchanged before clearing or closing it), and a retry that cannot send shows "Not connected — try again." in the recovery strip. A creation dialog closes on a late acceptance even if its fields were edited since, because the entity now exists with the submitted values.

Rejected: a promise-based `await send()` (settlement has non-terminal states: uncertain, then verified-retry, which a promise cannot express without a second channel); keeping per-flow settlement.

## Consequences

Settlement rules live in one place and are testable without a browser. Each card section's drafts and operations live in a React-free card section core over `scope.operation` (`card-draft.ts`, `comment-thread.ts`, `checklist.ts`, `subtask-composer.ts` in `apps/web/src/lib`), each with a thin `use…` hook (`useSyncExternalStore`) and a service-free spec; `CardModal` keeps the scope, the close guard (summing each section's `hasWork`) and layout. The shared lane shape (`composerLane`) is exported from `authored-operation.ts`, and `CardModal` requires `subscribeMutation` / `retireTrackedMutation`, so no caller can create a scope that never settles. Uploads use it too (`apps/web/src/lib/attachments.ts`): after the POST, `attachment.create` is one operation whose `onAccepted` resolves the upload's promise and whose `failed` state rejects it. A timeout does not fail an upload at once; it waits for the reconnect snapshot, and a late acceptance still inserts the image. Because the operation stays subscribed while uncertain, an upload timeout closes the socket (4000) like every authored timeout. That close is what brings the snapshot that settles the upload. If the socket halts instead (access denied, or the reconnect budget runs out), open uploads fail with "Could not confirm the upload — try again.", so Save is never left disabled; a discarded or disposed-scope upload rejects too. Each upload is a one-shot operation that `scope.release(op)` forgets once it ends. A timeout on any subscribed mutation (upload, finish and creation included) forces a reconnect (see the timeout comment in `socket.ts`); whether finish and creation should is an open question, as is moving settlement into `socket.ts` and making `subscribeMutation` / `retireTrackedMutation` private (today `BoardView` and `CardModal` hand them to `useAuthoredScope`).
