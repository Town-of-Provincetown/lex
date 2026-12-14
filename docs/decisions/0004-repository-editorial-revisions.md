# 0004 · Repository-backed editorial revisions

Proposed December 14, 2026. [Decision 0003](0003-editorial-history.md) describes the current browser-local behavior. The alpha workflow publishes application builds. This proposal adds publication of reviewed structural edits.

## Why

A clerk grouping the eight motions under General By-Laws § 4-2-1 should be able to publish one list for all readers. The printed numbers, words, order, parent citation, adoption record and effective date must survive unchanged. A presentation change can still affect apparent scope and deserves review.

## Proposed records

Use Git as the shared editorial record. Under jurisdictions/provincetown/general-bylaws/ keep a manifest, stable provision and block identifiers, source edition references and versioned structure/chapter-04.json. Apply the same pattern to the other collections. A grouping identifies the source revision and checksum, persistent parent ID, operation, display type, ordered child IDs, original numbering policy and citation scope. Keep source text out of the overlay. Preserve old links as aliases. Reconcile renumbering and ambiguous matches before carrying edits to another edition.

Keep three timelines independently attributable.

- **Legislative** records adoption, amendments, approvals and effective dates with evidence.
- **Editorial** records structural changes, resolved references and reviewed transcription corrections. Wording corrections need their own source comparison and approval path. The structure editor cannot change words.
- **Verification** records model revisions, assumptions, inputs and results. Flag affected models for review when grouping could change interpretation.

## Publish and restore

1. Anonymous readers see the last published structure. An editor batches private changes with undo, redo and save draft. Never commit private drafts to the public repository.
2. Review a per-provision comparison with an editorial note. Verify exact text, order, label preservation, ownership, link resolution and the expected base revision. Reject stale or conflicting edits and offer reconciliation.
3. An authenticated service checks the editor's permission and submits only validated editorial changes through a narrowly scoped GitHub App. Keep credentials server-side. Record the verified actor, time, reason, before and after revisions, approval and affected IDs. Link each batch to its Git commit. Decide with the Town when a separate publisher must approve.
4. Build from the reviewed revision, run tests and deploy through Pages. Retain the previous public viewer on failure. Distinguish committed changes from confirmed publications. Verify the published artifact and check a fresh browser without local preferences.
5. In the right panel, provide History alongside References and Proofs. Separate legislative events from editorial revisions. Show comparison, attribution, note and commit. Restore via a new reviewed reversal that retains the original event and audit trail.

## Alternatives and delivery

A manual export and commit could pilot the format with less infrastructure. A GitHub App and small service would support integrated authorization and publication. A database-backed application remains an option if concurrent editing or review queues require it.

Sequence work from stable IDs and structure files to published overlay loading, private drafts and comparison, authenticated writes, automated validation and release, then history and restoration. Test § 4-2-1 across two browsers, including conflict, failed deployment, restore and a new source edition. Verify no legislative event or date changes. Decide how existing personal overlays should be reconciled before enabling shared publication.
