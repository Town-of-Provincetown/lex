# 0005 · Publication authority boundaries, review queue, and versioned Git archive

Accepted December 14, 2026. Supersedes the manual JSON handoff mechanism introduced in [Decision 0004](0004-repository-editorial-revisions.md) while preserving its core structural invariants, per-passage attribution, and three-timeline separation.

## Context

In the alpha prototype, structural edits moved from browser-local storage into Git via a manual JSON copy/paste form targeting `editorial.yml` on GitHub Actions. That flow required staff to hold GitHub accounts and repository write permissions, lacked a per-collection in-app review queue, and had no PostgreSQL-backed identity mapping for multi-edition municipal legislation.

Milestones 3 (`#15`–`#20`) move review, approval, certification, publication, and enacted-amendment intake directly into Lex while keeping Git (`jurisdictions/provincetown/<folder>/`) as the immutable public archive for published municipal editions and structural overlays.

## Authority boundaries

PostgreSQL and Git have strictly partitioned responsibilities:

| Domain | Authoritative Store | Mirror / Projection | Isolation & Privacy Rule |
| --- | --- | --- | --- |
| Users, sessions, CSRF secrets, OIDC identities, recovery tokens | PostgreSQL (`users`, `sessions`, `auth_*`) | None | Never written to Git, static HTML, or `/api/public/*`. |
| Workspaces, memberships, scoped collection policies | PostgreSQL (`workspaces`, `workspace_memberships`, `workspace_invitations`) | None | Enforced server-side inside transactions at every transition. |
| Private & workspace Structure drafts + edit logs | PostgreSQL (`documents`, `document_revisions`) | Browser offline buffer (`lex:pending:*`) | Private to owner/workspace; never visible to anonymous readers or Git. |
| M2 POST 555 CMR 3.00 baselines, amendment drafts, CRDT ops, threads, suggestions, Rule Lab, DOCX exports | PostgreSQL (`baseline_*`, `amendment_*`, `rule_lab_*`, `revision_approvals`, `export_packages`) | None | Strictly private (`#14`); never published to `jurisdictions/provincetown/` or public artifacts. |
| Structure review queue, approvals, private return notes | PostgreSQL (`structure_submissions`) | None | `decision_note` stays strictly in PostgreSQL; only approved `proposed_note` enters Git on publish. |
| Enacted amendment intake, 3-way reconciliation, certification | PostgreSQL (`enacted_amendments`) | Git `amendments/<id>.json` once published | Private until certified and published. |
| Publication jobs & restart recovery state | PostgreSQL (`publication_jobs`) | None | Tracks `queued -> committed -> deploying -> verified \| failed` and `(target_id -> revision_sha, git_commit)`. |
| Published municipal editions, immutable provision versions, checksums, structure overlays, public editorial & legislative history | Git (`jurisdictions/provincetown/<folder>/`) | PostgreSQL (`source_editions`, `provisions`, `public_editions`, `public_provision_versions`, `editorial_events` public categories) | Public anonymous data only. `build.py` reads solely `prototype/src/` + `jurisdictions/provincetown/`. PostgreSQL reconciles idempotently from Git on `seedDatabase`. |

## Source redistribution safeguard

Because Town redistribution rights for the pinned Provincetown PDFs remain under review (`README.md`), Provincetown base editions record `redistributionStatus: "pending_review"` in `manifest.json` and `editions/<YYYY-MM-DD>/edition.json`. Under `pending_review`, Git stores only structural metadata, block identifiers, citation references, and SHA-256 text digests (`edition.json` and `provisions-index.json`) — never `provisions.json` prose.

Full-prose `provisions.json` files in `editions/<YYYY-MM-DD>/` are permitted only when `redistributionStatus` is `"confirmed_public_record"` or `"synthetic_fixture"`. Both `git-archive-service.js` and `prototype/src/repository.py` reject any `provisions.json` found under `"pending_review"`, and verify SHA-256 hashes, ordered `ids`, `aliases`, `renumberAliases`, and collection `fingerprint` on every build and reconciliation pass.

## Identity mapping and multi-edition compatibility

- **Edition ID:** `source_editions.id` and `public_editions.id` share `"<collection>:<YYYY-MM-DD>"` (e.g. `"g:2026-10-05"`), mapping directly to `jurisdictions/provincetown/<folder>/editions/<YYYY-MM-DD>/`.
- **Provision ID:** `provisions.block_id` and `public_provision_versions.block_id` map 1:1 to `blockId` in `provisions-index.json` / `provisions.json`, with `text_sha256 = sha256(text_content)` verified across PostgreSQL and Git.
- **Base extraction compatibility:** `manifest.json` preserves `schema`, `collection`, `edition`, `checksum`, `aliases`, `ids`, `fingerprint`, and `head`, adding optional `redistributionStatus`, `activeEdition`, and `editions`.
- **Renumbering & old links:** New enacted editions map prior identifiers and text digests via `renumberAliases` and `priorLinks` in `edition.json`, while historical and pending-effective editions remain addressable at `#code/<date>/<c>/<id>`.
- **History reconciliation:** `reconcileCollectionHistory` verifies SHA-256 chain integrity from `manifest.head` back to `base: null`, checks for detached files, and replays every `remove`/`add`/`restore` delta against `structure/*.json` without ever rewriting Git commits.

## Scoped policy and review queue (`#15`)

- Workspace memberships support collection-scoped capabilities (`submit`, `review`, `approval`, `certify_amendment`, `public_release`, `publish_amendment`, `structural_editing`, `amendment_drafting`, `admin`) via `capabilities.collections[c]`, alongside per-collection `release_policy` flags (`allowSelfApproval`, `requireSeparatePublisher`, `requireSeparateAmendmentCertifier`, and optional role allowlists).
- Every transition (`POST /api/submissions`, `return`, `approve`, `reverse`) rechecks membership, capabilities, separation-of-duties, expected base revision, and canonical `submission_digest` inside PostgreSQL transactions using deadlock-free lock order: `documents FOR UPDATE -> structure_submissions FOR UPDATE -> source_editions`.
- Editing or restoring a draft (`commitRevision` / `restoreRevision`) automatically marks active `pending_review` or `approved` submissions as `invalidated` (`draft_changed`). Resubmitting or changing the public note supersedes prior active submissions (`superseded`, `resubmitted_or_note_changed`).
- Submitting or approving a revision never modifies `source_editions.published_head_sha` or the public reader until server-side publication completes and verifies.

## Verification

- `tests/api/submissions.test.js`: verifies scoped capabilities, collection policies, self-approval and simultaneous-decision guards, private `decision_note` isolation, digest invalidation on draft edit and resubmission, and reviewed reversals (including rejecting already-reversed, overlapping, and stale reversals).
- `tests/api/git-archive.test.js`: verifies PG <-> Git identity mapping, `pending_review` prose exclusion, SHA-256 and `ids`/`aliases`/`fingerprint` tamper rejection, non-rewriting Git history reconciliation, and two-version rebuild + Structure-only invariance on `tests/fixtures/synthetic-jurisdiction/`.
