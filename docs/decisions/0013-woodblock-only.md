# 0013 · Open the public reader only in WoodBlock

This supersedes the portable reader in decisions [0010](0010-woodblock.md) and [0012](0012-staged-home.md). It also supersedes the part of 0010 that kept citations and searches out of the WoodBlock address.

## Context

Lex had two public versions: one inside WoodBlock and one that worked alone or as a downloaded file. Each needed its own navigation, controls and styles, and every change was drawn twice. A copied citation opened the second version, so a reader who followed it lost the Town menu. A WoodBlock address held only the section, so it could not name a passage.

The staff site on Railway builds the same reader. Staff sign in there to edit, review and publish.

## Options

1. Keep both versions and move only the embedded one to the Design System.
2. Bundle a copy of the shared styles into a downloadable file.
3. Keep one public version inside WoodBlock and forward every old link to it.

## Decision

Choose option 3. The Town retired the version of Lex that works outside WoodBlock and offline.

- The Pages site opens in WoodBlock. `/lex/` and `/lex/Lex.html` forward an old link to the same passage, topic, search or section. There is no copy to download.
- [links.js](../../prototype/src/links.js) translates between Lex's own hash and a WoodBlock path. A passage is `catalog/p-2026-11-09/4-10-3`. Copy citation and the link beside each passage give the WoodBlock address.
- WoodBlock owns the history. Lex reports each new passage, topic and search, so Back and a bookmark return to it.
- Public pages take every style from the [Design System](https://town-of-provincetown.github.io/design-system/kit/). They have no stylesheet of their own. Both sites load the published kit.
- The signed-in screens keep their styles in staff.css, limited to `[data-staff]`. They move to the Design System later.
- The staff site still serves the reader at `/` and `/Lex.html`. Publication checks compare that file. Its links stay on the staff site.

## Consequences

A search link holds letters, digits and hyphens, so punctuation in a search is lost. A forwarded search result opens its passage without the highlighted words. Reading needs a connection. If the Design System is unavailable, the reader shows plain text.

Drafts that a browser saved on the Pages site are still there. **Export drafts** at the foot of each page, and the old `#export-drafts` link, still reach them. A file someone downloaded before keeps working as it was.

## Verification

Run the reader suites, `npm test` and `npm run test:e2e`. The smoke tests open each kind of old link. Run WoodBlock's scripts/lex-test.cjs, lex-startup.cjs and structure-test.cjs against a fresh Pages build. After release, open an old citation and confirm that it reaches the same passage in WoodBlock.
