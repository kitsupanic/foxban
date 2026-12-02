-- Who added this row with `board-member-add` (ADR 0115). NULL for a creator seat, a board-move seat and every row written
-- before this migration. A workspace removal or demotion of X follows it on X's rows to cut a loop of grants that leads
-- back to X (A adds B, B adds A). No foreign key, like `board_members.user_id`: the chain only needs the id, and a
-- granter whose row is gone simply ends the chain.
ALTER TABLE board_members ADD COLUMN granted_by TEXT;
