# 0111 — A taken admin signup costs the same; the App manifest callback keeps its state; a retried create is a plain refusal

## Status
Accepted — 2026-12-02; amends 0064, 0104, 0106.

## Context
The twenty-sixth audit found these problems.

- **A signup with an invite for a taken listed admin address answered faster.** It hashed the password and refused, while a bad invite for any other address hashed and also ran the invite batch, one D1 round trip more. The timing said which listed admins have accounts, which 0106 meant to hide.
- **The GitHub App manifest callback took its state cookie before comparing it.** A forged `?state=` wiped an Admin's App setup in progress. 0108 and 0110 fixed this for the GitHub link and login callbacks only.
- **`verifyUserPassword` caught everything.** A D1 failure while reading the hash answered `401 invalid credentials`, as a wrong password does, and the caller had already spent a per-account try on it.
- **The backfill had its own copy of `readLiveRepo`** (read the repo by id, save a changed name).
- **`get_task` built a summary for every subtask** (two queries each), sorted them again though `cardFamily` already returns them in (position, id) order, and only then applied the cursor and cut the page.
- **A retried create threw SQLite's text at the client.** The mutation gate's comments said `apply` answers a retry of a create that landed, but only `subtask.create` does; `card.create`, `column.create`, `checklist.create`, `label.create`, `label.assign`, `attachment.create` and `comment.create` failed on the taken id, and "UNIQUE constraint failed: cards.id: SQLITE_CONSTRAINT" reached the socket as the error frame.
- **Stale comments.** A workspace invite's lifetime was said to differ from a signup invite's (`INVITE_TTL_MS`), but both are seven days. `requireAdmin` was said to gate the invite routes; it also gates `/github-app*` and `/workspaces/all`.
- **`readBoundedBody` lived in `agent-credentials.ts`**, which does not use it; the avatar upload, MCP and the GitHub webhook imported it from there.
- **Every client reconnected at the same instant after a deploy.** The board and presence sockets retried after fixed delays, so each one asked for a snapshot together.
- **Text that is blank only after control characters are stripped** was sent stripped, so the server stored an empty title or name instead of refusing it.
- **The board filtered every card three times per column** on each render.

## Decision
- In the taken admin refusal, a signup that carries an invite hashes the password and runs `createUserWithInvite` with the empty token. Its hash is no invite's, so the batch claims nothing and inserts nothing, and the refusal costs what a bad invite's does.
- The manifest callback reads the state cookie, compares it, and takes (clears) it only once the state matches.
- `verifyUserPassword` lets a D1 error propagate (500 through `onError`); `verifyPassword` already never throws, so there is no `try`.
- The backfill calls `readLiveRepo`, reserving two operations (a read and a possible rename) and counting one or two.
- `get_task` reads the children's positions in one query, skips those at or before the cursor in `cardFamily`'s order, and builds summaries for at most one more than the page, the extra one saying whether there is a next page. No re-sort.
- Where the board socket turns a failed write into an error frame, a `UNIQUE constraint failed` error becomes "That item already exists."; other errors are unchanged. The gate's comments say what happens.
- Workspace invites use `INVITE_TTL_MS`; the `requireAdmin` comment names what it gates.
- `readBoundedBody` moves to the leaf module `bounded-body.ts`.
- The web socket and presence reconnect delays are multiplied by a random factor between 0.5 and 1.5.
- The web sends a title, name, text or body that strips to blank unstripped, so the server's own check refuses it; a description may be empty and is still stripped.
- The board groups cards by column once per render.

## Consequences
- A failed D1 read during a password check answers 500, not 401; it still spends the per-account try taken before it.
- A retried create's error frame no longer names the table; a client that matched on SQLite's text sees the plain message.
- A `get_task` with many subtasks costs the page's summaries, not all of them.
- After a deploy, reconnects and snapshot requests spread over each retry delay's 0.5x–1.5x window instead of arriving at one instant.
