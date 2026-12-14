# 0001 · Keep editorial grouping separate from legal revisions

Accepted for the prototype on December 14, 2026. Production approval and legal review remain open.
[Decision 0002](0002-editorial-history.md) supersedes the single-example restriction and extends local undo and history.

## What prompted this

The continuous reader treated each of the eight numbered motions under General By-Laws § 4-2-1 as a separately linkable paragraph. The numbering expresses precedence within a single provision. Independent link controls made the motions look like new subsections and suggested that correcting their display might amend the law.

## Decision

Make Structure a separate editor. It can attach an ordered-list description to the existing parent and its child IDs. The exact imported wording, punctuation, numbering and order remain fixed. A textual error needs a separate transcription review. A proposed change to enacted language belongs in the amendment workflow.

For this experiment, show the original eight blocks, allow selection in any order, preview in source order and check every rendered string before applying. Render one semantic ordered list with the original numeric labels. The reader exposes one citation for § 4-2-1. Keep child IDs for search, legacy links and selection. Undo removes the grouping.

## Alternatives and consequences

- Joining the eight strings into one paragraph loses list semantics and makes comparison and undo more difficult.
- Treating every numeral as a legal subsection invents a hierarchy. Some other numbered lists may contain citable subprovisions. Review them individually.
- A general rich-text editor would let reviewers change the source during a structural correction. This prototype provides only a constrained grouping operation.

A preserved string does not establish that a grouping is legally correct. Moving an exception under a different parent could change its apparent scope. Production changes need evidence, editorial history and a reviewer. A changed structure may also require rechecking dependent models.

## Boundaries and verification

The implementation covers only the October 5, 2026 General By-Laws example. It checks the parent, eight consecutive source blocks, their labels and the next provision. Persistence is browser-local and scoped to the edition, source checksum and ordered identifiers. There is no shared revision, actor authentication or public release.

Run `node src/test-structure.cjs` from prototype/. The test selects in reverse, rejects partial selection and an altered preview, checks one list and one parent citation, reloads and undoes. It compares serialized source text and all General By-Laws block IDs and text before and after. This verifies the transformation against the imported text. Accuracy of the extraction itself remains a separate review.
