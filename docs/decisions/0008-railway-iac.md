# 0008 · Railway application settings

Accepted December 15, 2026.

## Context and options

[Railway retires its per-service configuration files](https://docs.railway.com/infrastructure-as-code#migrating-from-config-as-code) on January 1, 2027. The previous deployments detected the Dockerfile but reported no platform health check and ten retries. Dashboard settings alone would leave the release intent outside Git. Importing the entire project would also give application releases control over PostgreSQL.

## Decision

Use a named `lex` partial in [railway.ts](../../.railway/railway.ts). Pin the project and match each environment by name and ID. Declare the app, its existing replica placement and the production backup mount. Keep variables unmanaged. Use the Dockerfile, a 60-second `/readyz` health check and five retries on failure.

Use [Railway's Dockerfile detection](https://docs.railway.com/builds/dockerfiles). Explicitly setting `DOCKERFILE` left a perpetual plan difference in development because the service retained `RAILPACK`. Verify the effective builder in each new deployment manifest before promotion.

Run the [plan check](../../.railway/check-plan.mjs) inside each deployment job with its own environment token. Apply the saved plan under the existing release gates. Changes beyond app health checks and restart policy stop the release. A configuration deployment may restart the prior revision before the new upload. Production holds cover both operations.

## Consequences and verification

No service had a stored config file path to clear. Apply settings before the first upload without the old file. A clean plan needs no update on later pushes. Keep infrastructure changes outside the automatic recovery allowlist. Check all three plans, active service and volume IDs, database deployments, readiness revisions and [Pages publication](0007-production-and-pages.md) after rollout.
