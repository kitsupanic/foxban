-- Migration number: 0001 	 2026-12-07T00:00:00.000Z
-- The whole D1 schema as foxban uses it now. New schema changes add
-- numbered files after this one. Card and column data never live here: they are
-- in each board's BoardDO. What D1 holds is accounts, workspaces, board access
-- and pointers.

-- ---------------------------------------------------------------------------
-- Accounts
-- ---------------------------------------------------------------------------

-- `password_hash` is the marker `*` for an account made by GitHub signup that has
-- no password yet. `github_user_id` is a sign-in credential: unique, so one GitHub
-- account links to one foxban account (NULLs are distinct). `email_changed_at` is
-- NULL until the first email change; readers fall back to `created_at`.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  github_login TEXT,
  timezone TEXT,
  avatar_version TEXT,
  github_user_id INTEGER,
  email_changed_at INTEGER
);
CREATE UNIQUE INDEX users_github_user_id ON users (github_user_id);

-- `id` is the SHA-256 of the session cookie, never the cookie itself. The
-- `github_link_*` columns hold a hash of a link or reauth flow's OAuth state, its
-- expiry and its purpose ('link' | 'reauth'); the callback spends it once. A reauth
-- GitHub approved leaves `github_reauth_until`, which a password-less account
-- needs, once, to set its first password.
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  github_link_state_hash TEXT,
  github_link_expires_at INTEGER,
  github_link_purpose TEXT,
  github_reauth_until INTEGER
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);

-- Single-use signup invites, minted by an Admin. `token_hash` is the SHA-256 of
-- the token. `used_at IS NULL` is the "still spendable" predicate, so spending is
-- one conditional UPDATE. The partial index serves the cron's prune of unused ones.
CREATE TABLE invites (
  token_hash TEXT PRIMARY KEY,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  used_by TEXT,
  used_at INTEGER
);
CREATE INDEX invites_unused_created ON invites(created_at) WHERE used_at IS NULL;

-- An address an email change moved off, so an `ADMIN_EMAILS` entry nobody removed
-- after an Admin changed address cannot be claimed by a stranger's signup.
CREATE TABLE released_emails (
  email TEXT PRIMARY KEY,
  released_at INTEGER NOT NULL
);

-- Password checks per account, counted in D1 so the cap holds in every Cloudflare
-- location. Keyed by the SHA-256 of the normalised address; one fixed window a row.
-- The cron deletes rows whose window is over.
CREATE TABLE password_attempts (
  key_hash TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL
) WITHOUT ROWID;

-- A short lease on an avatar version while its R2 object is being written.
CREATE TABLE avatar_leases (
  user_id TEXT NOT NULL,
  version TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, version)
);

-- ---------------------------------------------------------------------------
-- Workspaces (ADR 0019)
-- ---------------------------------------------------------------------------

-- `owner_id` is the creator; the creation cap counts by it.
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 40 AND name = trim(name)),
  owner_id TEXT NOT NULL,
  default_board_access TEXT NOT NULL DEFAULT 'workspace' CHECK(default_board_access IN ('workspace','restricted')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX workspaces_owner ON workspaces(owner_id);

CREATE TABLE workspace_members (
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','member')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(workspace_id,user_id)
);
CREATE INDEX workspace_members_user ON workspace_members(user_id,workspace_id);

CREATE TABLE workspace_invites (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('member','admin')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX workspace_invites_active ON workspace_invites(workspace_id,revoked_at,expires_at);
CREATE INDEX workspace_invites_expires ON workspace_invites(expires_at);
CREATE INDEX workspace_invites_revoked ON workspace_invites(revoked_at);

-- Signup creates the account's first workspace, an ordinary one named
-- "<name>'s workspace", with the new account as its admin. The name must fit
-- workspaces.name (1-40 characters, no edge spaces): 28 characters of the account
-- name plus the 12-character suffix.
CREATE TRIGGER users_create_personal_workspace
AFTER INSERT ON users
BEGIN
  INSERT INTO workspaces(id,name,owner_id,default_board_access,created_at,updated_at)
  VALUES('personal_' || NEW.id,trim(substr(trim(NEW.name),1,28)) || '''s workspace',NEW.id,'restricted',NEW.created_at,NEW.created_at);
  INSERT INTO workspace_members(workspace_id,user_id,role,created_at,updated_at)
  VALUES('personal_' || NEW.id,NEW.id,'admin',NEW.created_at,NEW.created_at);
END;

-- A workspace always keeps at least one admin. Raised inside the statement, so two
-- admins demoting each other at once cannot both pass: the one the database runs
-- second finds no other admin left. A workspace that is itself gone has no one to
-- protect, which lets a workspace deletion remove its members.
CREATE TRIGGER workspace_keeps_an_admin_update
BEFORE UPDATE OF role,workspace_id ON workspace_members
WHEN OLD.role='admin' AND (NEW.role<>'admin' OR NEW.workspace_id<>OLD.workspace_id)
BEGIN
  SELECT RAISE(ABORT,'a workspace must keep at least one admin')
    WHERE NOT EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=OLD.workspace_id AND user_id<>OLD.user_id AND role='admin');
END;
CREATE TRIGGER workspace_keeps_an_admin_delete
BEFORE DELETE ON workspace_members
WHEN OLD.role='admin' AND EXISTS(SELECT 1 FROM workspaces WHERE id=OLD.workspace_id)
BEGIN
  SELECT RAISE(ABORT,'a workspace must keep at least one admin')
    WHERE NOT EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=OLD.workspace_id AND user_id<>OLD.user_id AND role='admin');
END;

-- ---------------------------------------------------------------------------
-- Boards: identity, placement and access only. Cards and columns live in the BoardDO.
-- ---------------------------------------------------------------------------

-- `board_key` is the task-key prefix. `access_version` and
-- `pending_access_operation_id` are the access-change fence.
CREATE TABLE boards (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  board_key TEXT,
  icon TEXT NOT NULL DEFAULT 'square-kanban'
    CHECK (icon IN ('square-kanban', 'fish', 'shuffle', 'briefcase', 'code', 'flask', 'rocket', 'target', 'book-open', 'palette', 'heart', 'star')),
  color TEXT NOT NULL DEFAULT 'slate'
    CHECK (color IN ('amber', 'orange', 'rose', 'purple', 'blue', 'teal', 'green', 'slate')),
  workspace_id TEXT NOT NULL,
  access_mode TEXT NOT NULL DEFAULT 'restricted' CHECK(access_mode IN ('workspace','restricted')),
  access_version INTEGER NOT NULL DEFAULT 0,
  pending_access_operation_id TEXT
);
CREATE UNIQUE INDEX boards_board_key ON boards(board_key);
CREATE INDEX boards_workspace_access ON boards(workspace_id,access_mode,created_at);
CREATE INDEX boards_owner ON boards(owner_id);

-- `granted_by` is who added the row with `board-member-add`; NULL for a creator or
-- board-move seat. A removal follows it to cut a loop of grants. No foreign key,
-- like `user_id`: a granter whose row is gone simply ends the chain.
CREATE TABLE board_members (
  board_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('member','manager')),
  granted_by TEXT,
  PRIMARY KEY(board_id, user_id)
);
CREATE INDEX board_members_user ON board_members(user_id,board_id);

CREATE TRIGGER boards_validate_owner
BEFORE INSERT ON boards
BEGIN
  SELECT RAISE(ABORT,'board owner does not exist')
    WHERE NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.owner_id);
END;
-- A board is always in a workspace that exists, so a board created or moved in
-- while its workspace is being deleted finds none.
CREATE TRIGGER boards_workspace_valid_insert
BEFORE INSERT ON boards WHEN NOT EXISTS(SELECT 1 FROM workspaces WHERE id=NEW.workspace_id)
BEGIN
  SELECT RAISE(ABORT,'board workspace does not exist');
END;
CREATE TRIGGER boards_workspace_required_update
BEFORE UPDATE OF workspace_id ON boards WHEN NOT EXISTS(SELECT 1 FROM workspaces WHERE id=NEW.workspace_id)
BEGIN
  SELECT RAISE(ABORT,'board workspace does not exist');
END;

-- ---------------------------------------------------------------------------
-- Access-change journal: workspace and board access changes that fence boards
-- ---------------------------------------------------------------------------

CREATE TABLE access_change_operations (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('workspace-member-add','workspace-member-role','workspace-member-remove','workspace-invite-accept','board-member-add','board-member-remove','board-move','board-delete')),
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('preparing','committed','aborted','completed')),
  outcome TEXT CHECK(outcome IN ('committed','aborted')),
  result_json TEXT,
  notify_user_ids_json TEXT NOT NULL DEFAULT '[]',
  notified INTEGER NOT NULL DEFAULT 0 CHECK(notified IN (0,1)),
  effect_started INTEGER NOT NULL DEFAULT 0 CHECK(effect_started IN (0,1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX access_change_operations_unfinished ON access_change_operations(phase,notified,updated_at);

-- The workspace lock: at most one access change holds a workspace.
CREATE TABLE access_change_scopes (
  workspace_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL
);

CREATE TABLE access_change_boards (
  operation_id TEXT NOT NULL,
  board_id TEXT NOT NULL,
  expected_version INTEGER NOT NULL,
  next_version INTEGER NOT NULL,
  prepared INTEGER NOT NULL DEFAULT 0 CHECK(prepared IN (0,1)),
  released INTEGER NOT NULL DEFAULT 0 CHECK(released IN (0,1)),
  PRIMARY KEY(operation_id,board_id)
);
CREATE INDEX access_change_boards_board ON access_change_boards(board_id,operation_id);

-- ---------------------------------------------------------------------------
-- Agent credentials (MCP, ADR 0016)
-- ---------------------------------------------------------------------------

CREATE TABLE agent_credentials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  board_ids_json TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  CHECK (expires_at > created_at)
);
CREATE INDEX agent_credentials_user ON agent_credentials(user_id, created_at, id);
-- The minute cron prunes `revoked_at < ? OR expires_at < ?`: one index per column
-- lets SQLite answer the OR as two index range searches.
CREATE INDEX agent_credentials_revoked ON agent_credentials(revoked_at);
CREATE INDEX agent_credentials_expires ON agent_credentials(expires_at);

-- ---------------------------------------------------------------------------
-- GitHub (ADR 0018): the instance App, its repos, and routing pointers. No card data.
-- ---------------------------------------------------------------------------

-- The instance's one GitHub App, made by GitHub's app-manifest flow; a single row.
-- The private key, webhook secret and client secret are AES-GCM sealed with the
-- GITHUB_APP_ENCRYPTION_KEY Worker secret; app_id, slug and client_id are public.
CREATE TABLE github_app (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  app_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  client_id TEXT NOT NULL,
  private_key_enc TEXT NOT NULL,
  webhook_secret_enc TEXT NOT NULL,
  client_secret_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- The repos the App is installed on; they belong to the instance, not to a board.
-- `name_at` is GitHub's `repository.updated_at` behind `full_name`, so a late
-- webhook carrying an older value cannot write a renamed repo's old name back.
CREATE TABLE github_repos (
  repo_id INTEGER PRIMARY KEY,
  installation_id INTEGER NOT NULL,
  full_name TEXT NOT NULL,
  is_private INTEGER NOT NULL DEFAULT 0,
  connected_at INTEGER NOT NULL,
  name_at TEXT
);
CREATE INDEX github_repos_installation ON github_repos (installation_id);

-- Which boards link a pull request or a branch, so an event for one already linked
-- finds its boards even when its text no longer names a task key. Pointers only;
-- a pointer to a deleted board is ignored by joining boards.
CREATE TABLE github_pr_routes (
  repo_id INTEGER NOT NULL,
  pr_number INTEGER NOT NULL,
  board_id TEXT NOT NULL,
  PRIMARY KEY (repo_id, pr_number, board_id)
) WITHOUT ROWID;
CREATE INDEX github_pr_routes_board ON github_pr_routes (board_id);

CREATE TABLE github_branch_routes (
  repo_id INTEGER NOT NULL,
  branch_name TEXT NOT NULL,
  board_id TEXT NOT NULL,
  PRIMARY KEY (repo_id, branch_name, board_id)
) WITHOUT ROWID;
CREATE INDEX github_branch_routes_board ON github_branch_routes (board_id);

-- Repos waiting for their backfill. A row is the work; `run_after` (epoch ms) is
-- both the lease while a run holds it and the hold-off after a rate limit or
-- failure. Every enqueue moves `requested_at` forward, so a repair queued during a
-- run is not lost. `cursor` is where a run stopped (`open:3`, `closed:1`,
-- `branches:1`, ...); NULL starts at the beginning.
CREATE TABLE github_backfill_queue (
  repo_id INTEGER PRIMARY KEY,
  queued_at INTEGER NOT NULL,
  run_after INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  requested_at INTEGER NOT NULL DEFAULT 0,
  cursor TEXT
);

-- ---------------------------------------------------------------------------
-- Maintenance
-- ---------------------------------------------------------------------------

-- Where a cron job stopped when its budget ran out (e.g. the nightly attachment
-- sweep), so the next run resumes there. No row means start at the beginning.
CREATE TABLE maintenance_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
