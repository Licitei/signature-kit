# Formal verification

Run both development-only suites with `bun run test:formal`. The proofs and
solvers stay outside the published packages and WASM engines.

## Rust

`bun run test:formal:rust` runs Kani on 12 bounded harnesses. The runner uses
Python 3 to compare the workspace's `#[kani::proof]` functions with the
per-crate lists in `tooling/formal/kani/` before invoking Kani. Missing,
duplicate and stale entries or an empty selection fail the run. Each harness
must pass verification and satisfy all its `kani::cover!` goals. A cover goal
demonstrates that a path is reachable.

| Crate | Module | Harnesses | Scope |
| --- | --- | ---: | --- |
| flate | inflate | 1 | Two LSB-first reads of 0–16 bits from 0–9 bytes, including insufficient input and both refill paths |
| pdf | columns | 1 | Column slots and separation of the two sides of a gutter |
| pdf | filters | 5 | PNG predictors, packed samples and distinct neighbors in four bytes at 1/2/4/8/16 bits, ASCIIHex and RunLength budgets, and valid full ASCII85 groups |
| pdf | syntax | 3 | Object header parsing, unsigned digit consumption and first-match byte search on bounded buffers |
| pdf | markdown | 2 | Trailing break-hyphen removal and body/footnote pairing on two blocks per page |

The Markdown harnesses abstract character classification, text predicates
and page body size. The page-join proof allows either caption decision and
makes no claim about caption recognition or exclusion. The Rust property test
`page_joins_conserve_blocks_and_skip_floats` exercises the actual caption rule.

## TypeScript and Effect

`bun run test:formal:ts` discovers two `*.formal.test.ts` files. Their 38 Vitest
cases comprise 33 proof cases and five witness cases. A case can check multiple
claims or models. Each proof requires satisfiable hypotheses before checking
that adding the negated claim makes the constraints unsatisfiable. Unknown
results and missing witnesses fail the suite.

- `placement-geometry.formal.test.ts` checks 57 claims on coordinate round
  trips, visible page bounds, the display transform, clamping, resizing and
  rotation normalization for signed 32-bit integers. Sixteen Z3 models exercise
  the production placement functions across all four quarter turns.
- `appearance-frame.formal.test.ts` checks eight claims about mapping the
  appearance box to the signature rectangle and keeping it upright. Four
  Z3 models supply boxes for signing with the Rust engine at eight rotations.

Z3 reasons about mathematical models over exact reals and integers. Witness
checks exercise concrete implementations and do not prove IEEE-754 behavior.
The suites do not cover unbounded PDF graphs, cryptographic primitives or
browser and worker lifecycles.

## Other checks

`bun run test:unit` covers the solver's failure behavior, schema contracts,
binary decoding, 4,000 generated placement samples including user-unit scaling,
the planner for up to six signers, and letterhead layouts. Eleven design and
brand combinations have known collisions with art. Their tests require the
specific expected collisions.

`bun run check:declarative-errors` checks Rust and TypeScript ABI constants,
enum mappings, error codes, revocation reasons, limits and signing headers.
