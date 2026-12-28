# Lex design log

## Start here

Lex is an unreviewed web prototype for Provincetown. The [build guide](../prototype/README.md) reproduces it without chat attachments. Use [product vision](PRODUCT_VISION.md) for user goals, [architecture](ARCHITECTURE.md) for the proposed system and [roadmap](../ROADMAP.md) for milestones. The [source register](../research/provincetown/SOURCES.md) and [shellfish pilot](../research/provincetown/SHELLFISH.md) document evidence and assumptions.

## December 28, 2026 · One reader, inside WoodBlock

People reached two versions of Lex. A copied citation opened the one without the Town menu, and a WoodBlock address could not name a passage. [Decision 0013](decisions/0013-woodblock-only.md) keeps the version inside WoodBlock, forwards old links to it and gives each passage, topic and search its own address. Every public page now takes its styles from the Design System. The signed-in screens keep theirs for now.

Open an old link to § 4-10-3 and check that it reaches the same passage in WoodBlock. Copy the citation and open it in a new tab. Search for parking permits, open a result, then go back twice: first to the search, then to the page before it. On a phone, open Collections and References. On the staff site, sign in and group the motions in § 4-2-1. Should a forwarded search result keep its highlighted words?

## December 24, 2026 · Inherit reader controls

Library tabs, copy feedback and search highlights now use shared control roles in WoodBlock. The portable reader keeps local fallbacks so an archived download still works offline. Run the reader tests and change the corner setting in Templates with the catalog open on desktop and phone. Check search, copy a citation and return to the library. Should later archive exports freeze the published theme for each edition?

## December 24, 2026 · Lex Home

Home now names bylaws and regulations explicitly. The footer omits the duplicate Code catalog link on Home. At desktop and phone widths, check that Open the Library still reaches all four collections and the archived edition notice remains visible.

Home introduces the public tools before readers choose a collection. Open the Library, Review or Rule Lab from Home, return through Woodblock’s menu and confirm a citation still opens the requested passage. The [shellfish pilot](../research/provincetown/SHELLFISH.md) illustrates computational law with one undersized quahog among 19 or 20. Lean 4 checked a property of the model. Readers still need to check the official sources and interpret the text. Should Home eventually link to a public, reproducible version of the proof?

## December 24, 2026 · Show Home before loading the reader

[Decision 0012](decisions/0012-staged-home.md) lets people read Home before the archive and search index are ready. Hold the data request, open the Library, then release it and search for parking. Verify that a failed request offers the same destination in the portable reader. Would longer editions benefit from moving index construction to a worker?

## December 24, 2026 · Search results and collection filters

The collection list now shows counts for the current query. Refining the text keeps the active filter, and returning from a match restores focus to the selected passage. Try parking in Parking and Traffic, open a result and return, then search for wetlands in the same collection. Check the option to broaden the search and the separate empty state for no matches across the library. Should a future search include archived editions as an explicit option?

## December 23, 2026 · Continuous Code Reader

Readers need to copy the passage in view without scrolling to the beginning of an edition. Keep the section path, source or results link and citation action together. Align the selected passage after the Woodblock header appears and when column width changes. Preserve printed wording, edition links and grouped citations. Verify Review → § 4-10-3 → Copy citation, switch to § 4-10-2, then test a round trip from Zoning § 5300 through its references. Should readers be able to hide both side panels for uninterrupted reading?

## December 23, 2026 · Public Rule Lab in Woodblock

Rule Lab now shows the undersized count and percentage for each container alongside the two size tests from the [Lean pilot](../research/provincetown/SHELLFISH.md). Display percentages are rounded. Decisions still use whole counts. Test one undersized quahog among 19, among 20, then in the first of two containers of ten. Editing either count returns to one container. Should readers be able to specify their own split?

## December 23, 2026 · Staff Structure and public Review

[Decision 0011](decisions/0011-structure-staff.md) restricts Structure to authorized staff. Test an ordinary account, grant access, open the editor, then revoke access and revisit the route. Public Review compares the source wording with a hypothetical longer EV charging grace period. Check minutes 15, 16, 30 and 31, and follow the source citation. Should Review eventually offer additional examples?

## December 23, 2026 · Structure in WoodBlock

The shared toolbar and fields put collection and topic selection above the locked source. A phone shortcut focuses the format selector. Resizing the source pane realigns the current block, so a change in line wrapping keeps the editor on the selected passage. The static editor retains draft export in the inspector.

Run WoodBlock's scripts/structure-test.cjs against the paired builds. Resize at § 4-2-1, select eight motions, check their text in the preview, go back, apply and undo. Run the standalone Structure and editorial checks for citation scope and saved history. Should the editor remember the last passage between sessions?

## December 23, 2026 · Library in WoodBlock

The Library puts municipal code search above four illustrated collections. WoodBlock supplies the controls, spacing, colors and reading width. The archive warning stays visible on the catalog. Static draft export moves to the footer while browsing. The standalone reader retains its navigation.

Test with WoodBlock's scripts/lex-test.cjs at 1280, 390 and 320 pixels. Filter a parking search, clear it to return to the catalog, and open a passage to copy its standalone citation. On phones, check the collection selector. Should a future version remember that selection when returning from a passage?

## December 23, 2026 · WoodBlock reader

[Decision 0010](decisions/0010-woodblock.md) keeps the catalog and reader in the Town shell. Test Library → Rule lab → Back, search from Review, then copy a citation on desktop and mobile. Should the shell eventually support edition-specific links beyond its current section routes?

## December 20, 2026 · Interrupted publication

A lost upload response can leave a healthy release online. [Railway verification](../scripts/railway-release.sh) checks the new deployment ID around the readiness probe. Pages checks both published files even if the upload response fails. Test with `bash scripts/railway-release.sh test` and `bash scripts/request_test.sh`. A changed deployment during verification still needs investigation.

## December 15, 2026 · Controller visibility

GitHub can acknowledge a release request before its run becomes visible. Retry status reads for a short period and send the request once. Test delayed, missing, denied and failed runs with `bash scripts/request_test.sh`. Are controller lookup delays long enough to warrant reporting them separately?

## December 15, 2026 · Verified branch updates

Direct pushes could advance a branch before the reader was ready. [Decision 0009](decisions/0009-verified-promotion.md) restricts branch updates to the release app. Test by rejecting a direct update, comparing each Railway revision with development and verifying both published files. How long do the extra checks add to each deployment?

## December 15, 2026 · Railway deployment settings

Railway's generated migration omitted the retry limit. The first production preview also proposed detaching the backup volume. [Decision 0008](decisions/0008-railway-iac.md) keeps that mount and checks each plan inside the existing release sequence. Development exposed a persistent builder difference. Leaving Dockerfile detection to Railway and checking the deployment manifest gave a clean development plan. Staging and production previews showed only health check and retry changes. Test by rejecting a mount edit or wrong builder, checking for an empty plan after each deploy, and comparing the live revisions and both Pages files with the tested build.

**Open question** — If a second environment needs an app backup volume, which retention policy should it use?

## December 15, 2026 · Three source branches and an Actions-based reader

The repository had two names for the same production code and a fourth publishing branch. [Decision 0007](decisions/0007-production-and-pages.md) makes `production` the default and keeps the generated reader in a Pages artifact. The original reader and the build from the pinned sources have the same SHA-256 digest. Verify both public files after deployment and try a direct citation with a query and fragment. When will the scoped Railway credentials and initial verified production revision be available for the next automatic release?

## December 14, 2026 · In-app review, Git archive, server-side publication, and enacted amendments (Milestone 3)

Town staff needed to review, approve, reverse, and publish structural layout revisions and enacted legislative amendments entirely inside Lex—with zero GitHub accounts, repository links, or manual JSON copy/paste—while keeping PostgreSQL private drafts, return reasons (`decision_note`), certification notes (`certification_note`), and M2 POST 555 CMR 3.00 workspace data completely isolated from Git and anonymous readers. Milestone 3 adds migration `0003_milestone3_publication.sql` (`public_editions`, `public_provision_versions`, `structure_submissions`, `enacted_amendments`, `publication_jobs`, `verification_flags`), scoped per-collection policies (`allowSelfApproval`, `requireSeparatePublisher`, `requireSeparateAmendmentCertifier`, and per-collection capability overrides in `workspace-service.js`), Git archive versioning and `pending_review` prose exclusion ([Decision 0005](decisions/0005-publication-authority-and-archive.md), `git-archive-service.js`, `jurisdictions/provincetown/*/editions/`), a server-side publication engine (`git-publisher.js`, `publication-service.js` supporting `github_app`, `github_token`, `local_git`, and `disabled` modes with `queued -> committed -> deploying -> verified | failed` durability, startup orphan recovery, atomic reader swap, and `committed_unverified` retry without duplicate commits), three-way enacted amendment reconciliation and future effective-date activation (`enacted-amendment-service.js`), the in-app `#publish` console (`prototype/src/publish-ui.js`), separated Legislative / Editorial / Proofs timelines in the reader (`review-batch.js`, `/api/public/history`), and full retirement of the manual JSON dispatch route in `.github/workflows/editorial.yml`.

**Tradeoffs** — Excluded raw copyrighted municipal prose from Git `editions/<date>/provisions.json` when `redistributionStatus` is `pending_review` (rebuilding prose deterministically from pinned PDFs verified against `text_sha256` while validating full two-version prose rebuilds and renumbering aliases against `tests/fixtures/synthetic-jurisdiction/`). Chose `<a>` and `<button>` edition switchers in `#library` and the History panel so `#library` keeps zero `<select>` elements, and kept `publication_jobs` pre-commit checks synchronous before Git writes so conflicts and policy denials return `403`/`409`/`422` immediately while preserving the last verified reader on post-commit verification failure.

**Check** — Run `npm run build:reader`, `npm run test:reader`, `npm test`, `npm run test:e2e` (including `tests/e2e/m3.e2e.test.js` multi-browser role separation, `g/4-2-1` and `p`/`h`/`z` anonymous checks, reviewed reversal, role revocation, interrupted publication recovery, and enacted amendment lifecycle), `tests/smoke/m3-workflow-parity.test.js`, and `./scripts/verify-backup-restore.sh`.

**Open question** — When Town legal review confirms municipal redistribution rights (`confirmed_public_record`) for each collection, which external GitHub App installation (`GITHUB_APP_*`) or Railway volume bare-Git repository (`LEX_PUBLISH_GIT_DIR`) should be activated on production?

## December 14, 2026 · POST 555 CMR 3.00 regulatory review workspace (Milestone 2)

Town staff and counsel needed to inspect proposed POST Commission regulations (`555 CMR 3.00`), draft alternative municipal amendment proposals with word-level redlines, co-edit simultaneously with offline recovery, anchor review threads and wording suggestions across revisions, compare alternative wording against shared Rule Lab scenarios, and approve fixed revisions for OOXML DOCX counsel handoff—all without exposing private working drafts in the public reader (`prototype/Lex.html`) or `gh-pages`. Lex now adds dedicated M2 PostgreSQL tables (`0002_milestone2_post_review.sql`), Poppler `pdftotext -layout` baseline parsing and audited extraction corrections (`/api/baselines*`), alternative amendment drafting, forking, non-destructive restore, and Myers word-level diffs (`/api/amendments*`), a Causal RGA CRDT + WebSocket collaboration hub (`/ws/amendments/:draftId`, [Decision 0006](decisions/0006-realtime-collaboration.md)), anchored review threads, suggestions, and per-user review cursors (`/api/amendments/:draftId/{threads,suggestions,review-items,review-cursor}`), synthetic Rule Lab scenarios with cross-revision staleness detection and 4-bucket comparison (`/api/rule-lab/*`), fixed-revision approval gates and OOXML tracked-changes DOCX export (`redline.docx`, `clean.docx`, `change-memo.docx`, `manifest.json`), and the authenticated `#post-review` frontend workspace (`prototype/src/post-review-ui.js`, `prototype/src/post-review.css`).

**Tradeoffs** — Chose a zero-dependency Causal RGA sequence CRDT in `collab-crdt.js` rather than Yjs so `prototype/src/build.py` keeps producing a bundler-free single-file `Lex.html` without regressions to anonymous reading. Separated M2 mutable amendment tables from M1 immutable structural overlays (`documents`) so municipal code browsing, `publish.cjs --verify`, and `gh-pages` isolation remain untouched. Kept `includeInternalComments` false and stripped PII/emails/UUIDs from OOXML `w:author` and `docProps/core.xml` by default.

**Check** — Run `npm run test:reader`, `npm test`, `npm run test:e2e`, and `./scripts/verify-backup-restore.sh`, and confirm `#library` has zero `<select>` elements and `scrollWidth === innerWidth` at `1360px` and `390px` while signed-in users can complete the `#post-review` workflow end-to-end.

**Open question** — As the Massachusetts POST Commission publishes revised 555 CMR 3.00 drafts, should superseding baseline imports automatically offer a guided three-way rebase assistant in `#post-review` beyond impact flagging?

## December 14, 2026 · Multi-user Railway backend, backups, and CI-gated cutover

Staff needed to save and resume private Structure drafts across devices, collaborate in scoped workspaces without GitHub accounts, and migrate browser-local work safely onto a backed-up Railway service while preserving anonymous public reading and the `gh-pages` static fallback. Lex now pairs the reader with an Express + PostgreSQL 18 backend (`server/`), local scrypt authentication with optional OIDC SSO, workspace RBAC, optimistic revision concurrency (`expectedRevision` + `idempotencyKey`), autosave/offline state recovery, legacy `lex-draft-export/v1` export/import, redacted JSON logging, daily `03:00 UTC` PostgreSQL backups (`scripts/backup-db.sh` / `scripts/backup-scheduler.js`) with isolated restore verification (`scripts/verify-backup-restore.sh`), CI-gated Railway staging/production deployments (`.github/workflows/ci.yml`, `backup-verify.yml`, `alpha.yml`), and operational runbooks ([Operations](OPERATIONS.md), [Migration & Recovery](MIGRATION_RECOVERY.md), [Cutover Runbook](CUTOVER_RUNBOOK.md)).

**Tradeoffs** — Kept the existing static `gh-pages` reader (`prototype/Lex.html`) completely isolated from PostgreSQL and private drafts, and retained `main`'s manual `editorial.yml` workflow until in-app approval and publication (`#15`, `#19`) replace it. Runtime containers install PostgreSQL 18 client tools (`postgresql-client-18`) so `pg_dump`/`pg_restore` match the Railway PostgreSQL 18 server version.

**Check** — Run `npm run test:reader`, `npm test`, `npm run test:e2e`, and `./scripts/verify-backup-restore.sh` against PostgreSQL 18, and verify `/readyz` on Railway staging and production after deployment.

**Open question** — Once `#15` adds the in-app review and approval queue and `#19` validates end-to-end in-app publication parity, when should `.github/workflows/editorial.yml` be retired?

## December 14, 2026 · Reviewed Structure publication

[Decision 0004](decisions/0004-repository-editorial-revisions.md) lets another browser see an approved edit without sharing local storage. Editors prepare a private comparison and use GitHub to approve publication. The reader shows commit-linked history and offers reviewed reversals. The authenticated handoff needs a copy and paste while the viewer remains static.

**Reproduce** — Run test-shared.cjs to review § 4-2-1, commit it in an isolated repository, verify the result from a separate browser, reject stale input and reverse it. Check the original legislative text and dates throughout.

**Open question** — Which changes need a second approver, and which models depend on those passages?

## December 14, 2026 · Proposed shared editorial history

[Proposal 0004](decisions/0004-repository-editorial-revisions.md) records how to share a clerk’s formatting corrections while preserving the legislative record. Begin with persistent block IDs and source-bound structure files. Test publication and reversal of § 4-2-1 from a second browser. Shared writes are unimplemented. Who approves publication, and how should existing local edits be reconciled?

## December 14, 2026 · Publish each alpha iteration

Reviewers needed the live viewer to follow the development branch. [Release 04ea697](https://github.com/Town-of-Provincetown/lex/commit/04ea697) published the tested reader from 5b6f9a3. Its public bytes matched the local build. The [alpha workflow](../.github/workflows/alpha.yml) now runs on pushes to design/structure-mode and checks the public file against the tested artifact. Source branches still exclude generated Town content.

**Check** — Inspect the build and publish jobs and open [Structure](https://town-of-provincetown.github.io/lex/Lex.html#structure). The live alpha remains an unreviewed extraction. When should releases move to a separate approval process?

## December 14, 2026 · Structural types and editorial history

[Decision 0003](decisions/0003-editorial-history.md) · [Build and tests](../prototype/README.md)

Editors needed to change a saved group’s type and inspect earlier edits. Select a contiguous range, preview a type, apply and retype the group. Each edition has a separate local editorial history. Undo restores the prior layout and records the reversal. The legislative timeline and hypothetical amendment remain separate.

**Reproduce** — In General By-Laws § 4-2-1, select only motions 2–4 in reverse. Preview a list, change it to a quotation, reload and undo twice. Follow a child link and compare the parent citation. Desktop and mobile tests cover all four collections, including invalid history and altered previews.

**Next question** — Can a clerk reliably spot when an extracted boundary is wrong or a child deserves its own citation? Review an unnumbered passage and a numbered provision before deciding how to handle exceptions or shared approval.

## December 14, 2026 · Adjacent groups across collections

[Decision 0002](decisions/0002-adjacent-groups.md) extends the single-example editor to the full reader. Enter Structure from an active passage or browse by collection and topic. A visual group retains its independent links. A list of sibling items can share one citation. Group consecutive provisions starting at General § 4-1-1, Parking § 4-10-1, Harbor § 1-3-16 or Zoning § 5300. Test an intentional gap before confirming.

**Release check** — Testing [the first expanded viewer](https://github.com/Town-of-Provincetown/lex/commit/d8f73c3) exposed a stale selection after Apply. Clear checked blocks even after they become members of a saved group. Regression coverage creates two ranges per collection, reloads, removes the second and confirms the first remains intact.

**Open question** — How should a reviewer reconcile a saved grouping when an imported edition changes? Current storage stays local and checks source identity.

## December 14, 2026 · Shareable viewer

Reviewers needed a URL that works outside the development session. [Publication 5cdb124](https://github.com/Town-of-Provincetown/lex/commit/5cdb124) serves the portable build of c4a7457 on a dedicated GitHub Pages branch. Check the [viewer](https://town-of-provincetown.github.io/lex/Lex.html) and [Structure deep link](https://town-of-provincetown.github.io/lex/Lex.html#structure) in a fresh browser. The public snapshot embeds unreviewed municipal text. Official publication review and shared editorial state remain open.

## December 14, 2026 · Structure mode

[Implementation 2e2ee45](https://github.com/Town-of-Provincetown/lex/commit/2e2ee45) · [Decision 0001](decisions/0001-structure.md)

The eight motions under § 4-2-1 appeared to be independently citable. The editor now lets a reviewer group them in one ordered list, check the parent and exact sequence, apply locally and undo. The interface deliberately limits the experiment to this provision. The Review tab remains a separate hypothetical EV charging amendment.

**Reproduce** — Select Structure, check the motions backwards, preview, apply, open the provision and undo. Run test-structure.cjs for the altered-preview and reload cases. Desktop and mobile checks passed.

**Next question** — Can an editor distinguish a formatting list from independently citable subsections? Try a contrasting example with a clerk before generalizing grouping. Shared review, audit history and handling edits across new editions are still open.

## December 14, 2026 · Reader baseline

[Baseline 7e6dffc](https://github.com/Town-of-Provincetown/lex/commit/7e6dffc) consolidates the earlier local experiments. Their individual steps predate Git tracking.

| User problem | Design response | How to check |
| --- | --- | --- |
| Residents needed quick access to actual law | A compact index and local full-text search replaced PDF-first browsing. The Tools Bid Manager informed styling. | Search Ryder Street and open the matching passage. |
| Switching collections lost context | Keep expandable collections to the left and the law in the center. | Compare § 4-1-1 in the General By-Laws and Parking and Traffic. |
| Printed pagination broke reading flow | Continuous text follows topics and provisions. Keep original offsets for source checks. | Scroll across chapters and watch the breadcrumb. |
| Following references displaced the reader | Preview inline, jump when needed and return to the original passage. | Follow Harbor § 1-3-16 to General By-Laws § 9-4 and return. |
| Readers needed to see incoming citations | The right panel indexes explicit matching passages across four collections. | Inspect Zoning § 5300. Several excerpts may come from the same provision. |

**Still open** — Validate text extraction, tables, inferred headings, citations and accessibility. The reference count cannot establish legal dependency or complete coverage. The Rule Lab simulates the documented examples locally.

## Adding an iteration

Record the date, problem, change, evidence, unresolved question and link to a decision or implementation. Use a relative document link if the commit does not yet exist. Keep testable examples and the reasoning behind changes here. Leave setup details in the build guide.

## December 15, 2026 · Deployment evidence

A missing Railway credential used to produce a successful deployment job. Require a scoped secret and build the pinned extraction cache before the isolated restore test. Verify with backup-verify and the CI suite. Server revision attestation remains open.
