# 0130 — A manager seat survives a demotion; a board move never leaves one with an admin of the destination

## Status
Accepted — 2026-12-05; reverses the demotion clause of the manager-seat rule (a board move gives its mover a `board_members` row with `role='manager'`, tied to the workspace), which until now was recorded only in `docs/architecture/api.md`.

## Context
A demotion from workspace admin deleted every manager seat the demoted person held on that workspace's boards. It was there for one case: the board-move commit deletes every other manager seat but spares the mover's own, so an admin of the destination who already held a seat from an earlier move kept it beside the admin role, and the demotion was its only cleanup. It also took seats it was never meant to: plain member M of W2 moves a Private board into W2 and gets a seat; W2's admins promote M and later demote them; the demotion deleted the seat M earned as a member, and M got 403 on a board they had moved and managed before the promotion.

## Decision
- The board-move commit also deletes the mover's own manager seat when the mover is an admin of the destination. It already gave such a mover no seat, so no move creates or keeps a seat held by an admin of the board's workspace; the mover manages the board there through the role.
- A demotion deletes no manager seat. It still revokes the workspace's admin invite links (0080) and deletes the rows granted back to the target through someone they granted. A seat an admin holds was earned as a plain member before a promotion, and it survives the demotion as it would have without the promotion.
- A removal or leave still deletes the person's manager seats on the workspace's boards, and a move still deletes every other manager's seat.
- Migration 0038 deletes every manager seat held by an admin of the board's workspace: a seat an earlier move left with an admin, which only the old demotion delete removed, would now outlive the demotion. It cannot be told apart from a seat earned before a promotion, so both go, which is what that demotion would have done.

## Consequences
A promoted member who is demoted again keeps managing the boards they moved in as a member. An admin who moves a board into a workspace they administer loses their old seat at once, so they leave the board's member list (`boardMemberSql`) and its assignee choices on a Private board until someone adds them; the same goes for every admin the migration takes a seat from. A card on such a board that is assigned to them keeps its assignee, shown without a name or avatar until they are added back, and cannot be reassigned to them before that. A board move made by the previous Worker between the migration and the deploy can still leave a seat with an admin of the destination, which then survives a demotion; the window is narrow, so nothing is done about it. Rejected: keeping the demotion delete and recording which seats were earned as a member (a new column for one case). Rejected: downgrading the mover's seat to `member` instead of deleting it, which would keep a Private board open to them after a demotion.
