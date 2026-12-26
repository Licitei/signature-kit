# SignatureKit 2.0 — architecture

SignatureKit 2.0 is rebuilt on the `v2` branch with **no backward compatibility**:
no 1.x API, package name, export path, option or error shape is preserved, and
there are no deprecated aliases or migration shims. Shared engines (`pdf-core`
ABI, CMS, crypto, certificates) change freely when 2.0 needs it.

The 1.x implementation and benchmark harness are gone from the 2.0 tree. The
[recorded 1.x baseline](../local-first/baseline.md) and static PDF interoperability
fixtures remain. Format interoperability is still required. Check real-world
documents and signatures with independent tools such as qpdf, poppler
`pdfsig`, OpenSSL, pdf.js and the ITI validator.

Delivery order is fixed:

1. **Local-first.** Everything runs in the browser, offline, with no network
   dependency on the signing or verification path. Network access exists only as
   an explicit, opt-in evidence fetcher (OCSP/CRL/TSA) that the caller provides.
2. **Server.** Same protocol and engine on a server runtime (Effect Workflow /
   Cluster only where durability needs them).
3. **External providers.** Remote signers are rebuilt last on the 2.0 contracts.

## Ownership

| Owner                                                | Responsibility                                                                                                                        |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `crates/pdf`                                         | PDF structure, rendering, revision analysis, AcroForm fields, appearance streams, incremental writes and ByteRange digests.           |
| `crates/redact`                                      | Fail-closed PDF redaction on top of `crates/pdf`.                                                                                     |
| `crates/wasm`                                        | C ABI around the enabled Rust engines. Each call performs a complete operation.                                                       |
| `crates/{der,crypto,x509,cms,pkcs12}`              | DER/BER, PKCS#12 ciphers and KDFs, X.509/CRL/OCSP parsing and path building, detached CMS and RFC 3161, assembled into the on-demand `codecs.wasm`. |
| `packages/engine/src/{crypto,cms,certificates}`      | Effect services over `codecs.wasm`: PKCS#12 import, certificate profiles, the CAdES signer, CMS/timestamp verification and revocation evaluation. Public-key signature checks run through `effect/crypto`. |
| WebCrypto                                            | Private-key operations. A1 keys are imported once per session as non-extractable `CryptoKey`s and remain in the worker.               |
| `packages/browser`                                   | Browser transport, worker assembly and viewer.                                                                                        |

## Packages

- `@signature-kit/engine/rpc` defines the versioned RPC group, Schema contracts
  and typed errors. Page-side code can import it without loading WASM or engine
  services.
- `@signature-kit/engine/engine` owns `Documents`, `A1Sessions` and `PdfEngine`
  services. `@signature-kit/engine/pdf-signatures` owns PDF preparation,
  confirmation and verification.
- Engine subpaths under `/wasm/` load one PDF engine. `signature-kit.wasm` is
  the tools engine (text, book, tables, render, edit, merge, optimize, transform,
  split, create, and the lazy viewer). `signature-kit-signing.wasm` is the signing
  engine (inspect, findText, sha2, signature fields, preparation, revision changes
  and completion, signature appearance and badge composition, DSS, DocTimeStamp,
  and validation data).
  The Cargo workspace builds both from the `crates/wasm` cdylib using the `tools`
  and `signing` features. `tools` is the default.
  `crates/pdf` is an rlib whose `tools` feature compiles book extraction,
  text layout, tables, markdown, triage, diff, overlay and OCR layers; the signing
  engine builds it without that feature. Only the tools engine links
  `crates/redact`, compiled for size because it is not a hot path, and `crates/zip`: the signing-only worker creates ZIP archives with `parsers.wasm`,
  loaded on the first export. Book extraction, render, JPEG recompression,
  transforms, and splitting are tools operations.
  Composition ships two engines: `compose.wasm` for plain documents and badges,
  and `compose-art.wasm` (the `art` feature) for graphics, typography features,
  photos, dither, glyph art and the print-safe guard, loaded on demand.
- Document generation has three layers. The compose IR (`compose`) is a Schema
  contract that `crates/compose` lays out in `compose.wasm`. `rich-text`,
  `fonts`, `letterheads` and `graphics` (charts, SVG, codes) are UI-free
  helpers on that IR. `pdf-ui` lowers a prerendered Effect UI element tree to
  the IR. Effect provides the `effect/ui` runtime used by `pdf-ui`,
  `pdf-stamps`, `pdf-validation-report` and `pdf-letterheads`.
  The view helpers in `pdf-blocks` use its types only. Bundled fonts beyond
  Plex Sans load through the `FontLibrary` service when a document uses them.
  The tools worker renders configured stamps and rubrics using public signer facts
  and, for a document the signing worker holds, its signature fields; the PDF is not copied.
  A ZIP export runs in the worker that holds most of its documents.
  The signing worker receives the resolved appearance and does not load Effect UI.
  The signing worker uses the signing module for badge composition and font
  subsetting. The signing worker compiles the signing module in the background
  at startup and a tools worker compiles the tools module. Compilation does not
  block the handshake.
- `@signature-kit/browser/worker` assembles the worker RPC server from the public
  engine subpaths. `@signature-kit/browser/signing-worker` assembles the same
  protocol. Standalone composition, canvas rendering, optimization, transforms,
  splitting, and verification report `operationUnavailable` on that worker.
  Verification lives in its own `PdfVerification` service, and the CMS signer is
  built on the in-house ASN.1 module, so the signing graph does not include PKI.js. `/client` provides the page-side client layer and `/viewer`
  paints pages and transforms between PDF user space and canvas pixels.

## Core model

- **Document and revision are immutable.** `documents.open(bytes)`
  snapshots the bytes and returns a `RevisionRef { handle, byteLength }`. The
  handle identifies a worker-owned buffer within one runtime instance.
  Opening a document does no hashing. `documents.digest(revision)` computes
  and caches the SHA-256 digest on demand. With the PDF core available,
  large revisions can reuse an existing SHA-2 checkpoint for a shared prefix.
  Every mutation (field creation, signing) yields a new revision;
  the previous one is never touched. `documents.release(handle)` is idempotent.
  Handles carry the runtime instance id, so a handle from a dead worker fails with
  a typed `staleHandle` error instead of resolving to the wrong buffer.
- **A1 session.** `a1.open({ pfx, password })` parses the PKCS#12 exactly once,
  imports the key into WebCrypto, derives the certificate profile (holder kind
  e-CPF / e-CNPJ, validity, issuer chain) and returns `{ sessionId, generation,
  profile }`. Password and PFX bytes stay `Redacted` and are dropped after import.
  Closing or replacing the session bumps the generation; anything bound to an
  older generation is rejected.
- **Preparation is a real operation.** `pdf.prepare(revision, { session, field,
  appearance, policy })` resolves the field, writes the `/AP` widget appearance,
  reserves `/Contents`, writes one incremental update and computes the `ByteRange`
  digest. Preparation resumes a checkpoint over an unchanged prefix when one
  covers the source revision and uses WebCrypto for a full hash otherwise. The
  result is an immutable
  `Preparation` whose id is the hash of (certificate fingerprint, session
  generation, field, appearance, policy, ByteRange digest); the ByteRange digest
  covers the source revision and the prepared update.
- **Preview and confirmation are bound to the preparation.** `pdf.preview`
  renders the prepared bytes (the exact bytes that will be signed). `pdf.confirm
  (preparationId)` re-checks the session generation and certificate validity at
  confirmation time, signs the stored digest, embeds the CMS in place and
  **self-verifies** (integrity, coverage, previous revisions byte-identical) before
  returning a `Receipt`. Confirming the same preparation again returns the retained
  receipt (idempotent) without signing again. Any change (field, page, certificate,
  appearance, policy) requires a new preparation and preview.
- **Verification is first class.** `pdf.verify(revision, { trust, at })` and
  `pdf.compare(sent, returned, { trust })` report separately: integrity, coverage,
  signer identity, trust (explicit roots only), changes after each signature
  (recognised vs unknown), timestamp evidence and revocation. Revocation has three
  distinct states: `notChecked`, `embeddedEvidence` (OCSP/CRL present but not
  evaluated) and `verified { good | revoked | unknown }`. Present evidence is never
  reported as verified. A later change is permitted only when it is proven harmless:
  added signatures count after they verify, read-only fields count as page content, and
  objects without a proven role stay unknown. Permitted changes that lie over signed text or
  redraw a field without a value change add a warning. Changes are tracked by object
  number and by the page that lists them, and a page tree node never changes. The covering
  check never interprets what a later change draws. It compares the annotation rectangle, or
  the whole page when the annotation has no usable appearance, with the boxes of the signed
  text. A signed annotation that showed text also warns when it is removed, hidden or moved. Reading the signed text has one budget per document, and when it
  runs out the report says that the check was not finished. A document whose revisions cannot be read
  fails instead of reporting no signatures. One policy reader serves signing and
  verification; a missing DocMDP `/P` means 2 (ISO 32000-1, Table 254). Each signature
  also reports its DocMDP/FieldMDP outcome,
  verified time evidence and PAdES level (`B-B`, `B-T`, `B-LT`, `B-LTA`).

## Certificate and evidence rules

`crates/{der,crypto,x509,cms,pkcs12}` decide these; the manifests under each
crate's `tests/fixtures` list every accepted and rejected case with the OpenSSL
verdict next to ours. Bullets that cite an RFC follow it. "Our policy" marks a choice
the RFCs leave to the verifier.

- **DER or BER is chosen by the container.** Certificates, their extensions and
  signed attributes are DER and any other encoding is rejected. CMS containers,
  `TSTInfo`, CRLs, OCSP responses and PKCS#12 files are read as BER, and signatures
  always cover the received bytes.
  - `INTEGER` with redundant leading octets (X.690 §8.3.2): rejected in DER. In BER
    the value is read and the padding dropped, because it cannot name another
    number.
  - `BIT STRING` with segments of another type (X.690 §8.6.4.1): rejected in both.
    Constructed strings are rejected in DER (§10.2), also with an implicit tag.
  - `GeneralizedTime` with trailing fractional zeros (X.690 §11.7.3): rejected in
    DER, accepted in `TSTInfo` and OCSP responses. Certificates and CRLs allow no
    fraction at all (RFC 5280 §4.1.2.5.2).
- **Integers and names compare by value.** A padded serial number still names the
  same certificate. Distinguished names use a subset of RFC 5280 §7.1: letters fold
  case for ASCII and Latin-1 (`À` to `Þ`, except `×`), outer spaces are dropped and
  inner runs of spaces count as one, and the string types compare by their text.
  `TeletexString` is read as Latin-1, as OpenSSL does.
  There is no Unicode normalization and no folding outside Latin-1, so `Ã` written as
  `A` plus a combining tilde, or a Greek or Cyrillic name in another case, matches
  only as the same text. Text that is not valid in its string type matches byte for
  byte.
- **Critical extensions** that path building does not process reject the
  certificate (RFC 5280 §4.2). `CertificatePolicies` is processed with an
  any-policy initial set. `NameConstraints` stays unsupported and rejects.
- **Extended key usage** limits the signer whether or not it is critical (RFC 5280
  §4.2.1.12). A document signer without the extension is accepted. With it, one of
  `emailProtection`, `clientAuth`, document signing (RFC 9336, Microsoft, Adobe) or
  `anyExtendedKeyUsage` must be listed. That list is our policy: the first two are
  what DOC-ICP-04 defines for ICP-Brasil person certificates, and either is enough
  alone. A `serverAuth`-only certificate does not build a document signing path.
- **Path building is a bounded search.** RFC 5280 §6 defines a valid path, not how to
  find it, so the order and the limits are our policy. Rust matches names, key
  identifiers and constraints and returns up to 32 candidate paths. TypeScript checks
  signatures and keeps the first path that verifies, so a decoy intermediate, or an
  authority that renewed its key under the same name, cannot hide the real one.
  - Issuers are tried in this order: matching key identifier, none to compare,
    different key identifier. Within each group a byte-identical name comes first,
    then an issuer that was valid when the certificate was issued. Key identifiers
    only help to find an issuer (RFC 5280 §4.2.1.1), so they never exclude one.
  - The search stops after 32 paths or 4,096 visited certificates, and a path has at
    most 10 certificates. A valid path beyond those limits is not found.
  - `complete` is false when the path or visit limit stopped the search. If no path
    verified, the failure is `searchLimitReached` and the report says `indeterminate`
    with `chainSearchLimitReached`, or adds the warning
    `timestampChainSearchLimitReached` when it was the chain of a signature timestamp.
  - The length limit does not cut the search off. When it is the only obstacle, the
    failure is `tooLong` and the report says `indeterminate` with
    `chainGeneralFailure`.
  - `forgedTrustAnchor` needs evidence: the search was complete, no path verified, and
    in every path the signature by the trusted key was tested and failed. When a
    trusted key did sign part of a path, or no trusted authority has the issuer's
    name, the reason is `chainUntrusted`.
- **The CMS signer** is named by issuer and serial number, and several embedded
  certificates can match. The one that `ESSCertID` binds wins. Without it, those with
  the byte-identical issuer are tried before those that match after folding, and the
  first that verifies the signature is the signer. After 32 matches that do not
  verify, the signature is unsupported, not invalid.
- **Public keys** the engine cannot use make a signature unsupported, never a mismatch.
  Compressed EC points are read (RFC 5480 §2.2 makes them optional); Node and Chromium
  import them, and a runtime that does not reports them as unsupported. RSA keys with
  an even modulus, an even exponent or the exponent 1 break RFC 8017 §3.1 and are
  unsupported.
- **Evidence without `nextUpdate`** counts for seven days after `thisUpdate`. The RFCs
  allow the omission (RFC 6960 §2.4, RFC 5280 §5.1.2.5) and set no limit; seven days
  is our policy. Evidence issued after the validation time stays usable.
- **Delegated OCSP responders** must be issued by the same authority and list
  `id-kp-OCSPSigning` (RFC 6960 §4.2.2.2). A responder without
  `id-pkix-ocsp-nocheck` is accepted without checking its own revocation; §4.2.2.2.1
  leaves that to local policy.
- **Signed attributes must be DER** (RFC 5652 §5.3), including `SET OF` order. The
  signature covers the received bytes with the `[0]` tag replaced by `SET OF`
  (§5.4), never a re-encoding. Content and signature must use one digest algorithm
  (RFC 8933 §3.1). When `ESSCertIDv2.issuerSerial` is present it must name the
  signer (RFC 5035 §5.4.1.1).
- **PKCS#12 work has a budget**, which is our policy: at most 1,000,000 iterations per
  derivation and 6,000,000 hash compressions per file. Each derivation is charged
  before it runs, so a file can spend part of the budget before a later derivation
  is refused. The refusal is `crypto.LIMIT_EXCEEDED`, and `pkcs12LimitExceeded` when
  opening an A1 certificate. The limit can stop the MAC check itself, so the refusal
  says nothing about the integrity of the file. Current OpenSSL, NSS,
  GnuTLS and Java exports use at most 600,000 iterations per derivation, three times.
- **Secrets.** Passwords, derived keys, hash states and decrypted keys are zeroed in
  the WASM memory after use, and the engine zeroes the entire memory of the private
  instance that opened the file. `packages/engine/__tests__/wasm/pkcs12-residue.test.ts`
  scans the built module. Copies held by the JavaScript heap are outside this
  guarantee.
- **Timing.** AES, 3DES and RC2 in `crates/crypto` use lookup tables, so their memory
  access depends on the key. They run on the user's own device, on a PFX or an
  encrypted PDF that the user opened with its password, and give no remote party a
  decryption oracle. An attacker who can sample the CPU cache during that window from another
  process or a cross-origin page in the same process is not covered. Do not reuse
  them for a service that decrypts attacker-chosen data. Signing keys never use this
  code: they live in WebCrypto as non-extractable keys.

## Runtime

- Web Worker is the reference runtime; Node runs the same engine for tests.
- The browser worker starts fetching and compiling the PDF engine it needs when the worker is created, while the `Hello` protocol handshake returns immediately without blocking on WASM download or compilation. The module is instantiated on the first PDF operation or during `prewarm()`. Await `prewarm()` (or the first operation) before going offline to guarantee that the WASM modules are loaded and ready to sign without network access.
- RPC is Effect `RpcGroup` with Schema-encoded requests, typed errors and a
  protocol version handshake. A single factory serves all requests. With two
  factories, the signing worker owns A1 sessions and batches while the tools
  worker handles viewing, composition and parsing. Each worker has a separate
  lifetime. After a crash the client replaces the failed worker and reports
  the failure to callers without replaying their requests.
- The viewer opens Blob ranges in the tools worker. Inspection, search,
  rendering and page text share a scoped lazy document. One cancellable search
  stream emits per-page results. Visible pages take priority over search and
  thumbnails. Operations that need the entire revision materialize it on demand.
- Batches live in the runtime worker's memory. They use an exhaustive
  `BatchState` transition table over a `Ref` for the batch lifecycle,
  `Queue.bounded` for admission with a separate byte budget, and a `Stream` of
  `{ snapshot, seq }` events per observer.
- Product events: `@signature-kit/engine/events` is a closed, zero-PII event
  schema (size buckets and code catalogs). `SignatureKitEvents` is a
  `Context.Reference` whose default is the disabled service, so events stay an
  opt-in edge concern and never appear in API requirements. Code that must know whether `eventsLayer` was installed
  uses `Context.getOrUndefined`, which ignores the default. `eventsLayer` owns a sliding `PubSub`, and
  its sampling, dedupe and rate state lives in a `Ref` on `Clock`. A1 sessions
  and the browser client capture the events service when their layer is built.
  The parsers and plain engine functions read it from the caller's context on
  each call, so `extractText` can hide nested parser events by omitting the
  service. Applications consume the `events` Stream. Worker lifecycle uses the
  same shape: an optional `Lifecycle` service with a `changes` Stream.
- Observability is instrumentation only. The same observer that emits events
  wraps each public operation in a `signatureKit.<operation>` span, records the
  `signatureKit.operations` counter and the `signatureKit.operation.duration`
  timer, and logs at Debug. Metric attributes are limited to operation, status
  and error code. Failed spans end with a sanitized cause (error tag and code):
  library spans are created only through `tracing.ts` (`Traced.fn`,
  `Traced.withSpan`), which swap in a sanitizing tracer, and a static check
  rejects raw `Effect.fn("…")` and `Effect.withSpan` in package sources.
  The library adds no PII of its own to spans, metrics or logs. Log annotations
  and log spans that the consumer sets around a call (`Effect.annotateLogs`,
  `Effect.withLogSpan`) propagate with the library's log entries to the
  consumer's own loggers, so it can correlate them with its requests; their
  content is the consumer's responsibility.
  Applications choose exporters and loggers at their edge; the library installs
  none in their runtime. The browser RPC propagates the caller span into the
  worker. Each worker receives `WorkerInit` on the `Hello` handshake. It carries
  the registered fonts and a serializable `ObservabilityConfig`, from which the
  worker builds OTLP exporters and console loggers in its own runtime. The
  packages contain no vendor sinks.
- WASM interior telemetry: `crates/trace` is a zero-dependency span recorder
  that the PDF, flate, font, compose and ZIP crates call at phase boundaries
  (`crates/crypto` behind its optional `trace` feature, enabled by `crates/pdf`).
  Its `record` feature, enabled through the `trace` feature of `crates/wasm`, is
  compiled into the tools, signing, compose, art and parsers engines; without it
  every span compiles to nothing. `codecs.wasm` links no recorder and no
  dependency on it, so its bytes match a build without tracing. Recording
  starts only when `@signature-kit/engine/wasm/trace` sees a tracer other than
  Effect's native tracer with `References.TracerEnabled` set. Every call into
  an instrumented engine selects the level, runs, drains and copies the records
  in one synchronous section (inside the PDF core trap guard), so concurrent
  operations never share records. Records hold static span ids, parent slots,
  two numeric counters and monotonic host-clock nanoseconds from the
  `env.sk_trace_now` import, and become child spans of the calling Effect span plus
  `signature_kit.wasm.*` metrics. The Rust enums own the ids; the static checks
  keep the TypeScript catalog in step. Applications choose OTLP or console
  exporters at their edge.

## Evidence discipline

Every PR states which evidence it carries and keeps them apart: local (developer
host), CI, Chromium, other browsers, independent readers/validators (OpenSSL,
pdf.js, ITI), and performance against the 1.x baseline.
