# 0011 · Require staff authorization for Structure

The Library and amendment example are public. Editing source structure is staff work. This supersedes the offline editing workflow in the prototype guide. Earlier exports remain readable.

A signed-in account can create its own team and becomes its owner. Team membership alone would let someone grant themselves access. Migration 0004 therefore adds a separate user flag, false by default. A platform administrator can grant or revoke it in Platform User Administration. Platform administrators have access automatically. Workspace permissions, collection limits and the existing review and publication checks still apply.

Hosted Lex serves the Structure module through the session middleware. The server checks the current account on each module request, structural document write, import and submission creation or reversal. Before opening a previously loaded module the reader checks the session again. Revocation blocks subsequent writes. It cannot recall code or drafts already downloaded to a browser. The public builds omit the editor module. WoodBlock keeps the old deep link for a staff sign-in notice and excludes it from public search and navigation.

Test the admin grant and revocation in tests/e2e/structure-access.e2e.test.js and tests/api/auth.test.js. Test document and module denials in tests/api/documents.test.js. The local grouping tests assemble an editor fixture in memory. Never publish that fixture. Verify the public reader separately with WoodBlock's scripts/structure-test.cjs.
