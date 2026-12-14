# Local reader prototype

Run from this directory with Python 3.10+, PyMuPDF, Pillow, Poppler's pdftotext and Tesseract on PATH. The importer downloads four pinned Town PDFs, verifies SHA-256 digests and page counts and generates local JSON. Run it without Python optimization so verification is enabled.

```sh
python src/import.py
python src/build.py
```

Open Lex.html for a portable copy or serve index.html with figures/ for smaller initial loads. Rebuild after source edits. PDFs, extracted text, illustrations and builds stay outside Git pending redistribution review. Inter and Lucide notices are in src/shell.html.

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

Open a passage in the reader and choose **Structure**. Use Collection, Topic and Passage to move elsewhere. For the original example, open General By-Laws § 4-2-1 and choose **Select all 8 child blocks**. The numbered lead can also be selected separately.

Select consecutive blocks in either order or Shift-click a range. Choose an ordered list, unordered list, paragraph group or quotation. A single block can also become a heading, paragraph or note. Preview the exact text, apply and choose **Read in context**. Choose **Edit** above a group to change its type. Partial overlaps and selections spanning separate provisions are unavailable.

**Editorial history** shows changes and reversals for the selected collection and edition. Choose an entry to locate its blocks. **Undo last edit** restores the prior structure, even after reload when browser storage is available. Opening a local file may limit storage. No edits enter the source edition or legislative history.

Run both checks from this directory.

```sh
node src/test-structure.cjs
node src/test-editorial.cjs
```

See [Decision 0002](../docs/decisions/0002-editorial-history.md) for boundaries and persistence.
