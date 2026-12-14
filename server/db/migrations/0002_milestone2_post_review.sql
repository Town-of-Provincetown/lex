-- Milestone 2: POST 555 CMR 3.00 baseline review, amendment drafting, CRDT collab,
-- anchored discussions/suggestions, Rule Lab comparison, approvals, and DOCX export.

CREATE TABLE baseline_editions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  regulation_code TEXT NOT NULL,
  title TEXT NOT NULL,
  rule_status TEXT NOT NULL CHECK (rule_status IN ('proposed', 'effective', 'superseded')),
  is_latest_applicable BOOLEAN NOT NULL DEFAULT false,
  official_url TEXT NOT NULL,
  retrieved_at TIMESTAMPTZ NOT NULL,
  edition_date DATE NOT NULL,
  edition_label TEXT NOT NULL DEFAULT '',
  pdf_sha256 TEXT NOT NULL,
  page_count INTEGER NOT NULL CHECK (page_count > 0),
  pdf_bytes BYTEA,
  raw_pages_json JSONB NOT NULL,
  verification_status TEXT NOT NULL DEFAULT 'pending_review' CHECK (verification_status IN ('pending_review', 'confirmed')),
  confirmed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ,
  confirmation_note TEXT NOT NULL DEFAULT '',
  supersedes_edition_id UUID REFERENCES baseline_editions(id) ON DELETE SET NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, regulation_code, pdf_sha256)
);

CREATE UNIQUE INDEX baseline_editions_latest_applicable_uidx
  ON baseline_editions (workspace_id, regulation_code)
  WHERE is_latest_applicable = true;

CREATE INDEX baseline_editions_workspace_idx
  ON baseline_editions (workspace_id, regulation_code, edition_date DESC);

CREATE TABLE baseline_provisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  edition_id UUID NOT NULL REFERENCES baseline_editions(id) ON DELETE CASCADE,
  anchor_key TEXT NOT NULL,
  section_num TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  parent_anchor_key TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  ordinal INTEGER NOT NULL,
  page_num INTEGER NOT NULL,
  text_content TEXT NOT NULL,
  is_definition BOOLEAN NOT NULL DEFAULT false,
  defined_term TEXT,
  cross_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  extraction_flags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  UNIQUE (edition_id, anchor_key),
  UNIQUE (edition_id, ordinal)
);

CREATE INDEX baseline_provisions_edition_section_idx
  ON baseline_provisions (edition_id, section_num, ordinal);

CREATE TABLE baseline_corrections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  edition_id UUID NOT NULL REFERENCES baseline_editions(id) ON DELETE CASCADE,
  provision_id UUID REFERENCES baseline_provisions(id) ON DELETE CASCADE,
  anchor_key TEXT NOT NULL,
  field_name TEXT NOT NULL CHECK (field_name IN (
    'text_content',
    'label',
    'anchor_key',
    'section_num',
    'is_definition',
    'defined_term',
    'cross_refs_json',
    'page_num'
  )),
  original_value JSONB NOT NULL,
  corrected_value JSONB NOT NULL,
  rationale TEXT NOT NULL,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_label TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX baseline_corrections_edition_order_idx
  ON baseline_corrections (edition_id, created_at ASC, id ASC);

CREATE TABLE amendment_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  baseline_edition_id UUID NOT NULL REFERENCES baseline_editions(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  forked_from_draft_id UUID REFERENCES amendment_drafts(id) ON DELETE SET NULL,
  forked_from_revision_id UUID,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  current_revision_id UUID,
  current_revision_number INTEGER NOT NULL DEFAULT 0,
  baseline_impact_json JSONB,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX amendment_drafts_workspace_idx
  ON amendment_drafts (workspace_id, baseline_edition_id, updated_at DESC);

CREATE TABLE amendment_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id UUID NOT NULL REFERENCES amendment_drafts(id) ON DELETE CASCADE,
  revision_number INTEGER NOT NULL,
  parent_revision_id UUID REFERENCES amendment_revisions(id),
  baseline_edition_id UUID NOT NULL REFERENCES baseline_editions(id) ON DELETE RESTRICT,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_label TEXT NOT NULL,
  idempotency_key TEXT,
  operation TEXT NOT NULL CHECK (operation IN ('create', 'edit', 'fork', 'restore', 'checkpoint', 'suggestion_accept')),
  restored_from_revision_id UUID REFERENCES amendment_revisions(id),
  summary_note TEXT NOT NULL DEFAULT '',
  provisions_snapshot_json JSONB NOT NULL,
  crdt_snapshot_json JSONB,
  content_digest TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (draft_id, revision_number)
);

CREATE UNIQUE INDEX amendment_revisions_idempotency_uidx
  ON amendment_revisions (draft_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE amendment_drafts
  ADD CONSTRAINT amendment_drafts_current_revision_fk
  FOREIGN KEY (current_revision_id)
  REFERENCES amendment_revisions(id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE amendment_collab_ops (
  id BIGSERIAL PRIMARY KEY,
  draft_id UUID NOT NULL REFERENCES amendment_drafts(id) ON DELETE CASCADE,
  server_seq INTEGER NOT NULL,
  op_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  actor_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_label TEXT NOT NULL,
  lamport INTEGER NOT NULL,
  op_type TEXT NOT NULL CHECK (op_type IN (
    'text_insert',
    'text_delete',
    'text_restore',
    'provision_insert',
    'provision_delete',
    'provision_reorder',
    'provision_meta'
  )),
  provision_uid TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (draft_id, op_id),
  UNIQUE (draft_id, server_seq)
);

CREATE INDEX amendment_collab_ops_draft_seq_idx
  ON amendment_collab_ops (draft_id, server_seq ASC);

CREATE TABLE amendment_threads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id UUID NOT NULL REFERENCES amendment_drafts(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  provision_uid TEXT NOT NULL,
  start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
  end_offset INTEGER NOT NULL CHECK (end_offset >= start_offset),
  quote_text TEXT NOT NULL,
  context_before TEXT NOT NULL DEFAULT '',
  context_after TEXT NOT NULL DEFAULT '',
  start_atom_id TEXT,
  end_atom_id TEXT,
  anchored_revision_id UUID NOT NULL REFERENCES amendment_revisions(id) ON DELETE RESTRICT,
  anchor_status TEXT NOT NULL DEFAULT 'attached' CHECK (anchor_status IN ('attached', 'reanchored', 'detached')),
  thread_status TEXT NOT NULL DEFAULT 'open' CHECK (thread_status IN ('open', 'resolved')),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_by_label TEXT NOT NULL,
  resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  reopened_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reopened_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX amendment_threads_draft_idx
  ON amendment_threads (draft_id, thread_status, anchor_status);

CREATE TABLE amendment_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id UUID NOT NULL REFERENCES amendment_threads(id) ON DELETE CASCADE,
  author_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  author_label TEXT NOT NULL,
  body TEXT NOT NULL,
  is_internal BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX amendment_comments_thread_idx
  ON amendment_comments (thread_id, created_at ASC);

CREATE TABLE amendment_suggestions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id UUID NOT NULL REFERENCES amendment_drafts(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  provision_uid TEXT NOT NULL,
  start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
  end_offset INTEGER NOT NULL CHECK (end_offset >= start_offset),
  original_text TEXT NOT NULL,
  suggested_text TEXT NOT NULL,
  context_before TEXT NOT NULL DEFAULT '',
  context_after TEXT NOT NULL DEFAULT '',
  start_atom_id TEXT,
  end_atom_id TEXT,
  rationale TEXT NOT NULL DEFAULT '',
  authority_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  anchored_revision_id UUID NOT NULL REFERENCES amendment_revisions(id) ON DELETE RESTRICT,
  anchor_status TEXT NOT NULL DEFAULT 'attached' CHECK (anchor_status IN ('attached', 'reanchored', 'detached')),
  decision_status TEXT NOT NULL DEFAULT 'pending' CHECK (decision_status IN ('pending', 'accepted', 'rejected', 'superseded')),
  decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
  decided_by_label TEXT,
  decided_at TIMESTAMPTZ,
  decision_rationale TEXT,
  decision_idempotency_key TEXT,
  applied_revision_id UUID REFERENCES amendment_revisions(id) ON DELETE SET NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_by_label TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX amendment_suggestions_decision_idempotency_uidx
  ON amendment_suggestions (draft_id, decision_idempotency_key)
  WHERE decision_idempotency_key IS NOT NULL;

CREATE INDEX amendment_suggestions_draft_idx
  ON amendment_suggestions (draft_id, decision_status, anchor_status);

CREATE TABLE amendment_review_cursors (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  draft_id UUID NOT NULL REFERENCES amendment_drafts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_reviewed_revision_id UUID REFERENCES amendment_revisions(id) ON DELETE SET NULL,
  last_reviewed_revision_number INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (draft_id, user_id)
);

CREATE TABLE rule_lab_scenarios (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  baseline_edition_id UUID NOT NULL REFERENCES baseline_editions(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('maritime_duties', 'appointment_type', 'dual_role', 'custom')),
  facts_json JSONB NOT NULL,
  cited_provisions_json JSONB NOT NULL,
  assumptions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  expected_outcome TEXT NOT NULL DEFAULT '',
  is_synthetic BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX rule_lab_scenarios_workspace_idx
  ON rule_lab_scenarios (workspace_id, baseline_edition_id);

CREATE TABLE rule_lab_assessments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scenario_id UUID NOT NULL REFERENCES rule_lab_scenarios(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('baseline', 'draft_revision')),
  baseline_edition_id UUID NOT NULL REFERENCES baseline_editions(id) ON DELETE CASCADE,
  draft_id UUID REFERENCES amendment_drafts(id) ON DELETE CASCADE,
  revision_id UUID REFERENCES amendment_revisions(id) ON DELETE CASCADE,
  assessment_state TEXT NOT NULL CHECK (assessment_state IN ('assessed', 'unresolved', 'unassessed')),
  outcome_label TEXT NOT NULL DEFAULT '',
  reviewer_notes TEXT NOT NULL DEFAULT '',
  cited_wording_digests_json JSONB NOT NULL,
  is_stale BOOLEAN NOT NULL DEFAULT false,
  stale_reason TEXT NOT NULL DEFAULT '',
  assessed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  assessed_by_label TEXT NOT NULL,
  assessed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (target_type = 'baseline' AND draft_id IS NULL AND revision_id IS NULL) OR
    (target_type = 'draft_revision' AND draft_id IS NOT NULL AND revision_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX rule_lab_assessments_baseline_uidx
  ON rule_lab_assessments (scenario_id, baseline_edition_id)
  WHERE target_type = 'baseline';

CREATE UNIQUE INDEX rule_lab_assessments_revision_uidx
  ON rule_lab_assessments (scenario_id, revision_id)
  WHERE target_type = 'draft_revision';

CREATE INDEX rule_lab_assessments_draft_idx
  ON rule_lab_assessments (draft_id, revision_id)
  WHERE draft_id IS NOT NULL;

CREATE TABLE revision_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id UUID NOT NULL REFERENCES amendment_drafts(id) ON DELETE CASCADE,
  revision_id UUID NOT NULL REFERENCES amendment_revisions(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  baseline_edition_id UUID NOT NULL REFERENCES baseline_editions(id) ON DELETE RESTRICT,
  revision_digest TEXT NOT NULL,
  approved_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  approved_by_label TEXT NOT NULL,
  approval_note TEXT NOT NULL,
  gate_summary_json JSONB NOT NULL,
  exception_records_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded')),
  superseded_by_revision_id UUID REFERENCES amendment_revisions(id),
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (revision_id)
);

CREATE INDEX revision_approvals_draft_status_idx
  ON revision_approvals (draft_id, status);

CREATE TABLE export_packages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id UUID NOT NULL REFERENCES amendment_drafts(id) ON DELETE CASCADE,
  revision_id UUID NOT NULL REFERENCES amendment_revisions(id) ON DELETE CASCADE,
  approval_id UUID REFERENCES revision_approvals(id) ON DELETE SET NULL,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  baseline_edition_id UUID NOT NULL REFERENCES baseline_editions(id) ON DELETE RESTRICT,
  include_internal_comments BOOLEAN NOT NULL DEFAULT false,
  redline_docx_bytes BYTEA NOT NULL,
  clean_docx_bytes BYTEA NOT NULL,
  memo_docx_bytes BYTEA NOT NULL,
  manifest_json JSONB NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX export_packages_draft_created_idx
  ON export_packages (draft_id, created_at DESC);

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
    'export'
  ));
