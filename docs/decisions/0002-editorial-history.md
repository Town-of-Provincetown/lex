# 0002 · Edit adjacent blocks and retain local editorial history

Accepted for the local prototype on December 14, 2026. This supersedes the single-example restriction in [Decision 0001](0001-structure.md). Its source and citation safeguards still apply.

## Context and options

Editors need to correct reading structure throughout the four editions. Replacing the imported text would break comparison and could change citations. Allowing arbitrary selections could put an exception under a different provision. Saving just the current layout would lose the sequence of decisions.

## Decision

Use the continuous reader’s block order. A selection may include the numbered lead and its children or an unnumbered run. Start a new passage at a topic, new provision or owner change. Isolate detected chapters and source notes, and stop at illustrations. Skip empty blocks and the Harbor map placeholder. These are conservative extraction boundaries, subject to clerk review.

Apply a typed wrapper to adjacent blocks. Reject gaps, partial overlaps and no-op changes. An existing group can change type as a unit. Preserve each child ID and inline reference. Use the unique parent citation when known, otherwise link to the first selected block. Do not infer a new legal section from a heading or list.

Keep a separate local event log for each collection, edition and PDF checksum. Store time, ordered IDs, original strings, owner and type. Derive the prior type by replay. Undo references the most recent outstanding edit in that collection and restores its previous structure. Retain both events. Import a matching legacy motions preference once, recording the import time. Reject inconsistent history as a whole and keep the reader on the source layout.

## Consequences and verification

This history describes one browser’s presentation. It has no authenticated actor, approval or legal effect. Storage failure limits new edits to the current page session. A later edition starts separately. The editor checks for other writes before saving but provides no concurrent editing guarantees.

Run both Structure tests in the [prototype guide](../../prototype/README.md). Check gaps, changed previews, retyping, independent edits, old links, reference previews, reload, undo and invalid saved input. A clerk still needs to evaluate whether grouping changes apparent scope.
