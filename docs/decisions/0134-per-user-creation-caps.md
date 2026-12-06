# 0134 — One account's workspaces, boards and invite links are capped in total

## Status
Accepted — 2026-12-06; extends the shared `create:` rate limit.

## Context
Creating a workspace, a board or a workspace invite link was bounded only by the `create:<userId>` rate limit, 30 a minute. Workers Rate Limiting counts per Cloudflare location, so one account scripting creates from several locations gets several times that, every row is kept, and the Workers Free plan's 100,000 D1 row writes a day are spent in hours; past them every D1 query fails until midnight UTC (see 0129). The comment on `POST /boards` said the rate limit meant "a script cannot fill D1 with rows". It did not.

## Decision
- Each create's insert counts in its own `WHERE`, as the agent-credential insert does with its caps, so concurrent creates cannot pass a cap together. A refusal writes nothing and answers `409 { code, error }` in the workspace routes' style:
  - **Workspaces one user owns: 50** (`OWNED_WORKSPACE_CAP`, `workspace_limit`). Counted by `workspaces.owner_id`, which never changes; the first workspace made at signup is one of them. Deleting an empty workspace frees room. A group of people sharing an instance does not come near 50 per person.
  - **Boards one user has created: 500** (`CREATED_BOARD_CAP`, `board_limit`), across every workspace. Counted by `boards.owner_id`, the creator, which a move to another workspace keeps. Per creator, not per workspace: a per-workspace cap times 50 workspaces would still let one account make 25,000 boards. Deleting a board frees room. The e2e suite's worker identities create fewer than 200 each.
  - **Invite links of one workspace: 50 live, 200 stored** (`LIVE_WORKSPACE_INVITE_CAP`, `workspace_invite_limit`, revoke one first; `TOTAL_WORKSPACE_INVITE_CAP`, `workspace_invite_churn_limit`, which revoking does not clear). The total counts ended links the cron has not pruned yet (30 days after they end), so creating and revoking in a loop cannot grow the table. The total is checked first, as for credentials.
- A lost-response retry of `POST /boards` at the cap still gets its board: the insert never reaches the key's unique index there, so the refusal looks for the first try's row before answering `board_limit`.
- Migration 0039 indexes `workspaces(owner_id)` and `boards(owner_id)`, so the counts do not read the whole table on each create. Invite counts use the existing `workspace_invites_active` index.

## Consequences
What one account can keep is bounded: 50 workspaces, 500 boards, and 50 × 200 = 10,000 invite rows, these last gone 30 days after they end. Filling every cap costs a few tens of thousands of row writes once, not every day.

Not bounded: a create-and-delete loop. A deleted workspace or board frees its room, so a script that deletes what it creates still writes at the rate limit's pace. A board delete runs an access change under the access-change limit (`access:<userId>`); a workspace delete has none beyond the create it follows. A board keeps counting against its creator after they leave its workspace; an admin of that workspace can delete it.

Rejected: a cap per workspace for boards (does not bound an account). Rejected: counting with a read before the insert (concurrent creates pass it together). Rejected: a Durable Object or D1 counter of creates per day (one more write on every create, for a limit the totals already give).
