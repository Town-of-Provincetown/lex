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
