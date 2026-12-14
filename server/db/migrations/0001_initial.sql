CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  display_name TEXT NOT NULL,
  password_hash TEXT,
  is_platform_admin BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX users_email_lower_uidx ON users (lower(email));

CREATE TABLE auth_identities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_subject TEXT NOT NULL,
  verified_email TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_subject)
);

CREATE INDEX auth_identities_user_id_idx ON auth_identities (user_id);

CREATE TABLE sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_secret TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  absolute_expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX sessions_user_id_idx ON sessions (user_id);

CREATE TABLE auth_recovery_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK (purpose IN ('password_reset', 'account_setup')),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX auth_recovery_tokens_user_id_idx ON auth_recovery_tokens (user_id);

CREATE TABLE workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'team' CHECK (kind IN ('personal', 'team')),
  owner_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  release_policy JSONB NOT NULL DEFAULT '{"allowSelfApproval":false,"requireSeparatePublisher":true,"collections":{}}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE workspace_memberships (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'reviewer', 'reader')),
  capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE INDEX workspace_memberships_user_id_idx ON workspace_memberships (user_id);

CREATE TABLE workspace_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  invited_email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'reviewer', 'reader')),
  capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  token_hash TEXT NOT NULL UNIQUE,
  invited_by UUID NOT NULL REFERENCES users(id),
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  accepted_by UUID REFERENCES users(id),
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX workspace_invitations_pending_uidx
  ON workspace_invitations (workspace_id, lower(invited_email))
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE TABLE source_editions (
  id TEXT PRIMARY KEY,
  collection_code TEXT NOT NULL CHECK (collection_code IN ('g', 'p', 'h', 'z')),
  folder TEXT NOT NULL,
  title TEXT NOT NULL,
  edition_date DATE NOT NULL,
  pdf_filename TEXT NOT NULL,
  pdf_sha256 TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  aliases JSONB NOT NULL DEFAULT '{}'::jsonb,
  published_head_sha TEXT,
  is_current_public BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (collection_code, edition_date, pdf_sha256)
);

CREATE TABLE provisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_edition_id TEXT NOT NULL REFERENCES source_editions(id) ON DELETE RESTRICT,
  collection_code TEXT NOT NULL CHECK (collection_code IN ('g', 'p', 'h', 'z')),
  block_id TEXT NOT NULL,
  provision_num TEXT,
  owner_num TEXT,
  kind TEXT NOT NULL DEFAULT '',
  page_num INTEGER NOT NULL,
  stream_index INTEGER NOT NULL,
  text_content TEXT NOT NULL,
  original_tuple_json JSONB NOT NULL,
  UNIQUE (source_edition_id, block_id),
  UNIQUE (source_edition_id, stream_index)
);

CREATE INDEX provisions_edition_num_idx
  ON provisions (source_edition_id, provision_num)
  WHERE provision_num IS NOT NULL;

CREATE TABLE documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_type TEXT NOT NULL CHECK (scope_type IN ('personal', 'workspace', 'public_edition')),
  workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  collection_code TEXT NOT NULL CHECK (collection_code IN ('g', 'p', 'h', 'z')),
  source_edition_id TEXT NOT NULL REFERENCES source_editions(id) ON DELETE RESTRICT,
  primary_provision_id TEXT,
  title TEXT NOT NULL,
  current_revision_id UUID,
  current_revision_number INTEGER NOT NULL DEFAULT 0,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (scope_type = 'personal' AND owner_user_id IS NOT NULL) OR
    (scope_type = 'workspace' AND workspace_id IS NOT NULL) OR
    (scope_type = 'public_edition')
  )
);

CREATE TABLE document_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision_number INTEGER NOT NULL,
  parent_revision_id UUID REFERENCES document_revisions(id),
  source_edition_id TEXT NOT NULL REFERENCES source_editions(id) ON DELETE RESTRICT,
  base_public_revision_sha TEXT,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_label TEXT NOT NULL,
  idempotency_key TEXT,
  operation TEXT NOT NULL CHECK (operation IN ('create', 'edit', 'restore', 'import', 'publish_sync')),
  restored_from_revision_id UUID REFERENCES document_revisions(id),
  note TEXT NOT NULL DEFAULT '',
  overlay_groups JSONB NOT NULL,
  editorial_events JSONB NOT NULL DEFAULT '[]'::jsonb,
  content_digest TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (document_id, revision_number)
);

CREATE UNIQUE INDEX document_revisions_idempotency_uidx
  ON document_revisions (document_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE documents
  ADD CONSTRAINT documents_current_revision_fk
  FOREIGN KEY (current_revision_id)
  REFERENCES document_revisions(id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX documents_workspace_updated_idx
  ON documents (workspace_id, updated_at DESC)
  WHERE workspace_id IS NOT NULL;

CREATE INDEX documents_owner_updated_idx
  ON documents (owner_user_id, updated_at DESC)
  WHERE owner_user_id IS NOT NULL;

CREATE TABLE editorial_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_category TEXT NOT NULL CHECK (event_category IN ('membership', 'auth', 'document_lifecycle', 'published_editorial', 'import')),
  workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
  document_id UUID REFERENCES documents(id) ON DELETE SET NULL,
  source_edition_id TEXT REFERENCES source_editions(id) ON DELETE SET NULL,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_label TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  revision_sha TEXT,
  git_commit TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX editorial_events_published_sha_uidx
  ON editorial_events (source_edition_id, revision_sha)
  WHERE event_category = 'published_editorial' AND revision_sha IS NOT NULL;

CREATE INDEX editorial_events_workspace_created_idx
  ON editorial_events (workspace_id, created_at DESC)
  WHERE workspace_id IS NOT NULL;

CREATE INDEX editorial_events_document_created_idx
  ON editorial_events (document_id, created_at DESC)
  WHERE document_id IS NOT NULL;

CREATE TABLE user_preferences (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_collection TEXT CHECK (last_collection IN ('g', 'p', 'h', 'z')),
  last_topic_slug TEXT,
  last_block_id TEXT,
  last_scroll_y INTEGER NOT NULL DEFAULT 0,
  last_hash TEXT,
  active_workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
  ui_preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE draft_imports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  collection_code TEXT NOT NULL CHECK (collection_code IN ('g', 'p', 'h', 'z')),
  source_edition_id TEXT NOT NULL REFERENCES source_editions(id),
  import_digest TEXT NOT NULL,
  origin_label TEXT NOT NULL,
  stale_citations JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, import_digest, collection_code)
);
