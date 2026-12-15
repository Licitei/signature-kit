# Formal verification

Run both development-only suites with `bun run test:formal`. The proofs and
solvers stay outside the published packages and WASM engines.

## Rust

`bun run test:formal:rust` runs Kani on 31 bounded harnesses. The runner uses
Python 3 to compare the workspace's `#[kani::proof]` functions with the
per-crate lists in `tooling/formal/kani/` before invoking Kani. Missing,
duplicate and stale entries or an empty selection fail the run. Each harness
must pass verification and satisfy all its `kani::cover!` goals. A cover goal
demonstrates that a path is reachable. Two workers run by default. To select crates, run
`sh tooling/formal/kani.sh pdf vision`. Inventory reconciliation always covers
every crate. Pull requests select changed crates with harness lists and run
`--inventory-only` when none of the changed crates have proofs. Changes to the
workspace manifest, lockfile, Rust toolchain, proof runner or checks workflow
run the full suite, as do pushes to main.

| Crate | Module | Harnesses | Scope |
| --- | --- | ---: | --- |
| csv | parse | 1 | Unquoted semicolon counts against quote parity for six UTF-8 bytes, including doubled and unmatched quotes |
| der | decode, value, oid | 3 | DER length prefixes through four length octets, indefinite rejection at the TLV boundary, minimal signed integers through three content bytes and re-encoding at three bytes, all unsigned 64-bit OID arcs and inputs through ten bytes |
| flate | deflate | 1 | One arbitrary stale bucket across reset, including base overflow and inputs larger than the 32-bit address space |
| flate | inflate | 1 | Two LSB-first reads of 0–16 bits from 0–9 bytes, including insufficient input and both refill paths |
| pdf | columns | 1 | Column slots and separation of the two sides of a gutter |
| pdf | encryption | 2 | Empty input and incomplete envelopes below 48 bytes, plus exact PKCS#7 removal and prefix preservation for one decrypted block |
| pdf | revision | 1 | Signed, unsigned, failed and limited dictionary reports at the rewrite guard |
| pdf | filters | 5 | PNG predictors, packed samples and distinct neighbors in four bytes at 1/2/4/8/16 bits, ASCIIHex and RunLength budgets, and valid full ASCII85 groups |
| pdf | syntax | 3 | Object header parsing, unsigned digit consumption and first-match byte search on bounded buffers |
| pdf | markdown | 2 | Trailing break-hyphen removal and body/footnote pairing on two blocks per page |
| rtf | cp1252 | 1 | Injective decoding of all byte pairs and identity outside the Windows-1252 control interval |
| vision | model, ops, wasm | 3 | One slot transition over 16 slots, arbitrary positive read and write ranges in eight floats, and live, interior, oversized and removed upload lookups |
| x509 | certificate, path | 2 | Millisecond boundaries over calendar years 0000–9999 and V3 CA constraints with two potentially self-issued intermediates |
| xlsx | date | 1 | Gregorian year, month and day for serials 0–61 and the final 31 days of 9999 in both epochs, including the fictitious 1900 leap day and rejection through the maximum unsigned 32-bit value above each limit |
| xml | entity | 1 | Two-byte UTF-8 numeric entity bodies, exact decimal values and exclusion of NUL |
| zip | read, path | 3 | Three nonempty spans, local data bounds against a symbolic central directory in 64 bytes, and UTF-8 paths through six bytes |

The spreadsheet harness checks integer calendar arithmetic. Runtime tests cover decimal parsing, rounding fractional days to seconds, ISO formatting, and style resolution.

The AES proof supplies arbitrary decrypted bytes at the CBC boundary. The
incomplete-input proof uses the real CBC length check. The rewrite proof
supplies dictionary reports at the analysis boundary. The parser tests also
send malformed objects and truncated streams through the guard. The matcher
starts with sufficient previous-chain storage and an entry at or below the
prior generation's high-water mark. Upload removal excludes address reuse.

The Markdown harnesses abstract character classification, text predicates
and page body size. The page-join proof allows either caption decision and
makes no claim about caption recognition or exclusion. The Rust property test
`page_joins_conserve_blocks_and_skip_floats` exercises the actual caption rule.

## TypeScript and Effect

`bun run test:formal:ts` runs `appearance-frame.formal.test.ts`. It checks
that the appearance box maps to the signature rectangle and stays upright
at each quarter turn. Each of the eight claims requires satisfiable hypotheses
and an unsatisfiable negated claim. Four Z3 models supply boxes for the
Rust signing engine at eight rotations. The test reads the resulting widget
and appearance stream for both existing and new fields. Unknown results and
missing witnesses fail the suite.

Z3 reasons about mathematical models over exact reals and integers. Witness
checks exercise concrete implementations and do not prove IEEE-754 behavior.
The suites do not cover unbounded PDF graphs, cryptographic primitives or
browser and worker lifecycles.

## Other checks

`bun run test:unit` covers the solver's failure behavior, schema contracts,
binary decoding, 4,000 generated placement samples including user-unit scaling,
the planner for up to six signers, and letterhead layouts. All 51 design and brand
combinations are checked for zero collisions between text and artwork.

`bun run check:declarative-errors` checks Rust and TypeScript ABI constants,
enum mappings, error codes, revocation reasons, limits and signing headers.
