# 0110 — Invites and board moves are rate limited; the app cannot be framed; a still-linked subtask stays a subtask

## Status
Accepted — 2026-12-02; amends 0040, 0108.

## Context
The twenty-fifth audit found these problems.

- **Workspace invites had no limit.** Every user is the admin of their own Personal workspace, so a script could add invite rows without end. Each lives about 37 days, the prune removes 500 a minute and scans the table, and the invite list returns every row. 0108 limited `POST /workspaces` and `POST /boards` but missed this route.
- **Moving a board had no access-change limit.** Every other repeatable access change spends `underAccessChangeLimit`, because each one closes every socket on its boards. A manager in two workspaces could loop a board between them.
- **The SPA could be framed.** No `frame-ancestors` was sent, and a sibling subdomain is same-site, so the session cookie went into the frame and decoy buttons could sit over real actions.
- **A trailing slash in `APP_ORIGIN`** (`https://kb.example.com/`) made every GitHub URL start with `//`, which no Worker route matches.
- **Avatars could be 10 MiB**, though the web always sends a small WebP, and every viewer downloads them.
- **Unlinking a subtask promoted a child that another subtask link still nested.** Legacy boards can hold two identical parent→child rows; deleting one, or purging one of two parents of an archived child, typed the child `task` while it was still nested, which opened the one-level rule.
- **The GitHub login callback took its cookies before checking the state**, so a forged `?state=` wiped a sign-in in progress. 0108 fixed this for the link callback only.
- **A pasted URL of a renamed, quiet repo** was answered "not connected", because the stored name is stale until the next event.
- **A resumed backfill list could save its cursor one page back** when the budget ran out on the early page.

## Decision
- `POST /workspaces/:id/invites` spends the shared `create:<userId>` key (429).
- `POST /boards/:id/move-workspace` spends `underAccessChangeLimit` after the replay check; a replay is still answered free.
- `_headers` adds `frame-ancestors 'none'` to the CSP.
- `scripts/deploy.mjs` stores `new URL(value).origin` for `APP_ORIGIN` and `MCP_API_ORIGIN` and refuses a value that is not a full URL.
- `POST /me/avatar` accepts at most 1 MiB (0040 said 10 MB).
- A subtask child is promoted to `task` only when no `subtask` relation still targets it, on unlink and on purge, in the BoardDO and the web reducer alike.
- The login callback compares the state before it takes any flow cookie; a state that matches nothing clears nothing, as in 0108.
- A pasted URL whose repo name matches no connected repo falls back to the picked repo by id; the repo's live name, read by id, is compared with the URL before the pull request is read, so a URL of another repo is refused with `wrong_repository` (the 0107 check, moved earlier). With no repo picked it answers `repository_required` while any repo is connected; `repo_not_connected` stays for an instance with none.
- A drain that stops on a resumed list's early page saves the resume page itself.

## Consequences
- An admin creates at most 30 invites, boards and workspaces together per minute; a manager makes at most the access-change limit of board moves.
- foxban cannot be embedded in another site's page.
- A hand-uploaded avatar over 1 MiB is refused with 413.
- A pasted URL of an unconnected repo, with a repo picked, is refused as `wrong_repository` rather than `repo_not_connected`.
- A GIF or undecodable image is sent as is, so such an avatar over 1 MiB is refused.
