# 0126 — A workflow column's delete is explained, not sent; a restore defaults to the card's own column; stored agent credentials are capped

## Status
Accepted — 2026-12-03; amends 0034, 0067, 0090, 0098.

## Context
The forty-first audit found no security, data-loss or scale defect at the expected load. It found these.

- **Deleting a chosen starting or completed column failed with no message.** The board refuses that delete (0067), the dialog had already closed, and a refusal of an instant mutation is only logged.
- **Restore from Archived cards defaulted to the first column**, though the row says "From Done". A one-click restore moved the card and reopened a finished subtask (0057).
- **Disconnecting GitHub or changing the password revoked every MCP token** (0090), and the success message did not say so.
- **Deleting a reply could remove a thread the board keeps.** The client dropped a deleted root when no reply was left among the loaded comments; the board counts every reply, and a card loads 100 comments at a time.
- **An unclosed quote in `.env.deploy` took every later line into the value.** The origin error then printed the value, which could hold the Cloudflare token below it.
- **Ended agent credentials had no per-user bound.** Only live ones were capped (0098); revoked rows stay 30 days and a revoke is not rate limited.

## Decision
- The delete dialog of a column that the board's chosen workflow names says which role it holds and where to replace it, and its Delete button is disabled. The board's refusal stays as the guard.
- A restore defaults to the card's own column when it still exists, then to the first column. A pick still wins.
- The password and disconnect messages name the signed-out sessions and the revoked MCP tokens.
- The client removes a deleted root with its last reply only when the card's loaded active comments are not fewer than the board's count for it. Replies are never tombstones, so a lower number means an unloaded page may hold a reply.
- `parseEnvFile` throws on a quote that never closes, naming the key. A next line that starts a setting (`NAME=value`) ends the search, so a later value's quote does not close it. The origin error no longer prints the value.
- One user stores at most 200 agent credentials, ended ones included. The count is in the insert statement, beside the live cap. Past it the answer is 409 `AGENT_CREDENTIAL_CHURN_LIMIT`, checked before the live cap because a revoke frees no room.
- `formatRelativeTime` and `formatMemberTime` are no longer exported (0099).

## Consequences
- A role chosen by a peer between opening the dialog and confirming still gives the silent refusal. The column comes back.
- A kept tombstone whose replies all sit on unloaded pages is older than the loaded pages; a reread drops it until those pages load, as a fresh read would.
- A multi-line quoted value cannot hold a line that starts like `NAME=value` in capitals; a PEM key never does. A setting named in lower case after an unclosed quote is still swallowed.
- A user who ends 200 credentials within 30 days cannot issue another until the oldest is pruned.
