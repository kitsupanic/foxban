# 0007 — Last-write-wins over CRDTs

## Status

Accepted

## Context

A small team of always-online users editing the same board; conflicts are rare and low-stakes.

## Decision

Last-write-wins, enforced naturally by the single-threaded DO applying mutations in arrival order.

## Consequences

No merge logic, no sync engine. Rejected: offline mode / CRDTs — unjustified complexity for a small, always-online team.
