# 0120 — Board and workspace edits send only changed fields; a pull request opens from the branch the card links; MCP schemas are converted once

## Status
Accepted — 2026-12-03; amends 0064, 0103, 0112.

## Context
The thirty-fifth audit found these defects.

- **A settings save undid a peer's rename.** The board and workspace forms sent every field, so a colour change could bring back an old board key.
- **"Create pull request" could not use a branch people named themselves**, nor the branch of a card moved from another board: the route only looked for the task-key name.
- **A cold MCP `tools/list` took about 12 ms of CPU**, against the free plan's 10 ms: the SDK converts all 13 tools' schemas again for each request.
- **A held Escape discarded unsaved text**: the repeats raised the discard question and answered it.
- Smaller items:
  - Enter in a blank "Link a card" box linked the board's first card.
  - A sent reply refused because its thread was deleted left a failure nobody could see or clear.
  - The join page called a link dead on any refusal.
  - A live reply to a comment not loaded yet was counted but not shown.
  - GitHub's permanent refusal of a branch name was reported as transient.
  - 429 on sign-in and signup, and a refused board deletion, had no message of their own.
  - Cancelling a comment that failed offline kept its error.

## Decision
- `PATCH /boards/:id` takes any subset of its fields and answers with the row as written. Both forms send only what differs from what they opened with.
- The pull request's head is the task branch when the card links it, else the latest branch the card links in that repo, else the task branch.
- `mcp.ts` keeps each tool schema's JSON Schema per isolate, filled while the module loads.
- A pending reply whose thread is gone waits for its answer; a refusal then turns its text into the orphaned reply.

## Consequences
- Two people editing the same field at once still resolve to the last save.
- The Worker's startup does the MCP conversion even for requests that never use MCP.
