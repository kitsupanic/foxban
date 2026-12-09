# 0006 — Fractional indexing for ordering

## Status

Accepted

## Context

Cards and columns need a stable sort order that survives concurrent drag-and-drop.

## Decision

String position keys via fractional indexing (`fractional-indexing` npm package). A move writes exactly one row. The one exception: dropping again and again into the same gap lengthens the key, so when a write leaves a key longer than 40 characters the board rewrites that column's cards (or the board's columns) with evenly spaced keys in the same transaction, in their existing order, and sends the new keys as a `positions.rebalanced` frame.

## Consequences

Moves are single-row updates; no write amplification, except a rare rebalance (about once per 230 drops into one gap) that keeps keys inside the wire's 64-character bound. Rejected: integer positions — every move would renumber siblings.
