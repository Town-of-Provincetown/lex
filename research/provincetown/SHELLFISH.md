# When does a local size rule change the result?

The pilot proves that two readings agree for every nonempty container with fewer than twenty quahogs. Twenty is the first possible disagreement. The experiment concerns possession of wild recreational quahogs and tests only size.

## Translation into Lean

[322 CMR 6.20](https://www.mass.gov/doc/322-cmr-6-regulation-of-catches/download) supplies the state test in the model. Each separate container is a batch. Count hinge widths below one inch using integer thousandths. If n is the batch size and s the undersized count, the modeled state test is `20 × s ≤ n`. This avoids rounding a percentage.

[Provincetown recreational rule 3](https://www.provincetown-ma.gov/DocumentCenter/View/210) says “Quahogs must be one-inch thick”. Both hypotheses interpret thickness as a minimum measured by state hinge width and apply it to possession. The strict reading requires zero undersized animals. The alternative incorporates the state tolerance.

| One container | State test | State and strict | State and tolerance |
| --- | --- | --- | --- |
| 19 total, 1 small | Fail | Fail | Fail |
| 20 total, 1 small | Pass | Fail | Pass |
| 10 total, 0 small | Pass | Pass | Pass |

Split the second example into two containers of ten. The one with the undersized quahog fails the state test. Pooling the counts would hide this result.

The theorem `exactlyWhenDifferent` characterizes disagreement as `0 < s ∧ 20 × s ≤ n`. The theorem `belowTwenty` proves agreement below twenty. A successful proof validates the implication under the encoded definitions. It leaves the choice of interpretation open.

## Reproduce the original experiment

With Git access to the Town's tools repository and Lean 4.19.0 installed, run from a fresh directory.

```sh
git clone https://github.com/Town-of-Provincetown/tools.git
cd tools
git checkout --detach 3b6ea7dcd25d50aa15d5a4d9da19838702d8ff52
cd lex-lean
lean --version
lean Pilot.lean
```

Compare the tuples and axiom reports with [verification.txt](https://github.com/Town-of-Provincetown/tools/blob/3b6ea7dcd25d50aa15d5a4d9da19838702d8ff52/lex-lean/verification.txt). In [Pilot.lean](https://github.com/Town-of-Provincetown/tools/blob/3b6ea7dcd25d50aa15d5a4d9da19838702d8ff52/lex-lean/Pilot.lean), `oneSmall 19` adds one 0.999-inch quahog to nineteen full-size animals.

## Questions for legal review

Does rule 3 govern possession this way? Is a stricter local limit authorized? Which amendments and interpretations apply on the relevant date? Check the authority cited in [MGL c. 130 §52](https://malegislature.gov/Laws/GeneralLaws/PartI/TitleXIX/Chapter130/Section52) and the Town's adoption records.

The pilot separately models a companion exemption, compares a listed $50 amount with a $50–$300 range, and tests selected [noncriminal enforcement prerequisites](https://malegislature.gov/Laws/GeneralLaws/PartI/TitleVII/Chapter40/Section21D). No size result establishes a violation or selects a penalty. Permits, closures, location, time and volume remain outside this test.
