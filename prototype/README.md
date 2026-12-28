# Local reader prototype

Run from this directory with Python 3.10+, PyMuPDF, Pillow, Poppler's pdftotext and Tesseract on PATH. The importer downloads four pinned Town PDFs, verifies SHA-256 digests and page counts and generates local JSON. Run it without Python optimization so verification is enabled.

```sh
python src/import.py
python src/build.py
```

The staff server serves both builds: index.html with figures/, and Lex.html, which holds its figures and is the file that publication checks. The public reader opens in WoodBlock from the staged site below. Public pages load their styles from the published Design System, so both need a connection. Rebuild after source edits. Keep PDFs, extraction caches, illustrations and builds out of source branches. The Lucide notice is in src/shell.html.

Run these smoke checks with Node, Playwright and /usr/bin/chromium. The tests intercept local requests and use both builds.

```sh
node src/check.cjs
node src/test-reader.cjs
node src/test-links.cjs
```

## Where to work

- shell.html holds the page around every screen. Public pages use Design System classes that begin with `wb-` and have no styles here. staff.css holds the styles of the signed-in screens and applies only inside `[data-staff]`. links.js translates between Lex's hash and a WoodBlock path, and woodblock.js connects the two. Change the screen with `goTo()`. home.js introduces Lex at the root and #home. The collection index lives at #catalog and the older #library reader link still works. review.js and lab.js render public Review and Rule Lab. build.py combines it with the modules and assets.
- catalog.js holds topic anchors, routing and passage search. Numeric offsets refer to the pinned source editions.
- provisions.js recognizes headings and citations, scopes identifiers by collection, and renders previews and breadcrumbs.
- stream.js joins likely continuations, renders one continuous collection and indexes incoming citations. Counts represent matching source passages. Implicit dependencies are outside this index.

The reader uses automated extraction. Review line joins, superscripts, tables, headings and reference targets before relying on them. Review shows a hypothetical change. Rule Lab calculates example outcomes locally.

## Staff access to Structure

Run the hosted server with migration 0004 applied. In **Account → Platform User Administration**, a platform administrator selects **Grant Structure access** for an active staff account. Choose **Revoke Structure access** to withdraw the grant. Platform administrators have access by default. Reload the signed-in reader after a grant. Team and collection permissions still apply. See [Decision 0011](../docs/decisions/0011-structure-staff.md).

Choose **Structure** while reading to start at the active block, or open the direct Structure link for § 4-2-1. Choose a collection and topic, then check adjacent blocks. Shift-click the last checkbox for a range or check both endpoints and choose **Select everything between**. Use **Visual group** to retain separate citations. **Ordered list** requires children of one provision. Preview, apply and follow the Library link to verify the result. Choose a saved group to undo it.

Select a saved group to change its structural type. Lists share a parent citation. Quotations stay within one topic and owner. A single block can be a heading, paragraph or note. **Private draft history** shows local changes and reversals. Undo restores the previous type or removes the initial grouping. Run `node src/test-editorial.cjs` for history and type changes. See [Decision 0003](../docs/decisions/0003-editorial-history.md).

## Publish a reviewed change

1. Sign in to hosted Lex (`#account`), open a team workspace draft (`#drafts`), and apply changes in **Structure** (`#structure`). Undo, redo, and server revisions stay private to the workspace until submitted.
2. Choose **Review for publication**. Check the per-provision before and after comparison, select the target team workspace, enter a public editorial note, and click **Submit for review** (`POST /api/submissions`).
3. A workspace reviewer (distinct from the editor/submitter when `allowSelfApproval` is false) inspects the comparison in **Review & Publication** (`#publish`), optionally enters a private workspace return reason (`decision_note`) to return for changes, or approves the fixed revision digest.
4. A separate workspace publisher confirms the public municipal audience banner (`Public municipal code — visible to all residents and anonymous visitors`) and triggers **Confirm & publish live** (`POST /api/publications`). Lex validates authority and base revision, writes `jurisdictions/provincetown/**` via the configured release adapter (`github_app`, `github_token`, or `local_git`), rebuilds the reader atomically, and verifies `/Lex.html` before marking the job `verified`.
5. The static reader supports public Review and legacy draft export. Staff editing, import and publication require hosted Lex. The legacy manual JSON batch dispatch workflow (`.github/workflows/editorial.yml`) is retired.
6. To reverse a published revision, open **History** on an affected passage, choose **Propose reversal**, submit with a new public note, and complete workspace review, approval, and publication in `#publish`. For stale drafts, reload and reconcile against the current published version.

Use a full Git checkout for regression tests: run `python3 src/build.py --baseline` before the five original suites and `node src/test-shared.cjs`. Then run `python3 src/build.py` and `node src/publish.cjs --verify` (or `npm run test:reader` from the repo root) to validate the actual published edition. `build.py` also accepts `--out-dir` and `--jurisdiction-dir` for isolated server-side builds. Never deploy baseline fixtures. See [Decision 0004](../docs/decisions/0004-repository-editorial-revisions.md) and [Decision 0005](../docs/decisions/0005-publication-authority-and-archive.md).

## Public prototype

[Lex](https://town-of-provincetown.github.io/woodblock/#/lex) · [Review example](https://town-of-provincetown.github.io/woodblock/#/lex/review)

Follow the Direct Alpha production PR procedure in the repository README. After [Lex CI & Deploy](../.github/workflows/ci.yml) succeeds, [Deploy Lex alpha](../.github/workflows/alpha.yml) runs from the default branch, `production`. It checks that the tested revision matches the production branch and running Railway server. The build imports the pinned editions, tests both readers on desktop and mobile, and verifies the approved edition in a fresh browser.

GitHub Pages uses the GitHub Actions source. Build a fresh site from this directory with `python src/build.py --pages-dir /path/to/empty/site`. The root and Lex.html forward old links to the same place in WoodBlock. See [Decision 0013](../docs/decisions/0013-woodblock-only.md). In WoodBlock the root renders Home first, then loads reader.js and requests figures as needed. The publish job compares the entry, the forwarding page, manifest, reader script and figures with the tested build. A manual run on `production` can republish only byte-identical files. Check [workflow runs](https://github.com/Town-of-Provincetown/lex/actions/workflows/alpha.yml) before reporting a release. Browser-local editorial changes remain private to that browser.
