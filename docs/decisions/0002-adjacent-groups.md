# 0002 · Group adjacent blocks across the library

December 14, 2026 · Accepted for the prototype. Extends [0001](0001-structure.md) beyond the eight motions while preserving its editorial boundary.

## Context

Reviewers need to correct presentation anywhere in all four collections. The printed number on a list item can look like a provision number. Automatically merging every selection under its first block could erase independent citations or imply that a neighboring rule is subordinate.

## Decision

An editor can select a contiguous range in one collection's continuous reading order. Two or more blocks can form a visual group, even across topic boundaries. Preserve the text, links, headings, figures and individual legal identifiers. A semantic ordered list requires unnumbered children of a single unambiguous provision in the same topic. Preserve the printed labels and cite that parent. Block IDs remain searchable and addressable.

Selections can be made in reverse. Gaps require explicit correction. An overlap requires undoing the existing grouping first. Preview the exact sequence and compare it again on Apply. Store separate browser-local groupings by collection, source digest and edition. Validate the ordered block snapshots on reload. The original § 4-2-1 preference migrates when the edition and item IDs match.

## Consequences

The editor never mutates the collection or changes the reference graph. It does not infer legal scope, merge text, sync edits between browsers or implement a shared editorial history. An editor can undo individual saved groups independently. Old snapshots that no longer match are ignored. Production needs reviewer attribution, reconciliation of stale groups and conflict handling across concurrent edits.

## Verification

Run the prototype structure tests. Compare rendered text with the source, try a selection gap and a tampered preview, group three blocks in each collection and reload. Check that a numbered provision still retains its citation and that the original motion list still cites § 4-2-1.
