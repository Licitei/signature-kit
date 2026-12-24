# SignatureKit Agent Guidelines

SignatureKit is part of licitei-oss, maintained by Licitei. It is open-source, Effect-native infrastructure for digital-signature
runtimes. A1 / PKCS#12 is the first backend, not the product definition.

## Language and naming

- Code identifiers, file names, and public API names are English only.
- Keep APIs boring, typed, explicit, KISS. One clear Schema over clever wrappers.
- Prefer clear names such as `parseCertificate` and `localClientLayer`.

## Effect-native architecture

- How to write these rules in Effect 4: [the Effect style guide](docs/effect-style.md).
- Public APIs return typed `Effect.Effect` values from `effect`.
- Recoverable technical faults stay in the typed Effect error channel.
- Mandatory invariants hard-fail with Effect defects or schema decode failures.
  Do not silently fall back for required configuration or impossible states.
- Use `Context.Service` + `Layer` (v4) for services and dependencies.
- Expose requirements in the Effect environment inside library internals; keep
  `Effect.provide` and boundary execution at tests, application/runtime
  boundaries, docs, and the Promise entry points (`directiveScopes` in
  `tooling/static-checks/src/config.ts`).
- Effect-boundary escape comments use `[allow-run: <reason>]`,
  `[allow-provide: <reason>]`, or `[allow-string-secret: <reason>]` on the
  same line or directly above it. Do not add explanatory comments to code;
  keep only machine-required directive comments.
- Timeout/retry policy uses `Duration` and `Schedule`. Retry must be classified.
- Stateful and global setup belongs in a service dependency.
- Platform-specific capabilities are service requirements. Depend on portable
  `@effect/platform` services in library code and provide Node, Bun, or browser
  layers at assembly boundaries; direct platform imports belong in those layers,
  applications, or tests. Standard Web APIs are allowed only when they are part
  of the package's declared cross-runtime contract.
- HTTP cancellation covers fetch and response-body consumption as one lifecycle.
  Keep the abort handle scoped to that request, race body consumption with the
  same abort signal, clear listeners/timers on every completion path, and convert
  public millisecond inputs to `Duration` before scheduling the timeout.

## Error and Schema judgment

- Errors are native Effect `Schema.TaggedError` classes with a `Schema.Literals([...])`
  code catalog in the package `config.ts`, constructed at the exact decision point.
- Do not add parallel internal error/result channels next to an existing
  `TaggedError`. Low-level parsers and decoders return typed `Effect` failures
  directly; only total pure primitives stay plain values.
- When a foreign SDK rejects with a documented structural error, validate that
  shape with `Schema.decodeUnknownEffect` before mapping it; if the cause has no
  real contract, let it remain a defect instead of laundering unknown metadata.
- Preserve structured origin metadata only when typed or protocol-defined
  (`operation`, `phase`, `schemaName`, `issueMessage`, HTTP `status`, upstream
  tagged-error `_tag`/`code`). Do not hand-roll recursive schema-issue extractors
  or shared `decodeRemote*` wrappers that hide the decision point — use `String(issue)`
  or `SchemaIssue.makeFormatterStandardSchemaV1` inline where the schema is decoded.
- Default error-message catalogs live next to the `TaggedError`, backed by
  Schema-derived entry types; apps resolve localized display copy by code.
- HTTP errors (TSA, OCSP, CRL, policy fetches) must never serialize secrets.
- Prefer `Schema` as the source of truth for data/config contracts and derive
  types. Keep hash/algorithm catalogs in `Schema.Literals([...])` in the owning
  package and branch with `Match.exhaustive`.
- Public doc snippets for Schema-backed contracts must use the real public
  contract shape. Pure functions accepting a Schema-derived type do not secretly
  re-decode it; decode untrusted inputs at the caller boundary.

## Effect 4 idioms

- Wrap an external library/SDK or stateful runtime as a `Context.Service` exposing
  typed `Effect` methods plus a `raw` escape hatch only when the SDK has a useful
  underlying client contract. Construct it via `Layer`; keep secrets `Redacted`
  and unwrap only at the SDK call.
- Adapt SDK promises with `Effect.tryPromise` and construct the tagged error
  directly in `catch`. Push typing down to the wrapper so consumers only see
  tagged errors.
- Effect 4 renamed `Either` → `Result`: use `Effect.result` + `Result.isSuccess`/`isFailure`.
- No `let` anywhere in the repository's TypeScript or JavaScript (`bun run lint:no-let`).
- Use `Effect.fn(function* (args) { ... })` for service methods that `yield*` so
  argument inference is preserved; reserve `Effect.fnUntraced` for untraced leaf
  helpers, and write plain functions when no `yield*` is needed.
- Use `Effect.forEach` for bounded in-memory batches (sequential by default; add
  `{ concurrency }` when independent, `discard: true` when results are unused).
- Use `Stream` for paginated or unbounded sequences and `Sink` for streaming folds.
- Use `Cache` for overlapping expensive lookups and `Request` / `Resolver` for
  N+1 reads behind a service/layer seam rather than mutable maps at call sites.
- Prefer `effect/crypto` (`Digest`, `Signature`, `KeyFormat`, `SecureRandom`),
  `effect/encoding` (`Hex`, `Base64`), and `Clock` over raw WebCrypto, hand-rolled
  encoders, or `Date.now()`.
- Use `Ref` only for cross-fiber mutable state owned by a service/layer.
- Long-lived resources are acquired with `Effect.acquireRelease` inside
  `Layer.effect` (Effect 4 has no `Layer.scoped`; `Layer.effect` owns the scope);
  short critical cleanup uses `Effect.ensuring`/`onExit`.
- Required dependencies are `yield*`ed so they appear in `R`. Use
  `Effect.serviceOption` only when absence is a real branch, never followed by
  `Effect.die`.

## Keep ownership small

- Prefer native contracts and lifecycles. An abstraction must own domain policy,
  boundary validation, resource lifetime, or demonstrated reuse. Forwarding,
  renaming, adding a span, or keeping a caller short does not justify a layer.
- Trace current owners and consumers before removing code (exports, docs, tests,
  registry copies, executable configuration; external APIs count even when the
  workspace does not call them).
- Remove obsolete callers, exports, dependencies, aliases, and configuration in
  the same cutover. Preserve behavior-bearing tests; do not optimize deletion counts.
- Optional modes, empty catalogs, and extension points require a current consumer
  or an explicit public contract. Do not retain scaffolding for hypothetical use.
- Rules describe invariants once; exact commands, versions, schemas, and package
  inventories belong to executable owners.

## SignatureKit 2.0

SignatureKit 2.0 has no 1.x API compatibility. The local browser runtime comes
first, followed by a server runtime; remote signing providers come last, on 2.0
contracts. See [the architecture](docs/v2/ARCHITECTURE.md).

## Layers

- `crates/pdf` owns PDF parsing, rendering, editing, optimization and fixtures.
  `crates/redact` owns PDF redaction, built for size in the tools engine.
  `crates/compose` owns paginated PDF composition, `crates/font` shared OpenType
  parsing and embedding, and `crates/flate` shared zlib/deflate/inflate.
  `crates/der` owns DER/BER encoding, `crates/crypto` hashes, MACs, KDFs and
  ciphers, `crates/x509` certificates, CRLs, OCSP and path building,
  `crates/cms` detached SignedData and RFC 3161, `crates/pkcs12` PFX opening,
  `crates/zip` ZIP archiving, and `crates/trace` the zero-cost WASM span
  recorder (never in `crates/vision`). `crates/wasm` owns the C ABI and assembles the
  enabled engines (`tools`, `signing`, `compose`, `art`, `parsers`, `codecs`)
  into `signature-kit.wasm`, `signature-kit-signing.wasm`, `compose.wasm`,
  `compose-art.wasm`, `parsers.wasm`, and `codecs.wasm`. Only `tools` and
  `parsers` link `crates/zip`, and only `tools` links `crates/redact`.
- `packages/engine` owns the RPC contract, document revisions, A1 sessions,
  batches, product events, the `Codecs` service over `codecs.wasm`, and WASM bindings.
  Public-key signature checks stay in TypeScript through `effect/crypto`. Private
  signing keys stay inside the worker as non-extractable WebCrypto keys.
- `packages/browser` owns the Web Worker, client, and viewer. The worker uses
  public engine subpaths; page-side client modules import the engine RPC contract.
- Package exports point at real modules in `dist/`, built by `tsc`. Keep
  workspace dependencies, TypeScript references, and source aliases aligned.
  Imports used exclusively in tests belong in `devDependencies`.
- `apps/docs` is the site (docs, blog and browser tools). It renders with
  `effect/ui` components from the Effect UI registry and assembles only public
  package capabilities.
- Keep tests with their behavior.

## Packages

| Directory | npm package | Responsibility |
| --- | --- | --- |
| `packages/engine` | `@signature-kit/engine` | RPC contract, engine services, codecs and WASM bindings |
| `packages/browser` | `@signature-kit/browser` | Browser worker, client and viewer |

The Rust crates and `apps/docs` are not published to npm.

## Validation

- For non-trivial changes run `bun run build && bun run check && bun run test` at
  the repo root. `build` is required first because package exports point at
  `dist/` entrypoints generated by `tsc`; CI builds before tests and `dist/` stays
  gitignored.
- Mechanical checks own style, dependency boundaries, zero-dependency Rust
  enforcement, Effect diagnostics, and manifest/export drift:
  - `bun run check:rust` (`cargo fmt`, strict `clippy` for native + `wasm32`, `cargo doc`)
  - `bun run check:konsistent` (`konsistent.json` structural/import boundaries)
  - `bun run check:declarative-errors` (`tooling/static-checks` content, ABI, Rust zero-deps, and workspace checks)
  - `bun run lint` / `bun run lint:docs` (patched `@effect/tsgo` + Oxlint) and `bun run format:check`
- Tests for Effect workflows use `@effect/vitest` or Bun. Use a scoped local
  HTTP server for network behavior.
- For PDF changes run the relevant Rust and `packages/engine` suites
  and `bun run test:integration:browser`. Run `bun run test:performance` when
  changing hot paths. Use independent readers to check PDF interoperability.

## Test and release contracts

- Test observable behavior with real implementations. New or rewritten tests use
  scoped resources and local HTTP servers instead of module mocks, spies, patched
  globals, or handwritten SDK doubles. Retain existing failure cases when replacing
  a harness; existing violations are debt, not precedent.
- Use Effect TestClock for Effect scheduling and native browser behavior for browser
  lifecycles. Acquisition failure, assertion failure, and interruption must release
  resources. Do not share mutable test resources across test cases.
- Suite discovery includes all tests in its owning directories. Never enumerate
  individual browser files in release/CI commands. Local suites must not reach
  live services (TSA, OCSP, CRL, corpora) from ambient developer configuration; live suites have
  explicit commands and fail when required credentials are missing.
- Verify cancellation, cleanup, malformed input, isolation, and real pagination
  boundaries where relevant. Static gates assert architecture; behavior tests do
  not substitute source spelling or copied constants for execution.
- Release validation includes package build, static/type checks, local tests,
  browser integration, performance checks, site build, and package packing.
  Report local, CI, and publication evidence separately.
- Preserve the repository's Tegami release owner and npm trusted publishing.
  Prepare a changelog, run `bun run release version`, and commit the generated
  versions, changelog, and publish lock for CI review before publication;
  a Git push or successful dry-run is not evidence of an npm release.

## Effect-aware linting

- Oxlint owns Effect diagnostics through the official `@effect/tsgo` integration.
  Keep `@effect/tsgo`, `oxlint`, and `oxlint-tsgolint` pinned to the upstream
  compatibility matrix. The root `prepare` patches Oxlint only; TypeScript 7's `tsc` owns
  package declaration builds and type checks. The `typescript` npm alias provides
  Microsoft's TypeScript 6 compatibility API to Nx and AST-based tooling.
- Use the native correctness preset and the selected simplification rules in
  `tooling/oxc/base.json`; docs inherit them. Warnings fail the lint gate.
  `Effect.void` has a void success channel in the installed Effect version; preserve
  `Effect.succeed(undefined)` when an optional-value contract requires undefined.
  Do not enable `effect-succeed-with-void` until it respects that distinction. Do not duplicate those diagnostics in custom checks.
- Integration tests execute the installed patched Oxlint on real TypeScript
  programs and assert both rejection and acceptance. A config entry alone does
  not prove that type-aware analysis or the binary patch is active.

## Done means

- `bun run build && bun run check && bun run test` was actually run and reported.
- Library internals remain substitutable via services/layers.
- Error conversion preserves enough structured context for debugging.
- Mechanical checks pass with zero escapes outside allowed boundary scopes.
