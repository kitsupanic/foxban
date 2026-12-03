# 0125 — Workflow settings stay open while a save is unsettled; a copied invitation link says its result

## Status
Accepted — 2026-12-03; amends 0118, 0124.

## Context
The fortieth audit found no security, data-loss or scale defect. It found these.

- **Workflow settings could be closed while the save was unsettled.** Closing discards the save, so a refusal (0118) rolled the roles back with no message. The creation dialogs lock dismissal while pending; this dialog was missed.
- **A workspace invitation's "Copy link" showed nothing**, also when the browser refused the copy. The link is shown once.
- **An agent's `list_tasks` query could grow past 200 characters when lowercased** (`İ` becomes two units). The board refused it, and the answer told the agent to retry.
- **A GitHub reauthorization approved after its state ran out went to Profile with `error`**, also when the MCP page started it, which shows only `reauth-error`.
- The snapshot settle loop skipped mutations "still pending", but a snapshot clears them first.

## Decision
- While a workflow save is pending or uncertain, Escape, the backdrop, the X and Cancel do nothing, and an uncertain save says "Checking whether the change was saved…".
- "Copy link" shows "Link copied." or "Could not copy. Select the link and copy it manually."
- The lowercased `list_tasks` query is cut to 200 characters.
- The statement that spends an expired state returns its purpose. A late reauthorization answers `reauth-error` on the page that started it; a late link stays `error` on Profile.
- `Reconciler.isPending` and its one call are removed.

## Consequences
- A workflow dialog whose save stays uncertain cannot be closed until the board reconnects, as with the creation dialogs.
- A query cut at 200 may lose its last character. It then matches at least the tasks the full query would.
