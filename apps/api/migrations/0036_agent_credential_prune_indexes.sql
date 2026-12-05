-- The minute cron deletes credentials revoked or expired past the retention window (`pruneAgentCredentials`,
-- `revoked_at < ? OR expires_at < ?`). Without these it read the whole table every minute; with one index per column
-- SQLite answers the OR as two index range searches.
CREATE INDEX IF NOT EXISTS agent_credentials_revoked ON agent_credentials(revoked_at);
CREATE INDEX IF NOT EXISTS agent_credentials_expires ON agent_credentials(expires_at);
