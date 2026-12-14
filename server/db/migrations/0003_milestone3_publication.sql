-- Milestone 3: Scoped Structure review/publication (#15, #17, #18),
-- versioned municipal Git archive (#16), enacted amendments (#20),
-- and passage-level verification flags.

-- 1. Provisions text digest backfill
ALTER TABLE provisions
  ADD COLUMN IF NOT EXISTS text_sha256 TEXT;

UPDATE provisions
SET text_sha256 = encode(digest(text_content, 'sha256'), 'hex')
WHERE text_sha256 IS NULL;

-- 2. Public editions (Git-authoritative projection for reader & legislative history)
CREATE TABLE IF NOT EXISTS public_editions (
  id TEXT PRIMARY KEY,
  collection_code TEXT NOT NULL CHECK (collection_code IN ('g', 'p', 'h', 'z')),
  source_edition_id TEXT REFERENCES source_editions(id) ON DELETE SET NULL,
  parent_edition_id TEXT REFERENCES public_editions(id) ON DELETE SET NULL,
  edition_date DATE NOT NULL,
  approval_date DATE,
  effective_date DATE,
  edition_status TEXT NOT NULL CHECK (edition_status IN ('effective', 'adopted_pending_effective', 'superseded')),
  redistribution_status TEXT NOT NULL DEFAULT 'pending_review'
    CHECK (redistribution_status IN ('pending_review', 'confirmed_public_record', 'synthetic_fixture')),
  title TEXT NOT NULL,
  source_url TEXT NOT NULL DEFAULT '',
  retrieved_at TIMESTAMPTZ,
  pdf_sha256 TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  published_head_sha TEXT,
  git_commit TEXT,
  source_evidence_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (collection_code, edition_date)
);

CREATE UNIQUE INDEX IF NOT EXISTS public_editions_effective_uidx
  ON public_editions (collection_code)
  WHERE edition_status = 'effective';

CREATE INDEX IF NOT EXISTS public_editions_collection_date_idx
  ON public_editions (collection_code, edition_date DESC);

-- 3. Immutable public provision versions per edition
CREATE TABLE IF NOT EXISTS public_provision_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_edition_id TEXT NOT NULL REFERENCES public_editions(id) ON DELETE CASCADE,
  provision_id UUID REFERENCES provisions(id) ON DELETE SET NULL,
  collection_code TEXT NOT NULL,
  block_id TEXT NOT NULL,
  provision_num TEXT,
  owner_num TEXT,
  kind TEXT NOT NULL DEFAULT '',
  page_num INTEGER NOT NULL,
  stream_index INTEGER NOT NULL,
  text_sha256 TEXT NOT NULL,
  text_content TEXT,
  citation_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  archive_path TEXT NOT NULL,
  UNIQUE (public_edition_id, block_id),
  UNIQUE (public_edition_id, stream_index)
);

CREATE INDEX IF NOT EXISTS public_provision_versions_num_idx
  ON public_provision_versions (public_edition_id, provision_num)
  WHERE provision_num IS NOT NULL;

-- 4. Structure review queue & approvals (#15, #18)
CREATE TABLE IF NOT EXISTS structure_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id UUID REFERENCES documents(id) ON DELETE CASCADE,
  document_revision_id UUID NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  collection_code TEXT NOT NULL CHECK (collection_code IN ('g', 'p', 'h', 'z')),
  source_edition_id TEXT NOT NULL REFERENCES source_editions(id) ON DELETE RESTRICT,
  base_public_revision_sha TEXT,
  restore_target_sha TEXT,
  proposed_note TEXT NOT NULL,
  patch_json JSONB NOT NULL,
  overlay_groups_json JSONB NOT NULL,
  submission_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_review', 'returned', 'approved', 'invalidated', 'published', 'superseded')),
  invalidation_reason TEXT NOT NULL DEFAULT '',
  submitted_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  submitted_by_label TEXT NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
  decided_by_label TEXT,
  decided_at TIMESTAMPTZ,
  decision_note TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS structure_submissions_active_doc_uidx
  ON structure_submissions (document_id)
  WHERE status IN ('pending_review', 'approved');

CREATE UNIQUE INDEX IF NOT EXISTS structure_submissions_idempotency_uidx
  ON structure_submissions (workspace_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS structure_submissions_workspace_status_idx
  ON structure_submissions (workspace_id, status, updated_at DESC);

-- 5. Enacted legislative amendments (#20)
CREATE TABLE IF NOT EXISTS enacted_amendments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  collection_code TEXT NOT NULL CHECK (collection_code IN ('g', 'p', 'h', 'z')),
  base_source_edition_id TEXT NOT NULL REFERENCES source_editions(id) ON DELETE RESTRICT,
  draft_id UUID REFERENCES amendment_drafts(id) ON DELETE SET NULL,
  draft_revision_id UUID REFERENCES amendment_revisions(id) ON DELETE SET NULL,
  approval_id UUID REFERENCES revision_approvals(id) ON DELETE SET NULL,
  revision_digest TEXT,
  target_edition_date DATE NOT NULL,
  approval_date DATE,
  effective_date DATE,
  enacting_authority TEXT NOT NULL,
  vote_record TEXT NOT NULL DEFAULT '',
  source_evidence_json JSONB NOT NULL,
  adopted_provisions_json JSONB NOT NULL,
  adopted_digest TEXT NOT NULL,
  discrepancy_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  has_discrepancy BOOLEAN NOT NULL DEFAULT false,
  reconciled_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reconciled_at TIMESTAMPTZ,
  certification_status TEXT NOT NULL DEFAULT 'draft_reconciliation'
    CHECK (certification_status IN ('draft_reconciliation', 'discrepancy_blocked', 'reconciled', 'certified', 'published', 'superseded')),
  certified_by UUID REFERENCES users(id) ON DELETE SET NULL,
  certified_by_label TEXT,
  certified_at TIMESTAMPTZ,
  certification_note TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT,
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS enacted_amendments_idempotency_uidx
  ON enacted_amendments (workspace_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS enacted_amendments_workspace_idx
  ON enacted_amendments (workspace_id, collection_code, updated_at DESC);

-- 6. Publication jobs & retry/reconciliation state (#17, #20)
CREATE TABLE IF NOT EXISTS publication_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  collection_code TEXT NOT NULL CHECK (collection_code IN ('g', 'p', 'h', 'z')),
  source_edition_id TEXT NOT NULL REFERENCES source_editions(id) ON DELETE RESTRICT,
  target_type TEXT NOT NULL CHECK (target_type IN ('structure', 'amendment')),
  submission_id UUID REFERENCES structure_submissions(id) ON DELETE RESTRICT,
  enacted_amendment_id UUID REFERENCES enacted_amendments(id) ON DELETE RESTRICT,
  actor_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  actor_label TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  expected_base_sha TEXT,
  expected_git_commit TEXT,
  target_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'committed', 'deploying', 'verified', 'failed')),
  committed_unverified BOOLEAN NOT NULL DEFAULT false,
  result_revision_sha TEXT,
  result_git_commit TEXT,
  release_ref TEXT,
  verified_url TEXT,
  verified_at TIMESTAMPTZ,
  error_code TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (target_type = 'structure' AND submission_id IS NOT NULL AND enacted_amendment_id IS NULL) OR
    (target_type = 'amendment' AND enacted_amendment_id IS NOT NULL AND submission_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS publication_jobs_idempotency_uidx
  ON publication_jobs (workspace_id, target_type, idempotency_key);

CREATE UNIQUE INDEX IF NOT EXISTS publication_jobs_inflight_collection_uidx
  ON publication_jobs (collection_code)
  WHERE status IN ('queued', 'committed', 'deploying');

CREATE INDEX IF NOT EXISTS publication_jobs_workspace_idx
  ON publication_jobs (workspace_id, created_at DESC);

-- 7. Verification flags (#18, #20)
CREATE TABLE IF NOT EXISTS verification_flags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE,
  collection_code TEXT NOT NULL CHECK (collection_code IN ('g', 'p', 'h', 'z')),
  source_edition_id TEXT NOT NULL,
  provision_num TEXT,
  block_id TEXT,
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('structure_publish', 'legislative_enactment')),
  trigger_revision_sha TEXT,
  enacted_amendment_id UUID REFERENCES enacted_amendments(id) ON DELETE SET NULL,
  scenario_id UUID REFERENCES rule_lab_scenarios(id) ON DELETE CASCADE,
  assessment_id UUID REFERENCES rule_lab_assessments(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'flagged' CHECK (status IN ('flagged', 'reverified', 'dismissed')),
  reason TEXT NOT NULL,
  resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE verification_flags
  ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS verification_flags_workspace_idx
  ON verification_flags (workspace_id, status);

CREATE INDEX IF NOT EXISTS verification_flags_collection_idx
  ON verification_flags (collection_code, status, created_at DESC);

-- 8. Expand editorial_events categories & enforce legislative enactment uniqueness
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'editorial_events'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%event_category%'
  LOOP
    EXECUTE format('ALTER TABLE editorial_events DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE editorial_events
  DROP CONSTRAINT IF EXISTS editorial_events_event_category_check;

ALTER TABLE editorial_events
  ADD CONSTRAINT editorial_events_event_category_check
  CHECK (event_category IN (
    'membership',
    'auth',
    'document_lifecycle',
    'published_editorial',
    'import',
    'baseline',
    'amendment',
    'review',
    'rule_lab',
    'export',
    'submission',
    'publication',
    'legislative_enactment',
    'verification'
  ));

CREATE UNIQUE INDEX IF NOT EXISTS editorial_events_legislative_target_uidx
  ON editorial_events (target_id)
  WHERE event_category = 'legislative_enactment' AND target_id IS NOT NULL;
