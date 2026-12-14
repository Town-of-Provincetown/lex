# 0003 · Edit adjacent blocks and retain local editorial history

Accepted for the local prototype on December 14, 2026. This extends [Decision 0002](0002-adjacent-groups.md) with typed edits and history. Its source and citation safeguards still apply.

[Decision 0004](0004-repository-editorial-revisions.md) extends private drafts with reviewed publication.

## Context and options

Editors need to correct reading structure throughout the four editions. Replacing the imported text would break comparison and could change citations. Allowing arbitrary selections could put an exception under a different provision. Saving just the current layout would lose the sequence of decisions.

## Decision

Use the continuous reader’s block order. Visual groups can span provisions and topics while retaining each citation. Ordered and unordered lists require sibling blocks under one unambiguous parent and cite that parent. A quotation stays within one topic and owner. Single blocks can become headings, notes or paragraphs without creating a new legal section.

Reject gaps, partial overlaps and no-op changes. An existing group can change type as a unit. Preserve each child ID and inline reference.

Keep a separate local event log for each collection, edition and PDF checksum. Store time, ordered IDs, original strings, owner and type. Derive the prior type by replay. Undo references the selected group’s active edit or the most recent outstanding edit in that collection and restores its previous structure. Retain both events. Import matching legacy groups or the original motions preference once, recording the import time. Reject inconsistent history as a whole and keep the reader on the source layout.

## Consequences and verification

This history describes one browser’s presentation. It has no authenticated actor, approval or legal effect. Storage failure limits new edits to the current page session. A later edition starts separately. The editor checks for other writes before saving but provides no concurrent editing guarantees.

Run both Structure tests in the [prototype guide](../../prototype/README.md). Check gaps, changed previews, retyping, independent edits, old links, reference previews, reload, undo and invalid saved input. A clerk still needs to evaluate whether grouping changes apparent scope.
