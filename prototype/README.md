# Local reader prototype

Run from this directory with Python 3.10+, PyMuPDF, Pillow, Poppler's pdftotext and Tesseract on PATH. The importer downloads four pinned Town PDFs, verifies SHA-256 digests and page counts and generates local JSON. Run it without Python optimization so verification is enabled.

```sh
python src/import.py
python src/build.py
```

Open Lex.html for a portable copy or serve index.html with figures/ for smaller initial loads. Rebuild after source edits. Keep PDFs, extraction caches, illustrations and builds out of source branches. Inter and Lucide notices are in src/shell.html.

Run these smoke checks with Node, Playwright and /usr/bin/chromium. The tests intercept local requests and use both builds.

```sh
node src/check.cjs
node src/test-reader.cjs
node src/test-links.cjs
```

## Where to work

- shell.html holds navigation, shared styles, Review and Rule Lab. build.py combines it with the modules and assets.
- catalog.js holds topic anchors, routing and passage search. Numeric offsets refer to the pinned source editions.
- provisions.js recognizes headings and citations, scopes identifiers by collection, and renders previews and breadcrumbs.
- stream.js joins likely continuations, renders one continuous collection and indexes incoming citations. Counts represent matching source passages. Implicit dependencies are outside this index.

The reader uses automated extraction. Review line joins, superscripts, tables, headings and reference targets before relying on them. Review shows a hypothetical change. Rule Lab calculates example outcomes locally.

## Try Structure

Choose **Structure** while reading to start at the active block, or open the direct Structure link for § 4-2-1. Choose a collection and topic, then check adjacent blocks. Shift-click the last checkbox for a range or check both endpoints and choose **Select everything between**. Use **Visual group** to retain separate citations. **Ordered list** requires children of one provision. Preview, apply and follow the Library link to verify the result. Choose a saved group to undo it.

Select a saved group to change its structural type. Lists share a parent citation. Quotations stay within one topic and owner. A single block can be a heading, paragraph or note. **Private draft history** shows local changes and reversals. Undo restores the previous type or removes the initial grouping. Run `node src/test-editorial.cjs` for history and type changes. See [Decision 0003](../docs/decisions/0003-editorial-history.md).

## Publish a reviewed change

1. Sign in to hosted Lex (`#account`), open a team workspace draft (`#drafts`), and apply changes in **Structure** (`#structure`). Undo, redo, and server revisions stay private to the workspace until submitted.
2. Choose **Review for publication**. Check the per-provision before and after comparison, select the target team workspace, enter a public editorial note, and click **Submit for review** (`POST /api/submissions`).
3. A workspace reviewer (distinct from the editor/submitter when `allowSelfApproval` is false) inspects the comparison in **Review & Publication** (`#publish`), optionally enters a private workspace return reason (`decision_note`) to return for changes, or approves the fixed revision digest.
4. A separate workspace publisher confirms the public municipal audience banner (`Public municipal code — visible to all residents and anonymous visitors`) and triggers **Confirm & publish live** (`POST /api/publications`). Lex validates authority and base revision, writes `jurisdictions/provincetown/**` via the configured release adapter (`github_app`, `github_token`, or `local_git`), rebuilds the reader atomically, and verifies `/Lex.html` before marking the job `verified`.
5. In the static offline reader (`file://`, `lex.local`, `*.github.io`), **Review for publication** offers local validation (`Validate change locally`) and notes that review submission and publication require signing in to hosted Lex. The legacy manual JSON batch dispatch workflow (`.github/workflows/editorial.yml`) is retired.
6. To reverse a published revision, open **History** on an affected passage, choose **Propose reversal**, submit with a new public note, and complete workspace review, approval, and publication in `#publish`. For stale drafts, reload and reconcile against the current published version.

Use a full Git checkout for regression tests: run `python3 src/build.py --baseline` before the five original suites and `node src/test-shared.cjs`. Then run `python3 src/build.py` and `node src/publish.cjs --verify` (or `npm run test:reader` from the repo root) to validate the actual published edition. `build.py` also accepts `--out-dir` and `--jurisdiction-dir` for isolated server-side builds. Never deploy baseline fixtures. See [Decision 0004](../docs/decisions/0004-repository-editorial-revisions.md) and [Decision 0005](../docs/decisions/0005-publication-authority-and-archive.md).

## Public prototype

[Lex viewer](https://town-of-provincetown.github.io/lex/Lex.html) · [Structure exercise](https://town-of-provincetown.github.io/lex/Lex.html#structure)

Every push to `design/structure-mode` triggers [Deploy Lex alpha](../.github/workflows/alpha.yml). This is the production branch for the alpha. The workflow imports the pinned editions, builds both readers and runs six suites including desktop, mobile and cross-browser publication checks. A failed build or test leaves the last deployment in place. When pushes overlap, only the latest branch tip is eligible to publish.

GitHub Pages serves the root of `gh-pages`. The publish job replaces only Lex.html, preserving .nojekyll and the index.html redirect with its query and fragment. It requests a Pages build when the live reader differs and compares public bytes with the tested artifact. Check the [workflow runs](https://github.com/Town-of-Provincetown/lex/actions/workflows/alpha.yml) before reporting a release. Browser-local editorial changes remain private to that browser.
