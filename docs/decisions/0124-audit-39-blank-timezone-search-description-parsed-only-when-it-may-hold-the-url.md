# 0124 — A blank timezone search picks nothing; a description is parsed only when it may hold the attachment's URL

## Status
Accepted — 2026-12-03; amends 0122, 0123.

## Context
The thirty-ninth audit found no security, data-loss or scale defect. It found these.

- **Enter in a blank timezone search picked "Automatic"**, and a Save after it cleared the stored timezone. 0123 fixed the same thing for assignees and labels; the timezone picker was missed.
- **Leaving an untouched checklist item could undo a peer's rename.** The "unchanged" check compared the trimmed draft with the stored text as it is, and stored text may carry outer spaces (an agent's, a transferred card's).
- **A due date in a year below 100 was shown in the 1900s**, because `new Date(99, …)` means 1999.
- **Typing in a description was slow after an attachment was deleted.** The check that skips the Markdown parse (0122) gave up on any `&` or `\`, such as a URL's query string, and a typed description is stripped once per deleted attachment on every key.
- **Opening a card with an old pull request link spent the member's GitHub limit** even when the link's repo is not connected, where no GitHub call is made.
- Smaller items:
  - The task-number counter had a fallback that could not run, and that would have handed out a used number if it had.
  - The upload anchor's offset math had no test.
  - Some exports had no importer, and the loopback hosts, `Identifier` and the 64-hex pattern were written more than once.

## Decision
- Enter picks a timezone only while something is typed.
- A checklist draft is compared with the stored text trimmed, as it would be sent.
- A due date's year is set with `setFullYear`.
- A description is parsed for an attachment's URL only when it holds the URL, a character reference, or a backslash before a punctuation character of that URL. This holds for removing references and for rewriting them on a transfer.
- A card's old links are looked up first. The member's GitHub limit is asked only when one of them is on a connected repo.
- `allocateTaskNumber` reads the counter and throws when it is missing.
- `SHA256_HEX` in `base64url.ts` is the one 64-hex pattern; `LOOPBACK_HOSTS` is exported from `auth.ts`.

## Consequences
- Escape in a checklist's add field still does nothing once the card has items or the field has text. The audit reported it as a defect, but two browser tests pin it (`card-compact-sections.spec.ts`, `card-layout.spec.ts`): the typed item is kept and the card stays open. It is left as it is.
- A description with a character reference (`&amp;`) or an escaped `/` or `-` is still parsed on each key after a delete. Only a bare `&` or an escape of another character is skipped.
- A board whose task-number counter is missing refuses new cards with an error instead of reusing a number. No live board is in that state (migration v12 writes the row; only deleting the board removes it).
