# 0133 — A reply is stamped strictly after the comment it answers

## Status
Accepted — 2026-12-06; extends 0077.

## Context
0077 holds a comment's client-supplied `createdAt` to within 10 minutes of the board's clock, so two members whose clocks differ by a few minutes can stamp a reply earlier than its parent. Comment pages run in `(createdAt, id)` order, and the web reducer's reply delete (`apply-mutation.ts`) relies on a reply sorting after its parent: it treats a parent at or after the loaded edge as having all its replies loaded. With a reply sorted before its parent, deleting a tombstoned root's last loaded reply on a paged card (more than 100 comments) could drop the root locally while the server keeps it for an unloaded reply.

## Decision
- `comment.create` refuses a reply whose `createdAt` is less than or equal to its parent's `created_at` ("Reply must be newer than the comment it answers. Check your device clock."). Equal is refused too: the order breaks a tie by id, and a random reply id may sort before the parent's. The check sits beside the "Reply target is unavailable." check in `board-mutations.ts`; the demo's copy of the rules keeps it too, held by the parity table.
- The web client stamps a reply `max(now, parent.createdAt + 1)`, so an honest client behind its parent's clock never meets the refusal. The raised stamp passes 0077's check whenever the client's own clock would: the parent was within 10 minutes of the board's clock when it was accepted, and the board's clock has moved on since (by at least 1 ms), so `parent.createdAt + 1` is at most 10 minutes ahead of it.
- MCP creates only top-level comments, stamped with the board's clock, so it is unaffected. A card transfer copies comments with their original stamps, which already hold the rule.

## Consequences
Replies stored before this change may still sort before their parent; the reducer's edge case remains for them. Rejected: the server rewriting the stamp, for the reason 0077 gives (peers get the frame verbatim).
