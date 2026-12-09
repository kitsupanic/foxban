# 0016 — Authenticated agent MCP access

## Status

Accepted

## Context

External coding harnesses need bounded board/task discovery and safe progress mutations. Foxban already has one authoritative BoardDO per board, while D1 owns users, sessions, memberships, and board metadata. Browser mutation IDs are correlation IDs, not durable retry fences.

## Decision

Serve `/mcp` from the existing Worker with `@modelcontextprotocol/server` 2.0.0 and its Workers validator. Use stateless Streamable HTTP; add no Node runtime, OAuth provider, Durable Object binding, or transport session store.

D1 stores revocable SHA-256-digested agent credentials tied to a current user, explicit stable board IDs, explicit closed scopes, and a maximum 90-day expiry. Raw tokens are returned only once. Issuing one needs the current password (or, for an account with none, a fresh GitHub confirmation), and a password change, a first password or a GitHub disconnect revokes every credential of the user, so a stolen session cannot leave behind a sign-in that outlives the owner's password change; a sign-out does not, since a credential is meant to outlive the browser. Every tool call reloads the credential, user, scope, and current board access. Admin authority never widens credential scope.

BoardDO remains the sole card/column authority. MCP internal routes accept only strict typed reads or four narrow commands. MCP and WebSocket writes share mutation guards, transactional apply/activity behavior, and ordered live fan-out. Caller identity, timestamps, entity IDs, and positions are server-derived for MCP.

Every MCP mutation requires a UUID operation key. A BoardDO receipt keyed by credential and operation key binds actor, operation, and canonical input hash in the same SQLite transaction as the mutation, activity, and committed result. Exact retries return the original result without mutation or broadcast. The board's lifecycle alarm deletes receipts 24 hours after they are stored (`MCP_RECEIPT_RETENTION_MS`), and board deletion clears the rest: a day covers any retry of an ambiguous failure, and a later retry is a new operation. A write receipt stores the committed task record, with its description only when that is at most 2,000 characters; an exact retry of one without it reads the card's current description, or answers `task_gone_after_commit` if the card has left the board. Authorization is still rechecked before receipt access.

`/mcp` counts every authenticated request, reads included, against its credential (`mcp:<credentialId>`, 100 a minute per Cloudflare location) and answers `429` past it.

## Consequences

- Browser clients converge immediately with MCP writes without a second board-data path.
- Revocation, expiry, user deletion, or membership removal affects the next tool call.
- Receipt storage is bounded by the 24-hour retention and the description cap; kept for the board's lifetime with full records, a looping agent could fill the BoardDO's SQLite store within a day.
- A new credential is a new retry namespace. An uncertain operation must not be transplanted blindly.
- Configured Bearer tokens support compatible clients but are not interoperable MCP OAuth.
- Movement and assignment remain last-write-wins collaboration signals, not exclusive claims.
