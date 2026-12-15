# Lex

Lex is a proposed open-source municipal code library. A resident should be able to find a rule, share a stable citation and check the source. A clerk should be able to show what changed and when. For selected rules, a reviewer should be able to test how different interpretations affect the same facts.

Provincetown, Massachusetts is the first proposed implementation. This repository contains a [local reader prototype](prototype/README.md), product plans and research documentation. The working Lean experiment lives in the [original pilot](https://github.com/Town-of-Provincetown/tools/tree/3b6ea7dcd25d50aa15d5a4d9da19838702d8ff52/lex-lean). [Open the interactive prototype](https://town-of-provincetown.github.io/lex/Lex.html). It serves unreviewed archived text and saves grouping preferences in the viewer’s browser.

## Start here

- [Design log](docs/DESIGN_LOG.md) connects prototype iterations to decisions, tests and open questions.
- [Prototype guide](prototype/README.md) explains how to build the reader and try Structure mode.

- [Product vision](docs/PRODUCT_VISION.md) describes the public and staff workflows.
- [Roadmap](ROADMAP.md) defines a first demonstration and how to evaluate it.
- [Architecture and data model](docs/ARCHITECTURE.md) explains how citations, versions and proofs fit together.
- [Shellfish research](research/provincetown/SHELLFISH.md) shows why one undersized quahog in a container of twenty matters.
- [Source register](research/provincetown/SOURCES.md) identifies the four municipal editions used for planning.

## Release status

Lex is developed in public. An open-source release is planned. The Town still needs to choose a software license, review redistribution rights for source documents and identify maintainers. No license has been selected. The research does not determine anyone's legal obligations.

**Alpha** by owner decision on December 15, 2026. The reader and editorial workflows are experimental. Required deployments fail without the environment secret RAILWAY_TOKEN. Explicitly setting RAILWAY_DEPLOY_ENABLED=false skips the deployment jobs. A healthy reader or readiness probe alone does not attest to a server revision. Automatic three-stage promotion and recovery remain unverified.

The development workflow targets lex-development, lex-staging and lex, respectively. Set LEX_DEVELOPMENT_URL in the development environment. Each target uses its own project token. Production requires a verified prior /readyz revision matching the production branch before rollout. An operator must establish the initial verified baseline if that evidence is absent. Recovery permits presentation-only changes with unchanged data writers and starts the previous server without migration or seed commands. Never reverse the database. The [Pages workflow](.github/workflows/alpha.yml) publishes the tested static reader from `production` after verifying the running revision.

## Branches

`production` is the default branch. Send new work to `development`. CI tests that commit, deploys to development, then advances `staging` and `production` as each deployment is verified. A Git commit alone does not establish which revision is running. See [operations](docs/OPERATIONS.md#4-branching-ci-gating--release-mapping) for deployment checks.
