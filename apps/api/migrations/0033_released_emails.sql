-- An address an email change moved off is remembered, so an `ADMIN_EMAILS` entry nobody removed after an Admin
-- changed address cannot be claimed by a stranger's no-invite signup (the admin branch refuses it).
CREATE TABLE IF NOT EXISTS released_emails (
  email TEXT PRIMARY KEY,
  released_at INTEGER NOT NULL
);
-- When the account's current address was set. NULL until its first change: readers fall back to `created_at`.
-- The add-member pickers show it, since an address is changed without verification.
ALTER TABLE users ADD COLUMN email_changed_at INTEGER;
