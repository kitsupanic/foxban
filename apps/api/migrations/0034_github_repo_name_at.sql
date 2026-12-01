-- GitHub's `repository.updated_at` (an ISO 8601 string) behind the stored `full_name`. A rename moves it forward, so a
-- late or redelivered webhook carrying an older value cannot write a renamed repo's old name back.
-- NULL when the source gave none: the next event's name is taken.
ALTER TABLE github_repos ADD COLUMN name_at TEXT;
