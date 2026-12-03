# 0123 — IPv6 clients are counted by their /64; an unchanged comment edit is not sent; a change renders only its card

## Status
Accepted — 2026-12-03; amends 0060, 0122.

## Context
The thirty-eighth audit found these defects.

- **One IPv6 machine could lock an account out.** The per-IP sign-in limit counted full addresses, and one connection has a whole /64 of them, so it never held and the per-account limit filled up.
- **Saving a comment edit with no change sent the old text**, undoing an edit its author had made on another device and marking the comment "(edited)".
- **Enter in a blank assignee or label search picked the first row**, reassigning the card.
- **Every board render re-rendered every card.** The drag sensors' options and each column's id list were new objects each time, which changes dnd-kit's contexts and passes `CardView`'s memo. 3,000 cards: 80 ms instead of 25 ms.
- Smaller items:
  - The archive's permanent-delete question lost the keyboard focus.
  - Cancel and Escape did nothing on a subtask that could not be sent.
  - An add that landed late closed the dialog on the next person's entry.
  - A pasted pull request URL was refused when the picked repo was one the App had lost.
  - "Create branch" blamed GitHub when the board was changing access.
  - Two messages named a "Reconnect" control that no longer exists.

## Decision
- `underIpLimit` keys an IPv6 address by its first four groups. IPv4 is keyed as before.
- A comment editor that has sent nothing closes without sending when its text is what it started from. Once it has sent a save, its first text is a change again.
- Enter picks an assignee or toggles a label only while something is typed.
- The sensors' options and a column's id list keep their identity while nothing in them changes. A browser test counts the cards a peer's change renders.
- An add dialog stays open when its add lands after someone else was typed or picked.
- A picked repo GitHub refuses counts as "not this repo" for a pasted URL, which is then tried with the repo it names. If that finds none, the refusal is the answer.
- A board's 503 to a development write is a `BoardRetryError`, as for its reads.

## Consequences
- People who share one /64 share the 30 sign-in attempts a minute, as people behind one IPv4 address do.
- A card still renders when its own column gains, loses or reorders cards.
