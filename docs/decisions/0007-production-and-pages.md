# 0007 · Production and GitHub Pages

Accepted December 15, 2026.

## Context and decision

The original default branch and the new production branch pointed to the same commit. The public reader lived on a separate branch with its own generated history. Keeping those branches would leave two possible release targets and require write access to repository contents for each Pages update.

Use `production` as the default. Develop on `development` and verify through `staging`. Use the GitHub Actions source for Pages. Keep generated municipal text out of source branches. Only the deployment job needs Pages and identity token write permissions.

## Consequences and verification

A successful development push starts the Pages workflow on the default branch after CI completes. Require matching commits in CI, GitHub production and the running server before changing public files. A manual run may republish the same bytes during hosting changes. Compare both public digests before and after that transfer. Test `/lex/?view=reader#code/2026-10-05/g/4-2-1` and confirm the query and citation survive the redirect.

Keep the old Pages branch until the Actions deployment succeeds and both public files match. Preserve the last generated commit under a tag for recovery. A Git branch synchronization alone makes no claim about the running Railway revision.
