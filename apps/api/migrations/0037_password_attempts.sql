-- ADR 0129: password checks per account, counted in D1 so the cap holds across every Cloudflare location (the
-- `ACCOUNT_RATE_LIMITER` binding counts per location). One fixed window a row: when it began and how many checks were
-- attempted in it, each counted before its check. Keyed by the SHA-256 of the normalised address, so no string a client
-- sends is stored, and an address with no account counts like any other. The cron deletes rows whose window is over
-- (`pruneLoginFailures`). No index on `window_start`: every row but the last minute's is over, so the prune finds its
-- batch at once, and each attempt writes one row instead of two.
CREATE TABLE IF NOT EXISTS password_attempts (
  key_hash TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL
) WITHOUT ROWID;
