# 0018 — One instance GitHub App, key-linked development info, webhooks

## Status

Accepted

## Context

A self-hosted foxban (ADR 0017) needs GitHub for pictures, sign-in and repos. Making GitHub apps by hand and connecting one repo per board is the friction; a GitHub App itself is not.

## Decision

- **One GitHub App per instance, created by a button.** An Admin presses "Create GitHub App"; GitHub's app-manifest flow returns its id, private key, webhook secret and client id/secret. The App serves pictures, sign-in and repos. A linked GitHub id (`users.github_user_id`) is a sign-in credential, so linking needs the current password (an account with none links only into an empty slot), and an account with no password sets its first one only after a fresh GitHub approval of its own id. The secrets are stored in D1, encrypted with a key the deploy script generates once as a Worker secret; a Worker cannot write its own secrets, and a Cloudflare API token would give it the whole account.
- **Repos belong to the instance.** An Admin installs the App and picks repos. Boards don't own a repo. Any board member sees development info from any connected repo that mentions their task keys.
- **Linking by task key, then by PR id.** A task key in a branch name, PR title or PR body (case-insensitive, whole word, several keys allowed) links that PR or branch (a PR only when its head is in the connected repo itself: a fork's PR carries stranger-written text and is linked by hand) to the card's UUID the first time. After that the link follows the card through board-key edits and transfers, until someone unlinks it on the card. Manual linking stays for PRs that name no key. Board keys still have no aliases.
- **Webhooks, stored in the BoardDO.** GitHub pushes signed events to the Worker. Development info lives in the BoardDO: branches and PRs (repo, name or number, title, state, URL, updated time), plus each branch's latest commit. No full commit list. PR writes apply unless the stored `updated_at` is later than the event's (an equal one applies, since `updated_at` has one-second resolution and a same-second follow-up must win; a write that changes nothing is skipped). Branch events re-read the branch from GitHub, because they carry no timestamp. Nothing polls.
- **Realtime uses the card-scope hint (ADR 0015).** An accepted development-info write broadcasts the `github.invalidated` card-scope frame; the client answers with a read of the card's development info. A frame that carries development data itself would need `REALTIME_PROTOCOL_VERSION` to advance.
- **D1 routing tables, not card data.** `(repo id, PR number, board id)` and `(repo id, branch name, board id)` rows let a webhook for an already-linked PR or branch find its board, even after a board-key edit or a transfer. They hold no card content; the BoardDO maintains them on link, unlink, transfer and purge.
- **Backfill on connect:** open PRs, all branches, and PRs closed in the last 30 days that match a key.
- **Write-back:** create branch and create PR from a card, authored by `foxban[bot]` with "Opened by <name>" in the body. No stored user tokens. Automation such as "merged → Done" is out of scope.

## Consequences

Rejected: a personal access token per board, because it cannot receive webhooks and the button removes the setup pain. Rejected: user OAuth tokens with `repo` scope, which give a self-hosted Worker too much trust. Rejected: polling, which costs GitHub calls per viewer and cannot see PRs that never got a generated branch. Accepted: repo visibility is instance-wide rather than per board, D1 holds encrypted App secrets, and a PR that still names only an old key after a key edit stays unlinked until someone links it by hand.
