# 0009 · Verified promotion

A direct Git push could mark untested code as released. Requiring a human to merge every release would stall automatic Alpha promotion. A dedicated app now advances staging and production after a locked workflow checks the active release, the previous branch tip and Railway readiness. The production hold and recovery checks still run in the deployment job. The app key stays in the controller environment.

Follow the [Town release procedure](https://github.com/Town-of-Provincetown/.github/tree/production/release). Verify direct push rejection, matching development, staging and production revisions, and publication of the reader. If the controller fails, check the live revision and the hold before attempting another release.
