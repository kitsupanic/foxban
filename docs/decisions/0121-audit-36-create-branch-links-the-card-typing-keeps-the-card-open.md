# 0121 — "Create branch" links the branch itself and lifts an unlink; typing anywhere in a card answers the discard question

## Status
Accepted — 2026-12-03; amends 0020, 0064, 0119.

## Context
The thirty-sixth audit found these defects.

- **The discard question stayed up while a comment, reply or checklist item was typed.** After Back, posting the comment closed the card; a later Escape threw the comment away.
- **"Create branch" answered success for a branch that already exists, but the card never got it.** Only GitHub's `create` event linked it, and none comes. After an unlink, no event could link it again.
- **GitHub logins with an underscore (company-managed accounts) were refused** at sign-in and in pull request URLs.
- Smaller items:
  - Connect GitHub stayed locked when the trip to GitHub was stopped.
  - A held Enter opened the assignee or label picker and then picked its first row.
  - A board deletion that finished late closed another board's delete dialog.
  - The delete dialog showed a name's double space as one, so typing what it showed never matched.

## Decision
- The card dialog's root answers the discard question with "keep editing" on any input event. The question also goes when nothing is unsaved any more; a Back it held then goes through.
- The create-branch route writes the branch's tip to the card with `relink`, which deletes the card's unlink of that branch. Events never set it, so an unlink still holds against them.
- One login pattern, `GITHUB_LOGIN_RE` in `github.ts`, accepts underscores and any hyphens.

## Consequences
- Back, then typing more of a comment, keeps the card open after it is posted; the person presses Back again.
- The GitHub buttons unlock a moment before the browser leaves the page; a second click starts a new sign-in.
