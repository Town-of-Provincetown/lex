# A municipal code library for residents and staff

The first product question is whether someone can find the right rule and tell which version they are reading. Formal verification adds a second question for selected provisions. Which conclusions follow from the assumptions a reviewer chose?

## A resident looks up a parking restriction

A resident searches for a street name from a phone. Results show the regulation, section, matched text and edition. The reader opens the section in context, checks exceptions and follows a link to the exact PDF page. A shared citation preserves that edition even after an amendment. If the effective date is unknown, the page says so.

[CivicPlus online code hosting](https://www.civicplus.com/municode-codification-software/online-code-hosting/) provides a reference for search, permanent archives, change indicators, comparisons, downloads and subscriptions. Lex should support municipal self-hosting and complete data export. Test portability by restoring one town's library on a fresh installation.

## A clerk receives an amendment

A clerk records the adopting body, vote, supporting records and any required approvals. The editor compares the proposal with the published text and highlights references for review. Staff can correct an extraction error without recording a legislative amendment. A designated publisher releases reviewed text and preserves the previous edition. Drafts stay out of public search.

## A board evaluates a proposal

A board member asks which examples would change under a proposed rule. Show the original and proposed wording beside the affected examples, including unchanged boundary cases. List missing models and unresolved references. A blank report could mean inadequate coverage. Show how many relevant provisions were actually evaluated.

## Design commitments

- Support keyboard use, small screens, text resizing and screen readers. Target WCAG 2.2 AA and test with users.
- Preserve tables, diagrams and exceptions. Provide accessible descriptions and source links where extraction loses meaning.
- Keep public reading and search available without accounts, AI services or a running Lean installation.
- Keep local approval rules configurable. Validate them with each municipality before enabling publication.

## Questions for discovery

Ask residents to locate a restriction and explain its exceptions. Ask the clerk to reconstruct a past amendment using existing records. Ask counsel which evidence establishes an effective date for each type of rule. Record where participants hesitate before adding more features.

## Reader prototype

The first charrette paired a resident library with a hypothetical amendment review and a rule interpretation exercise. A four-column catalog then tested fast, comprehensive lookup. The full index remains available for comparison.

The current reader keeps collections on the left, continuous text in the center and incoming citations on the right. Narrow screens expose those panels on demand. A reader can preview a citation before leaving a provision and return by breadcrumb. The original PDF is supporting evidence. Source pagination stays out of navigation.

Use the Town Tools Bid Manager palette, typography and controls for continuity. McMaster-Carr inspired the compact browse-and-search interaction. Preserve the reading position and keep the law legible when adding tools.

## An editor repairs the reading structure

In Structure, choose a passage in any collection and select adjacent blocks. For example, select the eight motions in General By-Laws § 4-2-1 and preview one ordered list. The inspector shows the parent and whether text and order match. Apply locally, read the result in context and undo. Ask the editor which legal provision they would cite and whether they believe anything was enacted or published. If either answer is unclear, revisit the controls and labels before expanding this workflow.

See [the design decision](decisions/0002-editorial-history.md) for alternatives and limits.
