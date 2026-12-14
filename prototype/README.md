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

1. Apply changes to your private draft. Undo and redo are local. Save draft uses browser storage. A storage warning means changes last until reload.
2. Choose **Review for publication**. Check the before and after types for each provision and enter a public note. Prepare and copy the reviewed batch. It contains IDs and structural changes only, plus the note and source identifiers.
3. Choose **Open GitHub** and **Run workflow** on main. Paste the batch, confirm approval and run. This requires repository write access. Only submit changes intended for public release. The approving account becomes the attributed publisher.
4. Check the [publication run](https://github.com/Town-of-Provincetown/lex/actions/workflows/editorial.yml). A commit alone does not confirm deployment. After verification, reload the reader in another browser and open **History**. To reverse a batch choose **Restore previous**, review the inverse and submit it with a new note.
5. For stale changes, reload and compare the earlier draft. Re-select any conflicting ranges against the current version. Existing local preferences stay private unless explicitly submitted.

Use a full Git checkout for commit links. For regression tests run `python src/build.py --baseline` before the five original suites and `node src/test-shared.cjs`. Then run `python src/build.py` and `node src/publish.cjs --verify` to validate the actual published edition. Never deploy baseline fixtures. See [Decision 0004](../docs/decisions/0004-repository-editorial-revisions.md).

## Public prototype

[Lex viewer](https://town-of-provincetown.github.io/lex/Lex.html) · [Structure exercise](https://town-of-provincetown.github.io/lex/Lex.html#structure)

Every push to `design/structure-mode` triggers [Deploy Lex alpha](../.github/workflows/alpha.yml). This is the production branch for the alpha. The workflow imports the pinned editions, builds both readers and runs six suites including desktop, mobile and cross-browser publication checks. A failed build or test leaves the last deployment in place. When pushes overlap, only the latest branch tip is eligible to publish.

GitHub Pages serves the root of `gh-pages`. The publish job replaces only Lex.html, preserving .nojekyll and the index.html redirect with its query and fragment. It requests a Pages build when the live reader differs and compares public bytes with the tested artifact. Check the [workflow runs](https://github.com/Town-of-Provincetown/lex/actions/workflows/alpha.yml) before reporting a release. Browser-local editorial changes remain private to that browser.
