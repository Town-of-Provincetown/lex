# Provincetown source register

Pinned to `Town-of-Provincetown/data-catalog` release `v1.0.0` (canonical edition `2026-12-14.1`) via `prototype/src/catalog-pin.json` (`law.source-editions`, `law.bylaws-general`, `law.bylaws-zoning`, `law.regs-harbor`, `law.regs-parking`).

The [December 13, 2026 archive](https://github.com/Town-of-Provincetown/tools/tree/bfc1b53fb6b0c03f7140e9712c6903fa5fd53536/lex-lean/regulations_source) contains four Town PDFs totaling 353 pages. The links below point to the Town's live copies. The dates identify archived cover revisions. Legal effective dates remain unverified (`null`) and require separate evidence.

| Source | Catalog ID (`2026-12-14.1`) | Cover Revision | Effective Date | Pages |
| --- | --- | --- | --- | ---: |
| [General By-Laws](https://www.provincetown-ma.gov/DocumentCenter/View/2424/Complete-General-By-Laws) | `law.bylaws-general` | 2026-10-05 | `null` (unverified) | 102 |
| [Zoning By-Laws](https://www.provincetown-ma.gov/DocumentCenter/View/20827/2026-06-30---Zoning-Bylaw---Jun-30-2026) | `law.bylaws-zoning` | 2026-06-30 | `null` (unverified) | 138 |
| [Parking and Traffic](https://www.provincetown-ma.gov/DocumentCenter/View/41/Traffic-and-Parking-Rules--Regulations) | `law.regs-parking` | 2026-11-09 | `null` (unverified) | 58 |
| [Pier, Mooring and Harbor](https://www.provincetown-ma.gov/DocumentCenter/View/218) | `law.regs-harbor` | 2022-05-09 | `null` (unverified) | 55 |

Run `sha256sum -c SHA256SUMS` in the linked archive directory or `python3 prototype/src/import.py --verify-only`. A mismatch calls for comparing editions before import. Keep both versions and record the retrieval date. Check the [Harbor and Pier index](https://www.provincetown-ma.gov/764/Rules-and-Regulations) for supplemental rules.

The [shellfish pilot](SHELLFISH.md) draws on additional sources in the [original research folder](https://github.com/Town-of-Provincetown/tools/tree/3b6ea7dcd25d50aa15d5a4d9da19838702d8ff52/lex-lean/sources). The General By-Laws appear in both collections.
