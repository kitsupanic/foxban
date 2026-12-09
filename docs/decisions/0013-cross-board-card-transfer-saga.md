# 0013 — Cross-board card transfer via Worker saga

## Status

Accepted

## Context

Each board is an isolated Durable Object holding all its state in SQLite, and attachment blobs live in R2 under the board's id. Users need to move a card to another board with its owned content (checklists, comments, activity, attachments, labels, assignee), while relations cannot cross a board boundary.

## Decision

1. **Worker saga, not a socket mutation.** `POST /boards/:id/cards/:cardId/transfer`, checked for membership of both boards, is coordinated by the Worker across the source BoardDO, the destination BoardDO and R2, under an idempotent client-supplied `transferId` (1–64 characters). Each operation is recorded in `card_transfer_operations`; reusing a finalized or aborted `transferId` is refused, and every terminal refusal carries the stable `code: "transfer_terminal"`, so clients never classify by error text.
2. **Source write fence.** Prepare locks the card and its child rows (`card_transfer_locks`) until the operation is terminal (`finalized` or `aborted`). The lock never expires on its own: `expires_at` only schedules alarm recovery, which finalizes if the destination committed and unlocks only on a confirmed abort. A release must name the destination on the lock, otherwise the lock is kept.
3. **Identity.** The card keeps its UUID, so owned rows need no rewrite, and takes the destination's next task number, appended at the destination column's tail. A card linked to an active card cannot move (409); links must be removed first. The assignee is kept only if they are a member of the destination board; labels reuse a destination label with the exact same name and colour, or create one.
4. **Blobs.** Attachments are copied to transfer-scoped keys `${destinationBoardId}/${transferId}/${attachmentId}` under destination staging leases. Compensation writes an abort receipt (`task_number = -1`) at the destination first, which fences any delayed import, and deletes nothing in R2 itself: the destination's durable collector removes uncommitted copies, so one transfer can never delete another's blobs.
5. **Two-phase commit.** Import checks for an existing receipt (keyed by `transfer_id`, so a card can travel between the same boards again) and validates every lease before any write, rolling back whole on a conflict. The source card is deleted only after the destination commits; a failed finalize answers "transfer needs retry", and a retry reuses the receipt without importing twice. Source sockets get `archive.purged` for the card, the destination's `card.imported`; a replay sends nothing.
6. **Board deletion** keeps the destination receipts and the deleted board's identity, so a committed move is never later mistaken for an abort.

## Consequences

A transfer is a move, not a copy: the card leaves the source completely. An unreachable destination keeps the source fenced until its state is known. Rejected: receipts keyed by `(source board, card)` (they blocked moving a card back), TTL unlocking (it let a delayed retry delete edits made after expiry), and foreground R2 deletion during compensation (it raced later transfers). The full lifecycle is in docs/architecture/api.md and board-do.md.
