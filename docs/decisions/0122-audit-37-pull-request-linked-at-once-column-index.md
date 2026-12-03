# 0122 — "Create pull request" links the pull request itself; a URL of any connected repo links; a column's cards are indexed

## Status
Accepted — 2026-12-03; amends 0064, 0110, 0113, 0121.

## Context
The thirty-seventh audit found these defects.

- **The workspace's "Add member" could add the previous person.** For 400 ms after a new address was typed, the selection was still the old one's, and Enter added them.
- **"Create pull request" answered success for one that already exists, but the card might never get it.** It sends no `opened` event, and after an unlink no event links it. 0121 fixed this for branches only.
- **A pasted URL of a second connected repo was refused**, though the form says it works: the form always sends the repo its list shows.
- **Deleting an attachment parsed the card's whole description** on the board and in every open tab, even when the text did not hold the URL: 0.4 s for a 1,000-row table, 5 s for a 13,000-row one.
- **Discarding one draft on a card a peer had archived dropped them all**, since the dialog stays open only while it is dirty (0113).
- **Escape on a label's delete question closed the card**: the question replaced the focused button.
- Smaller items:
  - A GitHub secret typed while another was saving was cleared unsent.
  - Retry on a card's comments cancelled the read an unsettled comment waits for.
  - A held Enter selected a person and added them.
  - Back pressed twice on an unsaved card left the history one step off after "Keep editing".
  - An MCP move or create read every active card on the board.
  - Three dialogs ignored Escape, and the update prompt did not give focus back.

## Decision
- The create-pull-request route links the pull request to the card, new or existing, from the answer GitHub already gave, as a manual link does. That lifts the card's unlink of it.
- A pasted URL that is not of the picked repo is tried once more with the connected repo that has its name. The live-name check (0107) applies to both.
- `removeAttachmentReferences` returns a text that cannot hold the URL unparsed, as `rewriteAttachmentUrls` does (0119).
- Schema v39 adds the partial index `cards_column_position` on active cards (column, position, id).
- The workspace lookup counts only while the searched address is the typed one.
- `subtask_done` is no longer written when a card is created: it is only read on archived cards, and archiving sets it.

## Consequences
- A description that does hold the URL, an `&` or a `\` is still parsed when an attachment is deleted.
- Each card insert, move and archive writes one more index row.
