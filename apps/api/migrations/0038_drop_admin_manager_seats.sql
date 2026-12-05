-- ADR 0130: a demotion no longer deletes manager seats, so a board move no longer leaves one with an admin of the
-- destination. A seat an earlier move left that way was cleaned up only by that demotion, and would now outlive it.
-- Delete every manager seat held by an admin of the board's workspace: they manage the board through the role.
DELETE FROM board_members
 WHERE role='manager'
   AND EXISTS(SELECT 1 FROM boards b
               JOIN workspace_members wm ON wm.workspace_id=b.workspace_id AND wm.user_id=board_members.user_id AND wm.role='admin'
              WHERE b.id=board_members.board_id);
