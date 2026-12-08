# Formal verification

SignatureKit proves selected product invariants with development-only tools.
Nothing here ships in the npm packages or in the WASM engines.

Run everything locally with `bun run test:formal`:

- `bun run test:formal:rust` runs the Kani harnesses listed in
  `tooling/formal/kani/<crate>.txt` (CI job "Kani proofs").
- `bun run test:formal:ts` runs every `*.formal.test.ts` suite
  (CI job "Formal proofs (TypeScript/Effect)").

## Rust

## Effect and TypeScript

## Not proved
