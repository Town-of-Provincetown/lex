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

Select a saved group to change its structural type. Lists share a parent citation. Quotations stay within one topic and owner. A single block can be a heading, paragraph or note. **Editorial history** shows changes and reversals for the selected collection and edition. Undo restores the previous type or removes the initial grouping. Run `node src/test-editorial.cjs` for history and type changes. See [Decision 0003](../docs/decisions/0003-editorial-history.md).

Groups are local to this browser. A storage warning means changes last until reload. Run `node src/test-structure.cjs` to test the editor. See [Decision 0002](../docs/decisions/0002-adjacent-groups.md).

## Public prototype

[Lex viewer](https://town-of-provincetown.github.io/lex/Lex.html) · [Structure exercise](https://town-of-provincetown.github.io/lex/Lex.html#structure)

GitHub Pages serves the root of the gh-pages branch. Lex.html embeds the four archived editions and illustrations. The small index.html redirects to it with the query and fragment intact. Keep .nojekyll. Source commits do not automatically update the published snapshot. For an authorized update, rebuild, run the checks, replace only Lex.html on gh-pages and document the source commit. Verify the deployment result and compare the public bytes to the tested file. Each browser retains its own editorial preference.
