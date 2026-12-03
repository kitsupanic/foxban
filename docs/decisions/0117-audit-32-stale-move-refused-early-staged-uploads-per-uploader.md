# 0117 — A stale board move is refused before it starts; staged uploads count per uploader; a transfer checks the destination's bounds before copying

## Status
Accepted — 2026-12-03; amends 0035, 0041, 0090, 0106, 0115, 0116.

## Context
The thirty-second audit found these defects.

- **A board move with a stale version disrupted the board before it was refused.** The route compared only the destination with the board's workspace. The `expectedWorkspaceId` / `expectedAccessVersion` check ran at commit, after the prepare had closed every board socket (4010) and fenced every outbound transfer. A move dialog left open while someone added a member kicked everyone off and failed a running transfer, then answered 409.
- **A reply could lose a pasted image.** `uploadReplyImage` did not refuse a second upload, and its `finally` cleared the uploading flag while the other upload still ran. After the reply editor remounted (History tab, full screen), two uploads could run; the first finishing enabled Reply, and the second's embed was dropped by the now read-only editor.
- **"Retry unsent save" skipped the ADR 0035 guard.** `save()` waits while an attachment deletion is in flight; `retry()` did not, so a retried description could write back the embed the deletion had just stripped.
- **A signup invite told admin accounts apart.** A taken listed-admin address answered 403 even with a valid invite, while any other taken address answered 409 `email already registered`. Neither spent the invite, so one invite holder could learn which known addresses are admins, which ADR 0106 meant to hide.
- **One member's unused uploads could block a board.** ADR 0116's stage check counted every user's live staged leases (1 hour each). At 30 a minute, one member (or a looping client) held ~1,800 leases, and every other member's upload got 409 on a board holding 200 or more attachments.
- **Opening a card with an old (ADR 0041) pull-request link called GitHub every time.** The adoption minted a token and read GitHub on each open, retried on failure, with no rate limit, so card opens spent installation quota while GitHub was refusing.
- **A transfer copied every attachment before learning the destination was full.** The destination's size bounds were checked only at import, after up to 1 GiB had been copied in R2; each retry copied again.
- Smaller items:
  - A retried comment edit with the same body logged a second `comment.edited` activity.
  - The client still carried a branch for a second snapshot on one socket (`rebaseOnSnapshot`), which the board no longer sends.
  - The transfer bundle and the MCP `get_task` read repeated the snapshot's card and checklist selects by hand; two web paths repeated `appendImageEmbed` with different blank-draft handling.
  - `docs/mcp.md` said a password-less account is not asked anything before issuing a credential; it must confirm with GitHub once per credential.

## Decision
- The move route answers `409 stale board context` when the board's workspace or access version differs from the request's, before `runAccessChange`. Retries are still answered from the journal first. The commit checks again.
- `uploadReplyImage` throws "An image is still uploading. Paste again when it finishes." while one is running, as the composer and edit lanes do. `retry()` and the Retry button wait while an attachment deletion is pending.
- A taken or released listed-admin address with an invite hashes the password and only reads whether the invite is spendable (`SPENDABLE_INVITE`, the claim's own conditions): spendable answers 409 `email already registered`, otherwise 403. The invite is never claimed. This matches what any taken address answers in each case.
- `attachment_cleanup.staged_by` (DO schema v38) records who staged a lease. The stage check counts committed attachments plus the caller's own live leases only. Older leases have no uploader and are not counted.
- Card development reads adopt old links only when the reader's `github:<userId>` limit passes; otherwise they answer the stored links and adoption waits for a later read.
- The import's bound checks live in `transferBoundRefusal`. A transfer asks the destination (`transfer check`) after prepare and before staging; a 409 compensates as the deleted-column refusal does, with nothing copied. Any other answer falls through to the import's own check.
- `comment.update` with an unchanged body logs nothing. Every snapshot settles as the first did; `rebaseOnSnapshot` is removed. The bundle and MCP reads use `ACTIVE_CARD_SELECT`, `CHECKLIST_SELECT` and `withDone`; `appendImageEmbed` treats a blank draft as empty and is the only copy.

## Consequences
- A manager with a stale move dialog gets 409 at once and reloads; nothing on the board is disturbed.
- Several members staging at once on a nearly full board can briefly over-stage; `attachment.create` still enforces the hard bound.
- The bound check before staging is advisory: a destination changed between the check and the import is still refused by the import.
- Adoption of old links on a card may wait past one open while the reader is rate limited.

Rejected: closing sockets only after the commit check (the prepare must fence before it can commit); a per-board cap on staged leases (one member still fills it).
