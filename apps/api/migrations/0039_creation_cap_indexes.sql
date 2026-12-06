-- The creation caps (ADR 0134) count a user's workspaces and boards in each create's insert
-- (`owner_id = ?`). Without these that count read the whole table on every create.
CREATE INDEX IF NOT EXISTS workspaces_owner ON workspaces(owner_id);
CREATE INDEX IF NOT EXISTS boards_owner ON boards(owner_id);
