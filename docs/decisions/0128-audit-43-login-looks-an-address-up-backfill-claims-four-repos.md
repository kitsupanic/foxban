# 0128 — Login looks an address up without judging it; a backfill drain claims four repos; a proxy shares one sign-in limit

## Status
Accepted — 2026-12-04; amends 0065, 0064, 0127.

## Context
The forty-third audit read the repo by area. The board, transfer and access-change code had nothing to fix. It found these.

- **A GitHub-made account could be locked out.** GitHub signup keeps GitHub's verified address, checked only for length. Login ran the signup form's format check (`z.email()`), which refuses `first~last@example.com` and a punycode domain. Such an account set a password and could not sign in with it; a later password change drops the GitHub link (0104), and then nothing signed it in.
- **A backfill drain could pass the free plan's 50 D1 queries per invocation** (0127 left this). Its budgets count subrequests, GitHub calls, bytes and time. Eight small repos fit the GitHub-call budget and cost about 57 queries. The D1 error was not read as a spent budget, so one repo was charged a failed attempt.
- **Behind a proxy on another host, every client is one sign-in client.** `CF-Connecting-IP` is then the proxy's address, so 31 login requests a minute from anyone close sign-in for the instance. `docs/mcp.md` describes that setup and did not say so.
- **The live half of the presence rule had no test for a Private board.** `VIEWERS_OF_SUBJECTS_SQL` mirrors `VISIBLE_TO_VIEWERS_SQL` (0086); only the snapshot query was tested there.
- **The GitHub App callback answered JSON 401** when the Admin's session ended while they were on GitHub. GitHub had made the App; foxban stored nothing.
- The transfer dialog named only the title and description for any unsaved draft. The comment order was written three times on the client, twice with `localeCompare`. The card front's video flag skipped a link spelled with percent-encoding or a character reference. `finishMessage` rebuilt a column's cards by hand.

## Decision
- Login trims, lowercases and bounds the address, and checks no format: it is only looked up. Signup and an email change keep `EmailSchema`.
- A drain claims at most four repos (`REPOS_PER_DRAIN`). A repo costs up to 9 D1 queries, so four and the App read are 37.
- The proxy's shared limit is documented where the proxy is. No trusted-proxy setting is added: the supported fix is a domain on Cloudflare.
- `VIEWERS_OF_SUBJECTS_SQL` is exported, and a test asserts its pairs equal the snapshot query's over the same fixtures.
- The callback reads the session itself. No session redirects to the admin page with `?githubApp=error` and keeps the state cookie, so the same URL finishes the setup after signing in, within the cookie's hour. A signed-in non-Admin still gets 403.
- The dialog says "Save or discard this card's unsaved drafts before transferring." `compareComments` in `comment-pages.ts` is the client's one copy of the comment order. The video hint also matches a character reference or a percent-encoded byte. `finishMessage` calls `columnCards`.

## Consequences
- A queue of many repos drains four every two minutes.
- Login accepts any string up to 254 characters as an address; one that matches no account gets the same generic 401 as before.
- A description with a character reference or `%xx` and no video is parsed once for the flag, then cached like any other.
- Two same-millisecond comments whose ids differ only in case now show in the server's order.
