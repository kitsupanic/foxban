# 0004 — One Durable Object per board, board state in DO SQLite

## Status

Accepted

## Context

Real-time collaboration needs a single authority per board for ordering and broadcast.

## Decision

One Durable Object per board (`idFromName(boardId)`). Board state — columns, cards, ordering — lives in the DO's SQLite storage. D1 holds only global data: users and sessions, avatar leases and released emails, invites, workspaces and their members, board metadata and membership, agent credentials, the GitHub App config with its links, routes and backfill state, and bookkeeping (access changes, rate-limit counts, maintenance state).

## Consequences

The single-threaded DO serializes all mutations, so no conflict resolution is needed. All board mutations must go through the DO, never D1.
