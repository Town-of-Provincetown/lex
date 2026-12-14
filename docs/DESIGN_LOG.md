# Lex design log

## Start here

Lex is a local, unreviewed prototype for Provincetown. The [build guide](../prototype/README.md) reproduces it without chat attachments. Use [product vision](PRODUCT_VISION.md) for user goals, [architecture](ARCHITECTURE.md) for the proposed system and [roadmap](../ROADMAP.md) for milestones. The [source register](../research/provincetown/SOURCES.md) and [shellfish pilot](../research/provincetown/SHELLFISH.md) document evidence and assumptions.

## December 14, 2026 · Structure across four collections

[Decision 0002](decisions/0002-editorial-history.md) · [Build and tests](../prototype/README.md)

Editors could repair only one list. Structure now opens from the reader and offers collection, topic and passage selectors. Select a contiguous range, preview a type, apply and retype the group. Each edition has a separate local editorial history. Undo restores the prior layout and records the reversal. The legislative timeline and hypothetical amendment remain separate.

**Reproduce** — In General By-Laws § 4-2-1, select only motions 2–4 in reverse. Preview a list, change it to a quotation, reload and undo twice. Follow a child link and compare the parent citation. Desktop and mobile tests cover all four collections, including invalid history and altered previews.

**Next question** — Can a clerk reliably spot when an extracted boundary is wrong or a child deserves its own citation? Review an unnumbered passage and a numbered provision before deciding how to handle exceptions or shared approval.

## December 14, 2026 · Structure mode

[Implementation 2e2ee45](https://github.com/Town-of-Provincetown/lex/commit/2e2ee45) · [Decision 0001](decisions/0001-structure.md)

The eight motions under § 4-2-1 appeared to be independently citable. The editor now lets a reviewer group them in one ordered list, check the parent and exact sequence, apply locally and undo. The interface deliberately limits the experiment to this provision. The Review tab remains a separate hypothetical EV charging amendment.

**Reproduce** — Select Structure, check the motions backwards, preview, apply, open the provision and undo. Run test-structure.cjs for the altered-preview and reload cases. Desktop and mobile checks passed.

**Next question** — Can an editor distinguish a formatting list from independently citable subsections? Try a contrasting example with a clerk before generalizing grouping. Shared review, audit history and handling edits across new editions are still open.

## December 14, 2026 · Reader baseline

[Baseline 7e6dffc](https://github.com/Town-of-Provincetown/lex/commit/7e6dffc) consolidates the earlier local experiments. Their individual steps predate Git tracking.

| User problem | Design response | How to check |
| --- | --- | --- |
| Residents needed quick access to actual law | A compact index and local full-text search replaced PDF-first browsing. The Tools Bid Manager informed styling. | Search Ryder Street and open the matching passage. |
| Switching collections lost context | Keep expandable collections to the left and the law in the center. | Compare § 4-1-1 in the General By-Laws and Parking and Traffic. |
| Printed pagination broke reading flow | Continuous text follows topics and provisions. Keep original offsets for source checks. | Scroll across chapters and watch the breadcrumb. |
| Following references displaced the reader | Preview inline, jump when needed and return to the original passage. | Follow Harbor § 1-3-16 to General By-Laws § 9-4 and return. |
| Readers needed to see incoming citations | The right panel indexes explicit matching passages across four collections. | Inspect Zoning § 5300. Several excerpts may come from the same provision. |

**Still open** — Validate text extraction, tables, inferred headings, citations and accessibility. The reference count cannot establish legal dependency or complete coverage. The Rule Lab simulates the documented examples locally.

## Adding an iteration

Record the date, problem, change, evidence, unresolved question and link to a decision or implementation. Use a relative document link if the commit does not yet exist. Keep testable examples and the reasoning behind changes here. Leave setup details in the build guide.
