# Formal verification

SignatureKit proves selected product invariants with development-only tools.
Nothing here ships in the npm packages or in the WASM engines.

Run everything locally with `bun run test:formal`:

- `bun run test:formal:rust` runs the Kani harnesses listed in
  `tooling/formal/kani/<crate>.txt` (CI job "Kani proofs").
- `bun run test:formal:ts` runs every `*.formal.test.ts` suite
  (CI job "Formal proofs (TypeScript/Effect)").

## Rust

`tooling/formal/kani/pdf.txt` lists the 12 Kani harnesses in `crates/pdf`:

- `columns`: column slot coverage and two-side splitting.
- `markdown`: trailing break-hyphen elision and body/footnote page-join pairing.
- `syntax`: object-header panic-freedom, unsigned-number digit reading, and
  first-match byte search.
- `filters`: PNG predictor reconstruction, packed sample round-trip, ASCIIHex
  and RunLength output budgets, and ASCII85 big-endian decoding.
- `inflate`: LSB-first bit reading without overread.

## Effect and TypeScript

`packages/engine/__tests__/formal/` contains six `*.formal.test.ts` suites run
by Vitest (`tooling/vitest/formal.config.ts`), using Z3 (`z3-solver`) through
`tooling/formal/z3.ts` and `tooling/formal/arith.ts`:

- `schemas.formal.test.ts`: boundary `Schema` acceptance, round-trip, and
  formatting against independent specifications (`PdfSignatureBadgeContentSchema`
  CPF/CNPJ `documentId` and `signingTime`, `BatchConfigSchema`,
  `PdfSignatureBadgeSchema` logo size, `TelemetryBatch` span cap, `SigningRpcs`
  `Hello` version, and `PlacementContext`/`PlacementPage`).
- `wasm-boundary.formal.test.ts`: source-level lockstep between Rust enums,
  error codes, revocation reasons, numeric limits, and signing payload headers
  and the TypeScript `Schema.Literals` and decoders.
- `placement-geometry.formal.test.ts`: Z3 proofs over the reals that viewer/PDF
  transforms are bijections across all `/Rotate` quarter turns,
  `displayListViewport.transform` equals `scale · toVisible`, `clampPlacement`
  and `resizePlacement` preserve safe area, anchor corner, and aspect ratio, and
  TypeScript `quarterTurns` matches Rust `rem_euclid(360)` for every `i32`,
  paired with 4,000-sample `Arbitrary` conformance and Z3 witness checks on the
  production functions.
- `appearance-frame.formal.test.ts`: Z3 proofs over the reals that the signature
  appearance `/Matrix` maps `/BBox` onto `/Rect` and stays upright on every
  quarter turn, checked end-to-end against `PdfCore.prepareSignature` on
  Z3-chosen rotations, CropBoxes, and inverted rectangles.
- `placement-signers.formal.test.ts`: bounded exhaustive checks of
  `suggestSignerPlacements` and `rubricPlacementsFor` for up to 6 signers across
  rotations, page sizes, text, art, and zone layouts, plus Z3 proofs of rubric
  corner disjointness.
- `letterhead-zones.formal.test.ts`: exhaustive checks across `LetterheadDesign`
  and sample brands that signature zones and 3-signer rubrics stay off text,
  painted display-list art, fields, and each other.

## Not proved

- IEEE-754 floating-point rounding where Z3 reasons over exact reals (bounded
  instead by `Arbitrary` conformance and Z3 witness tests on the real JS/WASM
  implementations).
- Unbounded PDF object graphs, cryptographic primitives, and browser/worker IPC
  lifecycles outside the listed harnesses.
- Letterhead designs tracked in `knownArtCollision` in
  `letterhead-zones.formal.test.ts` until those designs emit art placement
  zones.
