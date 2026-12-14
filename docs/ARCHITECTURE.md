# Proposed architecture

Start with one web application, a versioned document store and a separate Lean verification job. Keep municipal content and approval policies outside shared application code. The design below remains open to testing.

## What persists

| Record | Minimum information | What it protects |
| --- | --- | --- |
| Source edition | Jurisdiction, issuing body, title, URL, retrieval date, SHA-256, original bytes | Replaced PDFs remain identifiable |
| Provision | Stable ID, parent, jurisdiction, citation aliases | Renumbering preserves old links |
| Revision | Provision ID, edition, page span, structured text, review state, effective interval if known | Historical citations resolve to the same text |
| Legislative event | Vote, approval, publication or correction, actor, date, evidence, affected revisions | Adoption and effective dates stay separate |
| Relationship | Origin revision, citation text, target if resolved, relationship type, reviewer | Unresolved references remain visible |
| Verification run | Input revision IDs, assumptions, model commit, Lean version, claims, examples, log and result | Readers can reproduce a particular result |

Keep publication, legal review and proof status independent. For example, a published section can have two checked models and an unresolved interpretation. A change to a referenced revision marks dependent results stale for the new edition. Keep historical results attached to the old text.

## From source to reader

1. Hash and archive each edition. Parse headings, tables and page boundaries into a staging area. Flag uncertain extraction for comparison against the PDF.
2. Have a reviewer reconcile the text and citations. Treat changes to a source URL as candidate editions. Require evidence before assigning effective dates.
3. Publish approved revisions together with their index. Use stable provision URLs and immutable revision URLs. Scope every query and export to the jurisdiction and publication state.
4. Run reviewed Lean code in an isolated job with pinned dependencies and resource limits. Accept typed facts from the scenario form. Never execute visitor-supplied code. Serve the last applicable results with their assumptions and coverage.
5. Export structured records, original files, checksums and revision history. Test backup restoration and public access controls before deployment.

## Technology choices to evaluate

A TypeScript web application and PostgreSQL full-text search are candidates for the first prototype. Compare search quality against a small collection of real inquiries before adding a separate search service. Evaluate JSON exports and Akoma Ntoso interchange against actual tables and renumbered provisions. The pilot uses Lean 4.19.0 with Std. Record any toolchain upgrade with a fresh proof run.

## Editorial structure

[Decision 0001](decisions/0001-structure.md) separates the legal provision, its exact text and the way a reader groups its parts. For § 4-2-1 the parent owns the citation. Ordered item IDs support navigation and comparison. They do not create new provisions.

The prototype derives a local display preference from a pinned edition, parent ID, source hash and ordered child IDs. Applying or undoing changes only the presentation. The production design should record an editorial revision with input text revision, actor, reason, old and new grouping, review status and timestamp. Reject stale inputs and preserve earlier views. Keep transcription corrections and legislative events separately attributable. Reassess references and verification dependencies when structure changes apparent scope.

[Decision 0002](decisions/0002-adjacent-groups.md) extends that model to many disjoint ranges per edition. groups.js validates the original order, exact text and owner for each range. It decorates the rendered blocks after extraction and indexing. A visual group keeps the original citation units. An ordered list uses one validated parent. The edition and SHA-256 of the PDF scope the storage key. Stored block snapshots are checked against the current extraction.

[Decision 0003](decisions/0003-editorial-history.md) adds a local editorial event log. Each type change points to the group revision it replaces. Undo records a reversal and restores the previous revision. The reader replays only consistent histories. Legislative events and imported text remain separate.

[Decision 0004](decisions/0004-repository-editorial-revisions.md) separates private drafts from published structure. Git stores source-bound records in jurisdictions/provincetown. A GitHub Actions publisher checks the registry and complete revision chain and embeds the validated result into both readers. History links to the introducing Git commit. Drafts never upload automatically.
