# Working on Lex

Before choosing a branch or editing, read the [Town CI/CD standard](https://github.com/Town-of-Provincetown/.github/blob/production/CI-CD-standard.md) on `production`. State the standard revision, applicable level and release route. Recheck before pushing or merging. Stop the release if the standard is unavailable or conflicts with local instructions.

Start with [the design log](docs/DESIGN_LOG.md) for the current prototype, decisions and open questions. Check the current branch, working tree and recent commits. The [product vision](docs/PRODUCT_VISION.md) describes users and workflows. The [architecture](docs/ARCHITECTURE.md) covers proposed records and responsibilities. The [prototype guide](prototype/README.md) gives build and test commands.

## Preserve meaning

- Treat source edition, legal text, editorial structure, publication and model verification as distinct. Read [Decision 0001](docs/decisions/0001-structure.md) before changing the editor or citation behavior.
- Preserve the original sequence, printed labels, citation scope and existing deep links. Check ambiguous matches against the [source register](research/provincetown/SOURCES.md). Document uncertainty.
- Work in prototype/src. Rebuild both outputs and test affected workflows on desktop and mobile. Keep generated Town content out of source branches. Open a checked PR against current production. The reader follows verified Railway production. Confirm the Deploy Lex alpha workflow succeeds and verify the public reader. Use the production branch for GitHub Pages deployments through Actions. See the build guide for verification.

## Leave context with the change

When committing a meaningful iteration, include the user problem, behavior change, tradeoffs and checks in the commit body or linked design note. Update the relevant living document in the same change. Add a dated entry to the design log with the test case and outstanding question. For enduring decisions, add a numbered record under docs/decisions with context, options, decision, consequences and verification. Mark superseded decisions and link to their replacements rather than rewriting history. Distinguish proposals from tested behavior.
