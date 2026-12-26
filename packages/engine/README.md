# @signature-kit/engine

SignatureKit’s RPC contract and engine services for document revisions, A1 sessions and PDF operations. PKCS#12, X.509, the detached CMS signer, CMS and RFC 3161 verification and OCSP/CRL evidence run through in-house Rust codecs compiled to `codecs.wasm`, which the `Codecs` service loads on first use; public-key signature checks use `effect/crypto`. The in-house PDF engine is compiled to WebAssembly. It inspects page geometry, link annotations, and positioned text, renders pages, analyzes signature revisions, and writes PDFs (incremental updates, full rewrites, page merges) without any third-party PDF library. The Rust PDF crate lives in `crates/pdf`. TypeScript calls it through the C ABI in `crates/wasm`.

## Install

For the Node 24+ example below, install the engine and the matching Effect packages.
Before publication, use the [local engine tarball](../../README.md#install) in place of `@signature-kit/engine`.

```sh
npm install @signature-kit/engine effect@4.2.1 @effect/platform-node@4.2.1
```

Use [ManagedRuntime](#managed-runtime) to run operations from an async function.

## Public surface

- `@signature-kit/engine/parsers` — the `Parsers` service and layers for CSV, XLSX, DOCX, RTF, XML and ZIP. Bundlers can resolve `@signature-kit/engine/parsers.wasm` directly.
- `@signature-kit/engine/extract-text` — `extractText` returns plain text and ordered sections.
- `@signature-kit/engine/cades` — `ExternalSigner`, `signDetachedCms` and `verifyDetachedCms` for detached binary CMS files.
- `@signature-kit/engine/icp-brasil` — `signIcpBrasilPdf` and `collectValidationData` for PDF profiles.
- `@signature-kit/engine/a1-raw` — local raw signatures for XML-DSig and SEFAZ integrations.
- `@signature-kit/engine/rpc` — wire schemas, typed errors, the RPC group and protocol version.
- `@signature-kit/engine/engine` — Effect services for documents, sessions and PDF operations.
- `@signature-kit/engine/compose` — typed component functions and the Effect composition API.
- `@signature-kit/engine/graphics` — charts, sparklines, KPI tiles, SVG logos, QR Codes and bar codes as compose nodes.
- `@signature-kit/engine/signatories` — the `Signatory` schema, signature and rubric field names, field sizes and signing progress.
- `@signature-kit/engine/stamp` — `StampConfigSchema`, the stamp presets and `stampSize(config)`.
- `@signature-kit/engine/pdf-stamps` — stamp and rubric components, `SignaturePanel`, `RubricStrip`, `composeStamp` and `signatoryAppearance`.
- `@signature-kit/engine/placement` — the pure signature placement model: viewer↔PDF conversion, drag, resize, snap, typed collision warnings, best-guess suggestions and rubric placements.
- `@signature-kit/engine/signature-placement` — `signatureFieldsFor`, which validates named placements before `addPdfSignatureFields`.
- `@signature-kit/engine/document-validation` — `validateDocument`, the versioned `ValidationReport` (ETSI EN 319 102-1 indications, Lei 14.063 level, ICP-Brasil policy, revocation, LTV and changes after signing), pt-BR/en-US messages, the ICP-Brasil trust store and `signedRevision`. `documentValidationLayer` requires an `EvidenceFetcher`; `evidenceFetcherHttpLayer` and `httpResourceLoaderLayer` require an explicit `NetworkPolicy` (`defaultNetworkPolicyLayer`, `networkPolicyLayer(options)` or `nodeNetworkPolicyLayer(options)`). Use `offlineDocumentValidationLayer` for offline-only validation. `defaultNetworkPolicyLayer` checks hostnames and literal IPs only; `nodeNetworkPolicyLayer` also checks resolved addresses. Online validation also requires an explicit `network.hosts` allowlist. Configure it from trusted application settings. The default Fetch transport rejects redirects. Custom transports must also disable automatic redirects. `NetworkPolicy.resolveHost` is an `Option`: `networkPolicyLayer` sets `Option.none()`, `nodeNetworkPolicyLayer` sets `Option.some(resolver)`, and a custom policy passes `Option.some(resolveHost)` to check every resolved address. `httpResourceLoaderLayer({ maxBytes, timeoutMillis })` bounds the policy check, the request and the body with one deadline (default 30000 ms); a stalled origin fails with `ComposeError` `assetLoadFailed`. Evidence and asset requests send no credentials, referrer or tracing headers and ignore an ambient `FetchHttpClient.RequestInit`. Online validation also fetches revocation evidence for the certificates of each timestamp authority, with the same hosts, cache and `network.maxFetches` budget as the signer, which goes first. When a timestamp authority cannot be proven good, `time.signatureTimestamp.status` is `indeterminate`, the issue `timestampRevocationNotChecked` is a warning, and the signature is judged without that time. The status is also `indeterminate`, with the warning `timestampChainSearchLimitReached`, when the search for the authority's chain stopped at its limit. `time.signatureTimestamp.tsaRevocation` carries the status, source and origin (`embedded` or `fetched`). OCSP, CRL and issuer evidence is cached by URL (OCSP by URL and request) in caches of 64 entries: OCSP and CRL responses for 10 minutes, issuer certificates for 1 hour, failures never. Validations with different `network.timeout` values share fetched evidence, each caller's timeout bounds only its own wait, and concurrent validations of a stale entry share one refetch. When fetched issuer certificates cannot be used in the second verification pass, the report keeps the first-pass result and carries the `fetchedEvidenceUnusable` warning. A codecs fault while checking revocation fails the validation with `LocalError` `operationUnavailable` and its `pdfCode` instead of reporting `notChecked`.
- `@signature-kit/engine/validation-presentation` — pure summaries, revision timeline and field highlights built from a `ValidationReport`.
- `@signature-kit/engine/pdf-validation-report` — `validationReportPdf`, an A4 validation report with a verification QR code.
- `@signature-kit/engine/verification-link` — the verification link format used in QR codes, with parsing and matching against a report.
- `@signature-kit/engine/wasm/compose` — browser and file layers for `compose.wasm`. The runtime loads composition assets on the first compose request. Documents with charts, SVG, codes, typography features, photos, dither, glyph art or a `printSafe` guard use `compose-art.wasm` instead. The runtime loads it only when such a document is composed, so documents without those features never download it. The typography features are hyphenation, `textWrap: "pretty"`, OpenType variants, `baselineShift`, footnotes, page references, leaders, columns, outline marks (`heading` with `outline` or `id`, and `toc`), form fields and attachments. Run `lang` and document metadata, including `subject`, `keywords` and `language`, work in the base engine. The base engine rejects the other documents with a `ComposeError`.

- `@signature-kit/engine/wasm/config` — `PdfCoreError`, `PdfCoreErrorCodeValue`, `pdfCoreErrorMessages`, and the inspection and signing schemas.
- `@signature-kit/engine/wasm/tool-schemas` — option and result schemas for text, tables, rendering, optimization, lazy loading, editing, merge, transform, split, creation and fonts.
- `@signature-kit/engine/wasm/pdf-core` — the `PdfCore` service, `makePdfCore(module)`, and `pdfCoreLayer(module)`.
- `@signature-kit/engine/wasm/browser` — `pdfCoreBrowserLayer` compiles and instantiates the tools engine `signature-kit.wasm` when the layer is built. `workerModuleLoaderLayer` compiles the tools engine in the background. `@signature-kit/engine/wasm/tools-browser` exports that worker layer without a reference to the signing engine, so a tools worker bundle does not emit `signature-kit-signing.wasm`. `@signature-kit/engine/wasm/signing-browser` is the signing engine `signature-kit-signing.wasm`: `signingWorkerModuleLoaderLayer` compiles it in the background and creates ZIP archives through `ParsersZip` (`@signature-kit/engine/wasm/parsers-zip`), a zip-only service over `parsers.wasm` that loads the module on first use. None of these block the handshake, and instantiation stays on the first PDF operation. Every loader falls back to `WebAssembly.compile` when the response is not served as `application/wasm`.
- `@signature-kit/engine/wasm/file` — `pdfCoreFileLayer`: reads `signature-kit.wasm` through the Effect `FileSystem` and `Path` services. The caller provides the Node or Bun platform layer.
- `@signature-kit/engine/node` provides Node and Bun layers including `nodeEngineLayer`, `nodePdfSigningLayer` and `nodePdfCoreLayer`. `nodeParsersLayer` loads only `parsers.wasm`. `nodePdfEngineLayer` loads the PDF core and codecs and runs `fitPdf`. `nodeValidationLayer({ trustStore, network })` runs `validateDocument`. It is offline unless you pass `network`: then it fetches evidence through `nodeNetworkPolicyLayer(network)` and the pinned Node HTTP client. Without `network`, `mode: "online"` fails with `networkUnavailable`, as in a browser worker built without `validation.network`. It takes decoded options (`NodeValidationOptions`): a trust anchor's `certificate` is a `Uint8Array` and `notAfter` a `Date`. Decode JSON or other untrusted input with `NodeValidationOptionsSchema` (an alias of `ValidationRuntimeOptionsSchema` from `@signature-kit/engine/document-validation`, the schema the browser `localWorker` uses too) first, so a bad base64 certificate or date fails there. The layer checks the decoded shape once and each anchor's SHA-256 pin without decoding again; `network: false` or an unknown option fails the layer build with a defect. Each `nodeValidationLayer` call builds its own validator, trust store, evidence fetcher, HTTP client and `NetworkPolicy`, so two configurations in one graph never share a network policy. `nodePdfSigningLayer({ fonts, network })` always provides `PdfSignatures` and `PdfTimestamps` with its own pinned evidence fetcher; `network` takes the `NetworkPolicy` options, and loopback and private TSA hosts are blocked by default. `nodePdfEngineLayer`, every `nodePdfSigningLayer({ fonts })` and `nodeValidationLayer` share one runtime layer, so a merged layer has one `Documents` store, one `A1Sessions` registry and one `LocalRuntime`. `nodeFileSystemLayer` is the `FileSystem` and `Path` layer from `@effect/platform-node`, an optional peer dependency that `./node` requires. `nodePdfCoreLayer` also provides that layer, so `pdfCoreFileSource(path)` runs on it. The subpath re-exports `PdfCore`, `PdfCoreError`, `PdfCoreErrorCodeValue`, `pdfCoreFileSource` and `isSignatureKitError`, so Node applications do not import `@signature-kit/engine/wasm/*`.
- `@signature-kit/engine/rpc-signing-handlers` — `signingHandlersLayer(capabilities, validationNetwork)`, the `ServerPlatform` service (offscreen-canvas support and observability install), `RegisteredFonts` and `registeredFontsLayer`. `@signature-kit/engine/rpc-tools-handlers` — `toolsHandlersLayer`, the `PageRenderer` service and `registeredStampResolverLayer`. Together they serve `LocalServerRpcs` from a Node server; see [Browser and Node runtimes](#browser-and-node-runtimes).
- `@signature-kit/engine/vision` — `VisionDetector`, `OcrEngine`, the page and detection schemas and `VisionError`. `@signature-kit/engine/vision-cpu` — SKVM parsing, CPU inference and decoding (`parseSkvmModel`, `inferSkvmChwCpu`, `decodeSkvmDetections`, `decodeSkvmOrientation`), `VisionDetectorOptionsSchema` and `VisionBackendSelectionSchema`. `@signature-kit/engine/node-vision` — `nodeVisionLayer(skvmBytes, options?, wasmUrl?)` runs the JavaScript CPU path, or reads `vision.wasm` from a file URL. The WebGPU backend lives in `@signature-kit/browser/vision`.
- `@signature-kit/engine/events` provides the optional `eventsLayer(config)`. Provide it to the runtime layer with `Layer.provideMerge`, so the services capture it when they are built. Consume the schema-validated events, which carry bucketed sizes, from the `SignatureKitEvents.events` Stream, or from the scoped `subscribe` Effect. Without the layer, services fall back to a disabled observer, which emits nothing, so the layer never appears in API requirements.
- Observability: public operations run in `signatureKit.<operation>` spans and record the `signatureKit.operations` counter and `signatureKit.operation.duration` timer (`operation`, `status` and `code` attributes only), whether or not events are enabled. Operations log at Debug. Provide `OtlpTracer.layer`, `OtlpMetrics.layer` and a logger such as `Logger.consolePretty()` from `effect/observability` and `effect` at your application edge; without them nothing is exported or printed.
- `@signature-kit/engine/errors` — `SignatureKitErrorSchema` classifies `CertificateError`, `CmsError`, `ComposeError`, `LocalError`, `PdfCoreError`, `ParsersError`, `ValidationError`, `VisionError`, `EvidenceFetchError`, `CryptoError`, `RevocationError` and `NetworkPolicyError` into nine families. Use `isSignatureKitError` to narrow an unknown value and `formatSignatureKitError(error, locale)` for pt-BR (default) or en-US text from `signatureKitErrorMessages`.
- `@signature-kit/engine` — the root entrypoint. It exports the errors, the RPC contracts, `compose`, the `effect/ui` PDF host, letterheads, stamps, document validation and events.
- `@signature-kit/engine/wasm/display-list` — `displayListViewport`: the page size and device transform of a render display list. The Canvas 2D painter lives in `@signature-kit/browser/canvas`.
- `@signature-kit/engine/signature-kit.wasm` — the tools engine for bundlers and custom loaders. `@signature-kit/engine/signature-kit-signing.wasm` is the signing engine.

`WebAssembly`, `fetch`, `TextEncoder`, and `TextDecoder` are standard Web APIs and are part of this package's declared cross-runtime contract. Each layer compiles the module once. The browser worker loader starts that compile in the background at worker creation; instantiation stays on first use.

## Parse documents and ZIP archives

For precompiled WebAssembly modules, import `parsersModuleLayer`, `codecsModuleLayer` and `composeModuleLayer` from the corresponding `@signature-kit/engine/parsers`, `/wasm/codecs` and `/wasm/compose` entry points. Each accepts a single `WebAssembly.Module`. Composition uses the supplied engine for all features, so use the full or art module when needed and supply the regular font in `options.fonts` with the theme's family name (default `Plex Sans`). These layers perform no file or network reads.

Use `parsersBrowserLayer` in a worker, `parsersFileLayer` with the Effect file system and path services, or `parsersBytesLayer(bytes)` with a bundled module. The parser methods use only `parsers.wasm`. They return Effects with typed `ParsersError` failures.

```ts
import { Effect } from "effect";
import { Parsers, parsersBrowserLayer } from "@signature-kit/engine/parsers";

const readReport = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    const api = yield* Parsers;
    const archive = yield* api.zipCreate([{ name: "report.csv", parts: [bytes] }]);
    const entries = yield* api.zipExtract(archive, { maxEntries: 1 });
    return yield* Effect.forEach(entries, (entry) =>
      api.parseCsv(entry.bytes, { hasHeader: true, maxRows: 1000 }),
    );
  }).pipe(Effect.provide(parsersBrowserLayer));
```

CSV detects commas and semicolons. Specify `delimiter: "\t"` for tabs. Headers default to the first row and become `null` with `hasHeader: false`. Rows are arrays of strings. Both `parseXlsx` and `parseDocx` accept limits such as `{ zip: { maxEntries: 100 }, xml: { maxDepth: 64 } }`. Workbook row numbers start at one and columns at zero. Cell values use `kind` and preserve number and date strings. DOCX blocks retain paragraphs, headings, list items and tables in document order. `parseRtf` accepts `maxBytes` and `maxDepth` and reports the code page alongside text and paragraphs. Check `diagnostics` for recoverable issues.

`writeCsv(rows, { format: "excelBr" })` writes UTF-8 bytes with a BOM and semicolon separators. The default `"rfc4180"` uses commas. `writeXlsx({ sheets })` accepts the sheets returned by `parseXlsx`. For new sheets, supply a name and rows with `rowNumber` and `cells`. A cell has a zero-based `column`, a tagged `value` and an optional `formula` without a leading equals sign. Formulas retain their cached values. The writer creates a new workbook with inline strings, typed ISO dates and optional merged ranges. Original formatting and unrelated package parts are discarded.

Numeric date cells use the workbook's 1900 or 1904 epoch. The parser preserves Excel's fictitious `1900-02-29`, rounds times to seconds and leaves invalid or out-of-range serials as numbers.

`zipList(bytes, limits)` returns central-directory metadata. `zipReadEntry(bytes, name, limits)` checks and decompresses only the selected entry. Both enforce archive limits. `scanXml(bytes, limits)` returns ordered events with qualified names, decoded attributes and text, literal CDATA and a truncation flag. DTDs are rejected.

### Extract text

`extractText(bytes, { format })` accepts `pdf`, `docx`, `xlsx`, `csv`, `rtf`, `xml`, `txt` or `md`. Omit the hint to detect the format. Use a hint for ambiguous inputs such as one-row CSV or Markdown without headings. Markdown retains its source markup. Provide `Parsers`. For PDFs, call `extractTextWithPdf`, which also requires `PdfCore`. Text extraction reads the PDF text layer. Scanned images require separate OCR.

## Sign raw content with A1

Run the signer in the worker that owns the key. Provide `webCryptoLayer` from the engine and a `Codecs` layer such as `codecsFileLayer` or `codecsBrowserLayer`. The caller prepares the exact bytes to sign, including canonicalization for XML-DSig.

```ts
import { Effect, Redacted } from "effect";
import { openA1RawSigner } from "@signature-kit/engine/a1-raw";

const signXml = (pfx: Uint8Array, password: Redacted.Redacted<string>, content: Uint8Array) =>
  Effect.gen(function* () {
    const signer = yield* openA1RawSigner({ pfx, password, hashes: ["sha256"] });
    const signed = yield* signer.sign(content, "sha256");
    return yield* signer.verify(content, signed, "sha256");
  });
```

`openA1RawSignerFromBundle({ certificateDer, privateKeyPkcs8Der, chainDer, hashes })` accepts an existing PKCS#8 bundle. The caller retains and clears its original key bytes. The signer clears its own copies, keeps non-extractable keys, and exposes `certificateDer`, `chainDer`, `profile` and `keyKind`. Verification checks the signature against the leaf public key. Evaluate certificate trust separately.

`readA1Certificate({ pfx, password })` only reads the certificate, its chain and the holder profile. It never uses the private key and does not check that the key matches the certificate, so a result does not prove key ownership. It emits the same `a1.opened` product event as a session, which there means only that the file and password were accepted. `A1Sessions.open` and `openA1RawSigner` check the key.

Omitting `hashes` enables every compatible hash. RSA uses PKCS#1 v1.5 with SHA-256, SHA-384, SHA-512 or legacy SHA-1. ECDSA uses SHA-256 on P-256 or SHA-384 on P-384 and returns fixed-width raw `r || s` bytes. PAdES sessions continue to accept only SHA-256, SHA-384 and SHA-512.

## Detached signatures and external keys

Use the same `Codecs` and `webCryptoLayer` as raw A1 signing. The original bytes stay separate from the DER `.p7s` file.

```ts
import { Effect } from "effect";
import { signDetachedCms, verifyDetachedCms } from "@signature-kit/engine/cades";
import type { ExternalSigner } from "@signature-kit/engine/cades";

const signFile = (content: Uint8Array, signer: ExternalSigner, root: Uint8Array) =>
  Effect.gen(function* () {
    const p7s = yield* signDetachedCms(content, { signer, policy: "AD-RB" });
    const report = yield* verifyDetachedCms(content, p7s, { trustedRoots: [root] });
    return { p7s, report };
  });
```

Pass the result of `openA1RawSigner` directly or supply `{ certificateDer, chainDer, sign }`. The callback `sign(signedAttributesDer, hash, contentDigest)` returns an Effect with the signature bytes. Sign the DER attributes using RSA PKCS#1 v1.5 or ECDSA. A provider that accepts a digest needs the hash of those DER attributes. The separate content digest identifies the file or PDF byte range. Use fixed-width ECDSA `r || s` by default or set `ecdsaFormat: "der"`. RSA defaults to SHA-256. P-256 uses SHA-256 and P-384 uses SHA-384. The callback runs in the engine runtime and never crosses worker RPC.

`valid` reports integrity. Check `chainValid`, `revocationStatus` and `timestampEvidence` separately. Verification uses explicit roots or the provided `TrustStore`. TSA trust defaults to the signer roots unless you supply `tsaTrust`. Only a verified token changes `evaluatedAt`.

A token is `verified` only when revocation evidence shows its TSA chain good. All the evidence is judged together: what the tokens and the CMS carry and `tsaRevocation: { ocsp, crls }`, an option for DER responses you fetched yourself. `PdfVerifyOptions` accepts the same option, and PDF verification also uses the DSS. The order of the evidence never matters, and the same rules apply to the signer and to the TSA. A permanent revocation outweighs every favourable answer for the same certificate, even when the list that carries it is out of date. An answer counts only when it was issued by the validation time, with a one-minute tolerance. An answer that is out of date never shows a certificate good, and neither does a CRL that was issued after the certificate expired and does not list it. A `certificateHold` stands until a strictly newer favourable answer: a list of the same scope with a higher CRL number and a `thisUpdate` that is not older, or with a later date when one of the two lists has no number. When one of the two is an OCSP answer, the later date decides. A newer answer also replaces an older favourable one of the same scope. With more than one signature token, the earliest verified one counts. Otherwise `timestampEvidence` is `unverified` with one of these reasons, and the signature is evaluated without the token:

| Reason                    | Meaning                                                                                |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `tsaTrustMissing`         | No TSA roots were given, or the TSA chain does not reach one of them.                  |
| `chainSearchLimitReached` | The TSA chain search stopped at its limit before trying every path.                    |
| `invalidToken`            | The token is malformed, does not match the signature or fails its own signature check. |
| `tsaRevoked`              | The TSA was revoked by `genTime`, for key compromise or without a stated reason.       |
| `tsaRevocationUnknown`    | The evidence for the TSA is not conclusive, conflicts, or puts the TSA on hold.        |
| `tsaRevocationNotChecked` | There is no evidence for the TSA.                                                      |
| `timestampOrder`          | The token is good, but its time contradicts another verified timestamp.                |

`genTime` accompanies every reason for an authentic token, but it is not proven. The three revocation reasons also carry `revocation`, the report for the TSA chain. A TSA revoked after `genTime` as `unspecified` (stated), `affiliationChanged`, `superseded` or `cessationOfOperation` keeps its token, as RFC 3161 section 4 allows.

A content timestamp (`id-aa-ets-contentTimestamp`) in the signed attributes is checked against the signed content and reported in `contentTimestampEvidence`. It proves that the signature was created after its `genTime`, which `createdAfter` repeats. If a verified token is more than one minute later than another verified token that covers it, the times contradict each other and none of them sets `evaluatedAt`. In a PDF, the verified timestamps of an earlier signature are also a lower bound for every later signature, because the later one covers them. The one-minute tolerance is a SignatureKit policy.

When the embedded evidence shows the signer certificate revoked after `evaluatedAt`, `laterRevocation` carries the time and reason. It never describes an intermediate CA. When the evidence gives several later dates, it carries the earliest. `chainValid` is also `false` while a certificate is on hold: `verifyDetachedCms` reports the state of the chain, not an ETSI verdict. While signing, the engine accepts a TSA response only when its `genTime` is at most five minutes behind the local clock and not ahead of it. The five-minute limit is a SignatureKit policy, not a rule from an RFC. To sign with CAdES AD-RT, pass `policy: "AD-RT"` and `timestamp: { tsaUrl, trustedRoots: [tsaRoot] }`. Without `timestamp`, `signDetachedCms` needs no `EvidenceFetcher`; with one, its type requires it. The options are validated once when the Effect runs, so changing the object afterwards cannot turn an offline signature into an AD-RT one. When the TSA fetch itself fails, the `CmsError` carries the fetcher's `evidenceCode`, and `status` only for a non-2xx HTTP response (an empty 200 body is `response` without `status`). A TSA that answers but rejects the request or returns no token fails with `cms.TIMESTAMP_ERROR` and no `evidenceCode`. The TSA URL is never written into `reason`. Rejected input carries `schemaName` and `issueMessage`.

## ICP-Brasil PDF signing

`PdfSignatures.stampFacts(signer)` and `prepare(revision, { signer, field, appearance, policy })` accept the same external signer. The callback runs on `confirm(preparationId)`. A1 callers continue to pass `session`. `pdfSignaturesLayer` is offline: preparing an AD-RT, AD-RV or AD-RA signature with it fails with `operationUnavailable`. `pdfTimestampSignaturesLayer()` requires an `EvidenceFetcher` (for example `evidenceFetcherHttpLayer` over an `HttpClient` and a `NetworkPolicy`) and provides the same `PdfSignatures` together with `PdfTimestamps`. `signIcpBrasilPdf` requires `PdfTimestamps` for AD-RT, AD-RV and AD-RA, so a timestamped policy over the offline layer is a type error; AD-RV and AD-RA also need an `EvidenceFetcher` and a `NetworkPolicy` in the program's own environment to collect validation data. `nodePdfSigningLayer()` provides `PdfTimestamps`, which is enough for AD-RT, but keeps its fetcher private; for AD-RV and AD-RA merge an evidence layer next to it:

```ts
import { Layer, ManagedRuntime } from "effect";
import { evidenceFetcherHttpLayer } from "@signature-kit/engine/evidence-fetcher";
import { signIcpBrasilPdf } from "@signature-kit/engine/icp-brasil";
import {
  nodeNetworkPolicyLayer,
  nodePdfSigningLayer,
  nodePinnedHttpClientLayer,
} from "@signature-kit/engine/node";
import type { ExternalSigner } from "@signature-kit/engine/cades";
import type { RevisionRef } from "@signature-kit/engine/rpc";

declare const revision: RevisionRef;
declare const signer: ExternalSigner;
declare const root: Uint8Array;

const network = nodePinnedHttpClientLayer.pipe(Layer.provideMerge(nodeNetworkPolicyLayer()));
const evidence = evidenceFetcherHttpLayer.pipe(Layer.provideMerge(network));
await using runtime = ManagedRuntime.make(Layer.merge(nodePdfSigningLayer(), evidence));

const signed = await runtime.runPromise(
  signIcpBrasilPdf(revision, {
    signer,
    field: { kind: "existing", name: "Signature" },
    appearance: { kind: "visible" },
    policy: "AD-RA",
    timestamp: { tsaUrl: "https://tsa.example.org", trustedRoots: [root] },
    validation: { trustedRoots: [root], hosts: ["ocsp.example.org", "crl.example.org"] },
  }),
);
```

```ts
import { signIcpBrasilPdf } from "@signature-kit/engine/icp-brasil";
import type { ExternalSigner } from "@signature-kit/engine/cades";
import type { RevisionRef } from "@signature-kit/engine/rpc";

const archive = (revision: RevisionRef, signer: ExternalSigner, root: Uint8Array, tsaUrl: string) =>
  signIcpBrasilPdf(revision, {
    signer,
    field: { kind: "existing", name: "Signature" },
    appearance: { kind: "visible" },
    policy: "AD-RA",
    timestamp: { tsaUrl, trustedRoots: [root] },
    validation: { trustedRoots: [root], hosts: ["ocsp.example.org", "crl.example.org"] },
  });
```

### Retry a confirmation

`PdfSignatures.confirm(preparationId)` keeps at most one signature per preparation. After a failure or an interruption, the next step depends on how far the first call got:

| What happened to `confirm`                                                                                                            | What to do                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| It returned a receipt.                                                                                                                | Nothing. Another `confirm` returns the same receipt.                                                                              |
| It stopped before the signer returned a signature.                                                                                    | Call `confirm` again. The signer is called again.                                                                                 |
| The signature was made, but the timestamp request failed or was interrupted.                                                          | Call `confirm` again. It reuses the signature, requests a new timestamp and does not call the signer.                             |
| It was interrupted after the PDF was signed, and no caller received the receipt.                                                      | Call `prepare` again. The engine releases the signed revision and the preparation, and `confirm` fails with `preparationUnknown`. |
| It failed with `preparationExpired` (more than 15 minutes after `signedAt`) or `certificateExpired`, or the preparation was released. | Call `prepare` again, with a valid certificate if the old one expired.                                                            |

An A1 signature cannot be interrupted halfway. An `ExternalSigner` call can, so you can cancel a request that waits for approval. If you interrupt the call while the provider works, the engine cannot know whether the provider signed. The preparation stays valid, and the next `confirm` calls `sign` again with the same attributes, hash and content digest, so the provider may sign twice. If that matters, use a hash of the signed attributes as the provider's idempotency key, or look up the earlier request inside `sign`.

`signedAt` is the time of `prepare`. If you pass a resolved stamp, it is the stamp's `signedAt` instead, so the window can close earlier.

A signature that does not match the certificate is not kept, and the next `confirm` calls the signer again. If its encoding does not fit the certificate's key, for example an RSA signature of another length, `confirm` fails with `signFailed` and `cmsCode` `cms.SIGN_ERROR`. If the encoding fits but verification rejects the signature, it fails with `selfVerificationFailed`.

Closing or replacing an A1 session drops the signatures it kept for retries. Its preparations then fail with `staleGeneration`. An `open` that fails keeps the current session. A file whose private key does not match its certificate fails with `keyImportFailed`.

AD-RB signs a base revision. AD-RT adds a signature timestamp. AD-RV requests B-LT with signer and TSA validation data in DSS/VRI. Use `pdfTimestampSignaturesLayer()` (with the PDF tools layer or its lazy loader) for AD-RT, AD-RV and AD-RA. The incremental editor writes each evidence stream once and references it from both dictionaries. The [ITI PAdES policy list](https://www.gov.br/iti/pt-br/assuntos/repositorio/lista-de-politicas-de-assinatura) calls this complete-data policy **AD-RC**. The PDF and report use its actual OID. AD-RA adds a document timestamp covering the evidence. Configure allowed hosts for certificate URLs, exact or as `*.example.org`, or supply trusted `ocspUrl` and `crlUrl` overrides. An override applies to the signer certificate. The other certificates use it only when they have no URL on an allowed host. Release the returned revision through `Documents` when finished. Every intermediate revision is released when signing fails or is interrupted, including while preparation, the OCSP lookup or the document timestamp request is in flight. Malformed options fail with `LocalError` `validationDataFailed` and `detail: "IcpBrasilPdfOptions"` before any revision is prepared. When the signature timestamp fetch fails, `LocalError` reports `cmsCode` and the fetcher's `evidenceCode`, plus `status` for a non-2xx HTTP response. A TSA rejection has no `evidenceCode`, and the AD-RA document timestamp request fails with its `CmsError` directly.

`ltvLevel` and `ltv.level` stay at B-B unless the signer chain is trusted. They also stay at B-B when no timestamp has a TSA proven good. B-LT and B-LTA need a DSS with revocation data and embedded evidence that shows the signer and each timestamp authority good. That evidence may be in the CMS, in a timestamp token or in the DSS. B-LTA also needs a document timestamp that covers all the evidence for the signer and for the earlier timestamps. Evidence that only the token of that document timestamp carries supports the verdict but not B-LTA. Only the last document timestamp may lack data for its own authority. Data fetched online never raises the level to B-LT.

`profileEvidence.observedLevel` describes the PDF structure. `verifiedLevel`, `policyHashValid`, `complete` and `missing` describe the evidence the engine verified. `complete` is false and `missing` lists `tsaRevocation` when no evidence shows the timestamp authority good, as happens offline with a token that carries none. The policy checks cover the signed identifier and digest plus the reported evidence requirements. They do not certify regulatory compliance or replace an independent validator.

## Bundling

`pdfCoreFileLayer` reads `new URL("./signature-kit.wasm", import.meta.url)` through the file system. The npm package ships `dist/wasm/signature-kit.wasm` next to `dist/wasm/file.js`. When deploying a server bundle, keep the package external and ship its files together so the relative URL still points to the Wasm file.

- **Nitro 3 / Vercel.** With the `vercel` preset, include `traceDeps: ["@signature-kit/engine"]` in the Nitro config (or the `nitro({ ... })` Vite plugin options). Check that the traced package in the function output includes `dist/wasm/signature-kit.wasm`. [Nitro dependency tracing](https://nitro.build/config/build#tracedeps)
- **Next.js.** Use the Node.js runtime and add `"@signature-kit/engine"` to `serverExternalPackages`. For a traced deployment, check the route's trace and, if necessary, add `"./node_modules/@signature-kit/engine/dist/wasm/signature-kit.wasm"` to `outputFileTracingIncludes` for the routes that use the layer. [External packages](https://nextjs.org/docs/app/api-reference/config/next-config-js/serverExternalPackages) · [Output file tracing](https://nextjs.org/docs/app/api-reference/config/next-config-js/output)
- **esbuild.** Use `--platform=node --format=esm --external:@signature-kit/engine` and deploy the installed package with the bundle. The external flag also covers the `/file` subpath. [esbuild external](https://esbuild.github.io/api/#external)
- **Vite.** For client and worker builds, use `pdfCoreBrowserLayer`. Vite 8's static asset handling rewrites its `new URL("./signature-kit.wasm", import.meta.url)` to the emitted Wasm asset in production, including when imported by the A1 worker. For a Vite SSR server using the file layer, keep the package external and ship the installed files. [Vite asset handling](https://vite.dev/guide/assets.html#new-url-url-import-meta-url)

## Inspect a PDF on Node

Save this as `inspect.mjs` and run `node inspect.mjs document.pdf` to print each page’s media box.

```js
import { readFile } from "node:fs/promises";
import { NodeServices } from "@effect/platform-node";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { Effect, Layer } from "effect";

const path = process.argv[2];
if (path === undefined) {
  console.error("usage: node inspect.mjs <document.pdf>");
  process.exit(1);
}
const pdf = await readFile(path);

const program = Effect.gen(function* () {
  const core = yield* PdfCore;
  const inspection = yield* core.inspect(pdf, { text: true, links: true });
  return inspection.pages.map((page) => page.mediaBox);
});

const runtime = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));
console.log(await Effect.runPromise(program.pipe(Effect.provide(runtime))));
```

### Compose a PDF

```ts
import { NodeServices } from "@effect/platform-node";
import { compose, Document, Heading, Page, Paragraph, Stack } from "@signature-kit/engine/compose";
import { composeFileLayer } from "@signature-kit/engine/wasm/compose";
import { Effect, Layer } from "effect";
import { Digest } from "effect/crypto";

const report = Document(
  Page([
    Stack(
      [
        Heading("Relatório"),
        Paragraph("Gerado localmente com a fonte IBM Plex Sans incluída no pacote."),
      ],
      { gap: "md" },
    ),
  ]),
);

const pdf = compose(report, { metadata: { title: "Relatório" } }).pipe(
  Effect.provide(composeFileLayer.pipe(Layer.provide([NodeServices.layer, Digest.layerWebCrypto]))),
);
```

Define reusable styles with `createStyles`. The last supplied value wins in `cx`, which skips `false`, `null` and `undefined`. Text inherits typography from the page and enclosing stacks and rows. A more specific value overrides the inherited one.

```ts
import { createStyles, cx, DataTable, Document, Page } from "@signature-kit/engine/compose";

const styles = createStyles({
  body: { family: "Plex Sans", fontSize: 11, lineHeight: 1.4 },
  heading: { fontWeight: 700 },
  accent: { color: "accent" },
});
const items = DataTable({
  rows: [{ description: "Papel A4", quantity: 10 }],
  columns: [
    { label: "Item", key: "description", grow: 1 },
    { label: "Quantidade", key: "quantity", width: 90, align: "right" },
  ],
  headerStyle: cx(styles.heading, styles.accent),
  zebra: true,
});
const order = Document(Page([items], { style: styles.body }));
```

Each column can use `render(row, index)` to return text, a number or a compose node. The column width and alignment apply to both header and body. Use `repeatHeader: false` for a header on the first page only.

Color fields accept a palette token or a `#rrggbb` hex string. Tokens are `ink`, `muted`, `paper`, `line`, `accent`, `tint`, and `white`. Pass `theme` on the compose options (it is document metadata, next to fonts) to remap those tokens and to set `fontFamily`. The built-in palette and `Plex Sans` stay in force when `theme` is omitted, and tokens are resolved once during encoding.

`textDecoration` on a text style or span is `"underline"` or `"lineThrough"`. Each run is a filled rectangle taken from the font's `post` underline metrics or `OS/2` strikeout metrics, in that span's color, including across line wraps.

Flowing stacks and tables repeat padding, backgrounds, borders and rounded corners on each page fragment. Tables repeat their header with the first row of each fragment. An oversized atomic block reports its kind, measured height and available height in points.

`SignatureField("approval", { placeholder: "Sign here" })` puts the prompt in the unsigned widget appearance. The default appearance is empty. The field name stays in the AcroForm metadata. Use `Anchor` for a searchable text marker.

A page `background` node is laid out on the full paper box, ignoring page margins, and painted before the header, body, and footer. `pageNumber` and `totalPages` work there the same way they do in a header.

`rotate` on a view, text, image, or shape is clockwise degrees around that box's center. It changes painting only, so flow layout stays put; that is what places a diagonal watermark.

`firstPage` overrides `margins`, `header`, `footer`, and `background` on page 1. Later pages, including content that breaks forward, use the page's own margins and bands.

A style `margin` may be negative. A header box with `margin: [-top, -right, 0, -left]` and matching `padding` paints its background to the paper edges while its text stays inside the page margins, and the band grows with the text it holds.

### Vector graphics

`Drawing(shapes, style, { viewBox, fit })` paints vector shapes inside a layout box. Coordinates start at the box's top-left corner, in points, with Y pointing down. A `viewBox` scales the drawing into the box (`fit` is `contain`, `cover`, or `stretch`).

- Shapes: `PathShape` (`move`, `line`, `cubic`, `quadratic`, `arc`, and `close` segments), `RectShape` with a corner radius, `EllipseShape`, `LineShape`, and `PolygonShape`.
- Paint: `fill` and `stroke` take a color or a gradient. `LinearGradient` and `RadialGradient` are written as native PDF shadings (axial and radial, with a stitched function for the stops), never as images. Gradient coordinates are fractions of the shape's bounding box unless `units` is `"user"`. A stop with `opacity` below 1 adds a luminosity soft mask.
- Stroke: `strokeWidth`, `dash`, `dashPhase`, `lineCap`, `lineJoin`, and `miterLimit`.
- Transparency: `fillOpacity`, `strokeOpacity`, group `opacity`, and `blend` (`multiply`, `screen`, `overlay`, `darken`, `lighten`). Group opacity multiplies into each child; it is not an isolated transparency group.
- `GroupShape` applies `transform`, `clip`, and `opacity` to its children. `translate`, `scale`, `rotate`, and `multiply` build the matrix.
- `Layer` stacks its children at the same origin. Each child positions itself with `margin`, so a `Layer` in a page `background` places bands, watermarks, and ornaments absolutely, out to the paper edge, on every page or only on the first through `firstPage.background`.
- `Clip` clips layout children (text, images, boxes) to its rounded box (`borderRadius`) or to a path.

The viewer in `@signature-kit/browser` paints shadings, patterns, opacity, blend modes, and clips. It does not composite ExtGState soft masks yet, so a gradient with transparent stops looks opaque there; Poppler and pdf.js render it.

Lists (`List(items, { marker, start, markers })`, markers `disc`, `dot`, `dash`, `decimal`, `lowerAlpha`, `upperAlpha`, `lowerRoman`, `upperRoman`, `none`) keep each marker on its item's first line across page breaks. `markers` replaces the label of individual items by position, such as `["[x]", "[ ]"]`. `borderTopWidth`, `borderRightWidth`, `borderBottomWidth`, and `borderLeftWidth` paint single edges. `textIndent` moves only the first line of a paragraph. `keepWithNext` moves a block to the next page together with the first lines of its next sibling. `keepTogether` moves a block whole when it fits on a fresh page and otherwise lets it break. A vertical `margin` on a splitting column, list, or table is collapsed at page breaks. `InlineLink(text, href)` and span `href` accept `https:`, `http:`, `mailto:`, and `tel:` URIs and write one link annotation per line. Image bytes must be PNG, JPEG or WebP files. Other formats, and PNG or WebP files that are cut off, fail with `unsupportedImage`. A JPEG needs a readable header; `Photo` decodes its pixels and fails with `composeFailed` when they are cut off, while `Image` embeds the file as it is. `breakBefore: "odd"` or `"even"` opens a block on the next right-hand or left-hand page. Inside a row, a kept-together stack or another block that cannot split, the whole block moves; columns, lists and tables split before the child that asks for the break. A list with a background, border, padding or horizontal margin does not split there and moves whole.

### Dither and generated patterns

`Dither(art, style)` turns a tone source into an image of 2 to 16 palette colours drawn in fixed-size cells. Sources are `image` (PNG or JPEG bytes, read as luminance), `linear`, `radial`, `noise` (with optional contour `bands`), and `text` (the coverage of a fitted line of text). Methods are `bayer2`, `bayer4`, `bayer8`, `blueNoise`, `floydSteinberg`, `atkinson`, `halftoneDots`, and `halftoneLines`. `cell` is the cell side in points, `fade` dissolves the art into the last palette colour along an angle or, with `center` and `radius`, outward along an ellipse (a half-moon, arc, or rising sun that blends into the paper), `knockout` makes that colour transparent, and `blend: "multiply"` overprints the ink. The PDF stores a 1, 2, or 4-bit indexed image (a 1-bit stencil mask for a two-colour knockout), so a full-width band costs a few kilobytes. Viewers that smooth images enlarged less than four times can soften the cells on screen.

`Glyphs(art, style)` samples the same sources on a grid and draws one mark per cell: a `characters` ramp (ASCII art), a `sequence` phrase repeated wherever the source is dark (text as fill), or `dots` and `squares` sized by tone (dot-matrix and pixel type from a `text` source). Each distinct mark is one reused Form XObject drawn as vector outlines, so PDF text extraction never sees the art.

`PixelGrid` returns vector shapes for a `Drawing`; it adds no image to the PDF. `noiseProfile` gives it a seeded height profile. In `pdf-ui` the elements are `h.dither.art(...)`, `h.glyphs.art(...)`, and `h.drawing.shapes(...)`. Dither, glyph art and the print-safe guard run in `compose-art.wasm`, loaded on demand. A document that uses only charts, SVG, codes or typography features never downloads it.

`Page(body, { printSafe: { edge, coverage } })` makes the engine check the page background before it writes the PDF. `edge` is the unprinted border in points and `coverage` is the largest share of the body area that the background may ink. Both are optional: without `edge` the art may bleed off the page and only the coverage is checked. Near-white colours do not count, opacity weights the result, and overlapping paints add up. A violation fails with `ComposeError` code `printEdgeExceeded` or `printCoverageExceeded`. The art letterheads bleed to the page edge and apply `{ coverage: 0.08 }`. Pass `printSafe` with an `edge` to `Letterhead` to pull the art inside the area an office printer reaches.

### Fonts

Plex Sans is built in. `@signature-kit/engine/fonts` adds `Plex Serif`, `Plex Mono`, and `Geist` through the `FontLibrary` service: `withFonts(document, options)` walks the document, picks the nearest bundled weight and style for every face it uses, and loads only those faces. `fontLibraryFileLayer` and `fontLibraryBrowserLayer` from `@signature-kit/engine/wasm/fonts` provide the service. Every face is subset on embedding.

### Rich text

`richText(json, options)` from `@signature-kit/engine/rich-text` decodes Tiptap/ProseMirror JSON and returns compose nodes. It supports:

- headings, paragraphs (with alignment) and hard breaks
- bullet, ordered and task lists
- blockquotes, code blocks and horizontal rules
- tables, with a repeated header row when the first row only has header cells
- PNG, JPEG and WebP images, from `data:` URIs, the `options.images` map or the batch resolver passed as third argument. Other formats, unreadable headers, and PNG or WebP bytes that are cut off fail with `unsupportedImage`; `data:` URIs above 64 MiB per image or 128 MiB per document fail with `invalidDocument` before they are decoded; an image whose bytes nobody supplied is left out
- the marks `bold`, `italic`, `underline`, `strike`, `code`, `textStyle` color and `link`

Unknown node types fall back to their children.

### Documents in Effect UI

Set `page.book` to a `BookMaster` with `inside` and `outside` margins. Choose `binding` (`left` or `right`), `pageBreak` (`any`, `odd` or `even`), `rectoHeader` and `versoHeader`. Use `suppressOpenerHeader` to omit the first header of a section. A `{ kind: "runningHead", level: 1 }` inline displays the current level-one title. Effect UI exposes `h.page.book(master)` and `h.runningHead.level(1)`.

`@signature-kit/engine/pdf-ui` is an Effect UI vocabulary for PDF documents. Write a component with `component(...)`: `h.document`, `h.page`, `h.header`, `h.footer`, `h.view`, `h.row`, `h.text`, `h.span`, `h.link`, `h.list`/`h.item`, `h.table`/`h.thead`, `h.image`, `h.rule`, `h.pageNumber`, `h.totalPages`, `h.signature`, `h.anchor` and `h.fragment` (compose nodes, such as rich text) mirror the compose IR. `composeView(component, props, options)` prerenders the component with Effect UI's renderer, lowers the element tree to the Schema-validated IR, loads the fonts the document uses, and writes the PDF with the Rust/WASM engine.

`pdf-ui`, `pdf-stamps`, `pdf-validation-report` and `pdf-letterheads` use `effect/ui`, included in the `effect` peer dependency. No additional UI package is required. The view helpers in `pdf-blocks` use only the UI types.

`@signature-kit/engine/pdf-blocks` adds view functions for common documents: `DocumentHeader`, `SignatureBlock` (a signature field or an invisible anchor for v2 text placement) and `ProposalItems` (repeated table header, totals and discount).

### Charts, SVG and codes

`@signature-kit/engine/graphics` builds compose nodes for data graphics. Everything is drawn as PDF vectors: no raster images, and text stays selectable.

- `Chart(spec)` takes a `ChartSpecSchema` value: `bar` (vertical or horizontal; grouped or stacked), `line` and `area` (multiple series, optional smoothing and target lines), `pie` and `donut`, or `scatter`. Scales are linear, band or time, with nice ticks. Numbers, `R$`, percentages and dates are formatted with `Intl` in `pt-BR` by default. The Rust layout measures every label: axis gutters fit the widest tick, band labels wrap at word boundaries, crowded ticks are thinned, and data labels that collide are dropped.
- Colors follow a validated categorical order. A single series uses the theme `accent`. `palette: "monochrome"` and `patterns: true` add hatch patterns so that series stay distinct in black and white.
- `Sparkline` and `KpiTile` cover dashboard rows. `Legend` is exported for custom layouts.
- `Svg(source)` parses an SVG subset into the same vector drawing that `drawing` nodes use. The subset covers paths, shapes, groups, `use`, transforms, linear and radial gradients, clip paths, opacity and CSS classes. Company logos stay vectors. Text, images, scripts, `foreignObject`, masks, filters, patterns, markers, DOCTYPE entity declarations, cyclic or overly deep references and oversized input are rejected with a typed `ComposeError`.
- These nodes run in the separate `compose-art.wasm` engine, loaded on demand. The signing engine does not include them, so a signature badge cannot contain them.
- `QrCode(data, { errorCorrection })` writes QR Codes in byte, alphanumeric or numeric mode at levels L, M, Q and H. Non-ASCII text is marked with ECI UTF-8. `Barcode(data, { symbology })` writes Code 128, EAN-13 (it computes the check digit for the printed text) and ITF.

`pdf-ui` adds `h.svg.source(svg)` and `h.code.symbology(...).data(...)` leaf elements, and `h.fragment.nodes([...])` embeds any `graphics` node directly.

### Letterheads

Use `Letterhead(h, { design: "customImage", image, safeMargins: [72, 48, 72, 48] })` to cover every A4 page with PNG or JPEG bytes. Margins are in points, ordered top, right, bottom, left, and default to 52 on each side. An optional `brand` adds a footer. Pass `signatories` to reserve the rubric strip.

`LETTERHEAD_CATALOG` from `@signature-kit/engine/letterheads` and `STAMP_CATALOG` from `@signature-kit/engine/stamp` list presets with `id`, `group`, `labels` and `descriptions` in `pt-BR` and `en-US`. Both modules export `contrastRatio(foreground, background)` and `meetsWcagAA(foreground, background, largeText?)` for six-digit hex colors.

`signer.signPdf` inside `withA1` accepts `rubricConfig` independently of `stamp`. Pass a stamp preset or configuration with `signatoryId` for the corresponding rubric field. For a specific field, use `rubric: { kind: "rubricConfig", name: "rubric-owner", config: "compact" }`. An explicit `rubric` takes precedence over `rubricConfig`.

`@signature-kit/engine/pdf-letterheads` turns a `Brand` into letterhead ("papel timbrado") page furniture. The seven art designs are `chapada`, `scanline`, `horizon`, `stipple`, `bitmap`, `riso`, and `ascii`. Each is one module under `src/letterheads/` that only combines the public dither and vector pattern primitives with internal letterhead components. Each design has two art zones: a hero at the top of the first page and footer art on every page. The art bleeds 3 pt past the page edges it touches and ends in curves whose dither density falls off into the paper, never in a straight band. `sheet(inset)` gives the art its box (full bleed by default, inside the safe edge when `printSafe.edge` is set), `footMargin(height)` reserves the footer in the page's bottom margin so body text never runs into it, and `Imprint` places the legal name, CNPJ, address, contacts, and page number once on the paper above the footer art. Later pages carry a one-line header. The designs assume A4 pages and put no texture behind body text. `chapada` and `bitmap` take an optional `artwork` photo (PNG or JPEG bytes) and dither it in the brand colours; `chapada` also takes a `highlights` mask. The ten classic designs are `classic`, `topBand`, `sideStripe`, `minimal`, `formal`, `editorial`, `ledger`, `corner`, `institutional`, and `photo`. Each puts the full letterhead on page 1 and a slim header on later pages. Its footer carries the legal name, the CNPJ, the address, contacts as `tel:`/`mailto:`/`https:` links, and "Página X de Y". Logos keep their aspect ratio inside a fixed box; without a logo the designs draw a mark from the company initials. Text on a brand band is white or ink, whichever meets WCAG AA (4.5:1) against the band color.

```ts
import { brandTheme, Brand } from "@signature-kit/engine/letterheads";
import { Letterhead } from "@signature-kit/engine/pdf-letterheads";
import { component, composeView } from "@signature-kit/engine/pdf-ui";
import { Effect, Schema } from "effect";

const Proposal = component({
  name: "Proposal",
  props: Schema.Struct({ brand: Brand }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.document(
      Letterhead(h, { design: "topBand", brand: h.props.brand }).children(
        h.text("Proposta de preços."),
      ),
    ),
});

const pdf = Effect.gen(function* () {
  const brand = yield* Schema.decodeUnknownEffect(Brand)({
    name: "Axen Engenharia e Construções Ltda.",
    cnpj: "11.222.333/0001-81",
    contact: { phone: "+55 11 3456-7890", email: "licitacoes@axen.com.br" },
    colors: { primary: "#10344a" },
    typography: { heading: "Plex Serif" },
  });
  return yield* composeView(Proposal, { brand }, { theme: brandTheme(brand) });
});
```

`Brand` requires only `name`. It validates the CNPJ check digits, including the alphanumeric format. `logo.width` and `logo.height` are the image's intrinsic pixel size. `brandTheme(brand)` maps `colors.primary`, `secondary`, and `neutral` to the palette tokens and `typography.body` to the document font. The letterheads set `typography.heading` on the company name. Provide `FontLibrary` (`fontLibraryFileLayer` or `fontLibraryBrowserLayer`) next to the compose runtime.

The browser worker exposes the same operation as `LocalClient.composeDocument({ document })`.
It returns an immutable revision handle for inspection, rendering, export, and signing.
For Vite production builds, set `worker.format` to `"es"` to keep the bundled fonts in their own lazy-loaded module.

### Signable documents

A signable document declares its signatories (`Signatories` from `@signature-kit/engine/signatories`: one to six, unique ids). `Letterhead(h, { design, brand, signatories })` reserves one rubric slot per signatory (`h.rubric`, a push-button form field named `rubric-<id>` with one widget per page) on every page that does not carry a signature field, and `SignaturePanel` from `@signature-kit/engine/pdf-stamps` lays out one `/Sig` field per signatory (`signature-<id>`) in one or two columns that never split across pages. Compose the body with `DocumentHeader` and `ProposalItems` from `@signature-kit/engine/pdf-blocks`. Use `h.fragment.nodes([Facts(items)])` to embed facts from `@signature-kit/engine/compose`.

`letterheadZones({ design, brand, page, signatories })` returns each letterhead's zones in PDF points (`[left, bottom, right, top]`): `safe` (free of art and bands), `art`, `rubrics` (one slot per signatory, exactly where the composed document puts them) and `signature` (the preferred block zone).

Stamps and rubrics are Effect UI components: a `StampView` is `(h, { data, size }) => view`. `StampConfig` (`@signature-kit/engine/stamp`) is the Schema-validated, JSON-serializable data form, `Stamp(config)` and `RubricMark(config)` build the components, `stampViews` holds the four standard presets (`classic`, `manuscript`, `seal` and `compact`) and the nine artistic presets (`chapada`, `horizon`, `scanline`, `stipple`, `riso`, `bitmap`, `ascii`, `portrait` and `guilloche`), and `letterheadStamp(design, brand, overrides)` derives one from the letterhead. `stampSize(config)` is the declared stamp size in points. `signatoryAppearance({ report, id, facts, fields, signatory, stamp, rubric, fit })` composes both into the `field`, `appearance`, `rubric` and `signatory` options of `PdfSignatures.prepare`; the rubric is stamped in the same incremental revision as the signature, as a form fill, with one composed mark per widget size. `composeStamp(view, props, "strict" | "shrink")` fails with a typed `ComposeError` when a stamp does not fit one page of its declared size, or lays it out larger and scales it down. Stamps are composed where the document is composed, so they can use every `pdf-ui` element, including `h.code` and `h.dither`. `composeStamp` needs the `PdfCore` service to read the composed page count.

The identity on a stamp comes from the signing certificate. `PdfSignatures.stampFacts(session)` returns the holder name, the masked CPF or the CNPJ, the organization, the issuer, the legal level (`icpBrasil` for a certificate with the ICP-Brasil holder profile whose chain reaches a bundled ICP-Brasil root offline at the signing time, otherwise `electronic`) and the signing time. Stamp components read those facts from `data`; only `role`, `reason` and `location` are free fields. `prepare` extracts the text of the composed stamp and fails with `stampIdentityMismatch` when it does not show the certificate name, or shows another CPF or CNPJ, another time, another issuer after "emitido por", or "ICP-Brasil" or "qualificada" when the level is not `icpBrasil`. `prepare` also fails with `signatoryMismatch` when the declared `signatory` is not the certificate holder (the document decides; the name is compared only when no document is declared). `stampReason` on that error is `noReadableText` when the name is not readable and `contradictsCertificate` when the text says something else. The stamp check reads text only, and a preparation with a custom stamp or rubric says so with `stampCheck: "textOnly"`. Text that is invisible, almost transparent, smaller than 1 pt, outside a clip or off the page does not count as shown. The check does not compare colors and does not read images or vector drawings, so a name in the color of its background, or one covered by an image, still passes. One signing time is used for the stamp, `/M` and the CMS `signingTime`: stamp facts are accepted for 10 minutes and a preparation for 15. That time is the signer's clock, not a timestamp.

Only a read-only push button named `rubric-<id>` with no action is treated as a rubric. A rubric counts as done when its value was written in the revision of the signatory's own signature (`signatoryProgress` returns `rubricated` and `rubricForeign`); a value written elsewhere makes `prepare` fail with `rubricForeignValue`. `PdfVerification.compare` accepts that rubric and the stamp's plain URI link in the signature revision, and reports any other form fill as `unexpectedChange`.

Art stamps put dither, halftone, glyph art, vector drawings or a duotone photo behind the text. Set `StampConfig.art` (`style`, `intensity`, `fade`, `second`, `photo`) and build the component with `stampSource(config)` and `rubricSource(config)`, or write a `StampDesign` yourself: `art` is painted as the page background, `content` is the text, `text(size)` gives the text insets and `coverage` is the largest share of the text area the art may ink. Art over that limit fails with `printCoverageExceeded`. Stamps with art are composed by `compose-art.wasm`; the signing engine only imports the finished form.

### Managed runtime

```ts
import { Effect, ManagedRuntime } from "effect";
import { nodePdfCoreLayer, PdfCore } from "@signature-kit/engine/node";

declare const pdf: Uint8Array<ArrayBuffer>;

await using runtime = ManagedRuntime.make(nodePdfCoreLayer);
const core = await runtime.runPromise(Effect.service(PdfCore));
const { pages } = await runtime.runPromise(core.document(pdf));
const chunk = await runtime.runPromise(core.merge([{ pdf, pageIndexes: [0, 1] }]));
const turned = await runtime.runPromise(
  core.transform(pdf, [{ op: "rotate", degrees: 90, pages: [{ start: 0, end: 0 }] }]),
);
const pieces = await runtime.runPromise(core.split(pdf, { kind: "everyPages", pages: 10 }));
```

`transform` applies page steps in order. `select` and `delete` take inclusive page ranges. `reorder` is a permutation of every page. `rotate` adds 90, 180, or 270 degrees to the rotation the page already has, including rotation inherited from a parent node. `crop` sets the CropBox to a rectangle in PDF user space and rejects a box outside the resolved MediaBox. `flatten` paints each non-signature widget's normal appearance into the page content and removes those fields. Empty signature fields remain available by default. `insertBlank` inserts a page at an index, with an explicit size or the neighbouring page's media box. `split` returns standalone documents for `everyPages`, explicit `ranges`, or `maxBytes`, each with `{ bytes, overBudget }`.

`maxBytes` groups pages from an estimate, then measures the written file. For each page the estimate is the encoded length of every stream the page reaches (content, resources, fonts, images, and appearances) plus 48 bytes for each other reachable object. Filters are not decoded. An object shared by pages in the same output is counted once, on the first page that reaches it. Each output reserves 4096 bytes for the catalog, page tree, and cross-reference table. When a written output exceeds the budget, the group is rewritten into smaller documents until each one fits. A single page that is larger than the budget by itself is emitted alone and flagged with `overBudget`.

Signed PDFs fail with `pdfCore.SIGNED_PDF`. Pass `invalidateSignatures: true` to allow the rewrite. The same option lets `flatten` remove signature widgets.

Use `PdfEngine.transform(revision, steps, options?)` or `LocalClient.transformPdf(revision, steps, options?)` to get `{ revision }`. Use `PdfEngine.split(revision, plan, options?)` or `LocalClient.splitPdf(revision, plan, options?)` to get `{ revisions, overBudget }`. The outputs are immutable revision handles, and `overBudget` lists zero-based indexes into `revisions`. Release the returned handles when you no longer need them.

Use `PdfEngine.fitPdf(revision, { maxBytes, split: true })` inside a scope to optimize before splitting. Set `reserveSignature` to keep bytes free for a later PAdES signature. A source that already fits `maxBytes - reserveSignature` is returned as it is, without optimization. Each part carries a new revision and its own `overBudget` flag. The scope releases the output revisions and preserves the input. `LocalClient.fitPdf(bytes, settings)` exports each part as bytes and releases temporary revisions automatically.

`text` returns one reading-order plain-text string per page (pdftotext style). It clusters positioned runs into lines, splits lines into cells on wide gaps, groups cells into blocks, orders blocks with an XY-cut (columns are read column by column, table rows row by row), honours `/Rotate` and sideways text, and ignores content streams that cannot show text. A gap between two glyphs becomes a space when it exceeds half the width of the font's space (clamped to 0.1–0.2 em; a subset font that leaves the space without a width uses the width of `.` or `,`, and a font without a space in its encoding uses 0.2 em), so tightly justified `TJ` arrays keep their word breaks while kerning stays inside words. A line split into cells whose neighbours above and below are single cells starting at the same left edge, such as a numbered code line with an indented statement, stays one line.

Before lines become blocks, the page is split into column regions. A column gutter is a vertical strip that stays empty for at least four consecutive lines with text on both sides. Gutter widths are measured in the line's body text size (the size of its longest run), so a large margin icon does not bridge a gutter, and a lone bullet glyph stays attached to the text after it. A gutter is kept only when both sides read as columns: prose (about three or more words of three or more letters per line, at least a quarter of the line breaks continue a sentence, and at least a quarter of the lines leave less than 4 em between the two sides) or, for gutters narrower than 4.5 em, an index-style list of at least twelve lines with about one word of three or more letters per line (so columns of form numbers such as `1120S:` count) whose lines start on at most four indent levels within 5 em. Gutters where at least 60% of the paragraph breaks of the side with more breaks line up with the other side are table columns and stay together. Text above a gutter is read first, then the left side, the right side and the text below it, recursively, so a title spanning two columns comes before both and 3–4 narrow columns are read one after the other even when the gutter is only about 1 em wide. Each region gets its own lines, borderless tables and blocks, so prose columns never become table cells. Small text (under 91% of the page's dominant size) at the bottom of a column that is not the last one, such as a footnote or copyright notice, moves to the end of the page. Superscript and subscript runs (45–80% of the neighbouring size, at most six characters, touching it horizontally and inside its line band) join that line, so footnote markers stay with their text:

```ts
import { PdfCore } from "@signature-kit/engine/node";
import { Effect } from "effect";

declare const pdf: Uint8Array<ArrayBuffer>;

const textPages = Effect.gen(function* () {
  const core = yield* PdfCore;
  return yield* core.text(pdf, { pageIndexes: [0, 1] });
});
```

`pageIndexes` is optional; omitted, every page is returned. Pages whose content cannot be decoded come back as empty strings instead of failing the document.

Text options:

- `format`: `"text"` (default) or `"markdown"`. Markdown keeps the reading order of `text` (columns that each hold flowing paragraphs are read column by column) and groups lines into paragraphs: a line joins the previous one unless the vertical gap exceeds the line pitch, a list or clause marker starts it, the size or emphasis changes, or the previous line ends a sentence and the next word would have fit on it; in an index, a line ending in a page number also ends the paragraph when the next line is a capitalised entry that ends in a page number or a colon. End-of-line hyphenation is joined with a dictionary-free rule, in this order: the hyphen stays when the next fragment does not start in lowercase, when the left word already has a hyphen or a digit, or for clitics, `ex-`/`pré-` style prefixes and `-feira`; it is dropped when the joined word appears elsewhere in the document; it stays when the hyphenated word appears elsewhere, or when both halves (four or more letters each) appear at least twice as words of their own (`high-`/`level`); it stays when the left fragment has two or more capitals (`GPU-`/`based`); otherwise it is dropped (`administra-`/`tivo` becomes `administrativo`). The same rule applies when a paragraph continues in the next column or on the next page. A paragraph cut by a page break continues on the previous page when it does not end a sentence and the next page starts in lowercase, skipping page stamps in between. Footnotes (small text relative to the page), figure and table captions (`Table 3:`, `Figura 2`) and tables are skipped on both sides, so body text never continues into a footnote or caption; a footnote only continues a footnote. Headings come from the size ratio to the body text, bold or uppercase lines and the numbering depth (`1.` is `##`, `1.1.` is `###`); numbered clauses inside body text stay paragraphs. Bold and italic come from the embedded font (`OS/2`, `head`), the font names and descriptors and fill-and-stroke render mode; when a style covers most of the body text it is not marked. Bullets become `- `, numbered items keep their number, and `a)` or `I -` items keep their marker inside a `- ` item, nested by indentation. Link annotations over text become `[text](url)`, bare URLs stay as they are, and every detected table is a GFM table (`|` escaped, wrapped cell lines joined like paragraphs, merged cells left empty after their first slot). There are no page separators; each page is its own string.
- `dropRunningHeaders` (default `true`): lines repeated in the top or bottom 10% of at least half of the selected pages (markdown: at least three pages and 5% of them) (digits normalised, so `Página 3 de 79` matches `Página 4 de 79`) are dropped, so sentences continue across page breaks. When the repeated line is identical on every page (a fixed address, say) the first page keeps one copy; when its digits change (page numbers) it is dropped everywhere. It needs at least two selected pages. `inspect` is never affected.

Ruled tables (cell borders drawn as strokes or thin filled rectangles, with the CTM applied; clipping-only paths and page-sized frames are ignored) are laid out cell by cell in both formats, so a bordered form reads row by row and a heading below the table never merges into its last cell. Borderless tables are detected from column alignment of the text runs and are structured in `markdown` and `tables` only; `text` keeps the row-major block layout for them.

`tables` returns the structure of every table:

```ts
import { PdfCore } from "@signature-kit/engine/node";
import { Effect } from "effect";

declare const pdf: Uint8Array<ArrayBuffer>;

const pageTables = Effect.gen(function* () {
  const core = yield* PdfCore;
  return yield* core.tables(pdf, { pageIndexes: [0] });
  // [{ pageIndex, bbox, rows, cols, cells: [{ row, col, rowSpan, colSpan, bbox, text }] }]
});
```

`bbox` values are in page user space like `inspect` rects; `row`/`col` follow the visible reading orientation (top to bottom, left to right) even on rotated pages. Merged cells appear once with `rowSpan`/`colSpan` greater than 1.

Pass `mergeAcrossPages: true` to `tables` or to `text` with `format: "markdown"` to join matching tables across consecutive selected pages. Matching uses page-edge placement, column alignment and evidence from the header or body rows. Repeated table headers are removed. In a ruled table, complementary cells can be joined when both row fragments are shorter than nearby whole rows. The matcher uses geometry and row content, so visually indistinguishable tables can still be ambiguous. Enabling the option runs reading-order layout on all selected pages, including in `tables`.

Merged tables include zero-based `pages` in reading order. Standalone tables omit `pages`. The table `pageIndex` and `bbox` describe the first fragment. In merged tables, each cell includes its source `pageIndex` so its `bbox` remains page-local. Markdown renders the merged table in the first page's string and keeps one output string per selected page. Running headers and page numbers are skipped when matching tables, unless `dropRunningHeaders: false` is set in either API.

Marked-content `/ActualText` replaces the glyph text of its span, glyphs fully outside a Form XObject `/BBox` are skipped, and text render modes 4-7 (clip) still extract text, in `text`, `markdown` and `tables`.

`inspect` returns `pages` (`mediaBox`, `cropBox`, `rotate`), `links` (`pageIndex`, `uri`, `rect`), and `text` pages. Each text page carries `rects` (a `Float64Array` of `[x0, y0, x1, y1, fontSize]` per item), `text` (all item texts joined), `offsets` (a `Uint32Array` of `items + 1` UTF-16 code unit offsets into `text`, so item `n` is `text.slice(offsets[n], offsets[n + 1])`), and `styles` (a `Uint8Array` with one byte per item: bit 0 bold, bit 1 italic).

With `graphics: true` the result also carries one `graphics` page per selected page, including pages without text. `rulings` is a `Float64Array` of `[x0, y0, x1, y1, width]` per horizontal or vertical line: stroked segments, the edges of stroked rectangles, and filled rectangles at most 2 pt thick, with the CTM applied and page-sized frames ignored. `images` is a `Float64Array` of `[x0, y0, x1, y1]` bounds per painted image XObject or inline image, also inside form XObjects, clipped to the enclosing form `/BBox`. Both use page user space like text rects. Without `graphics` the array is empty.

By default an item is a run of text that continues on one baseline, so `17/06/2026 15:39:26    MENSAGEM` (two columns drawn by separate text operators) is one item. With `runs: true` an item also ends where its bold/italic style changes, or where the text is repositioned (`Td`, `Tm`, `T*`, a new `BT`) to a point more than 0.2 em past the end of the last visible glyph, which keeps table columns and bold labels apart. Trailing spaces do not count, so a producer that positions every word on its own gives one item per word. A piece positioned within that distance (a `™` drawn by another font) stays in the item, and `TJ` kerning never splits it. `runs` has no effect without `text`:

```ts
import { PdfCore } from "@signature-kit/engine/node";
import { Effect } from "effect";

declare const pdf: Uint8Array<ArrayBuffer>;

const inspection = Effect.gen(function* () {
  const core = yield* PdfCore;
  return yield* core.inspect(pdf, { text: true, links: false, runs: true });
});
```

A style bit is set when every glyph of the item carries it. It comes from the embedded font program, the font name (`Helvetica-Bold`), the font descriptor, and fill-and-stroke rendering. Without `runs` an item can mix styles (its bits then cover only the style shared by all its glyphs), and embedded TrueType fonts are not probed for their weight, so read `styles` with `runs: true`. Results are decoded straight from wasm memory, and the typed arrays copied out, before the wasm buffers are released.

## Comparing two documents

`diffPdfs(left, right, options)` compares pages by position. Each page reports a `status`, the changed text lines, the changed regions in PDF points and the share of changed pixels. `checkVisual: false` compares text only, `pixelTolerance` (default 12) ignores small channel differences and `renderScale` (default 1) sets the pixels per point.

A page is compared in this order:

1. Everything that can affect what the page paints is hashed: its content, every resource it reaches, inherited page attributes, annotations with their appearances and inherited form field values, form defaults and the optional content configuration. Two pages with the same hash are `identical` and are not drawn. A page whose streams were only recompressed also counts as the same. Layers are told apart by their position in the document's layer list, even when their entries are equal. A page that reaches past the hash limits (64 levels or 256 MiB) has no hash and is always drawn. Annotations that cannot be seen are left out: hidden ones, pop-ups and form fields without a size, such as an invisible signature.
2. Otherwise both sides are drawn with a small rasterizer, not a complete PDF renderer, and compared pixel by pixel. If the page uses anything outside the features that rasterizer draws faithfully, on either side, `incompleteReasons` names it.

`status` is `incomplete` when the hashes differ, no difference was found and there is a reason. A page with a difference keeps its own status (`textChanged`, `visualOnlyChanged` or `textAndVisualChanged`) and can have reasons too: other changes on that page may be missing, so check the reasons on changed pages as well. The reasons describe the whole page, not only the content that changed. A tool that rewrites content streams without a visual change, for example by normalizing their white space, also makes the hashes differ. The report lists the reasons of all pages, and `identical` on the report is `true` only when every page is `identical`.

| Reason            | Content                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| `annotation`      | An annotation without a usable appearance, or a form field whose appearance the viewer has to rebuild.             |
| `color`           | CMYK, ICC, calibrated and Lab colors, which are converted without a color profile, and default color spaces.       |
| `content`         | A stream, form, layer setting, operator or graphics state entry that is missing, damaged, unknown or over a limit. |
| `font`            | An embedded font or glyph that is missing or could not be read.                                                    |
| `image`           | An image or mask that could not be decoded (JPEG 2000, JBIG2, damaged data) or uses an option that is not applied. |
| `pattern`         | Tiling patterns, and shadings other than plain, evenly blended linear or radial ones between two colors.           |
| `resolution`      | The page is too large for `renderScale`, so it was compared at a lower scale.                                      |
| `stroke`          | Dashed lines, which are drawn solid.                                                                               |
| `substitutedFont` | Text in a font that is not embedded, which is drawn with a placeholder shape.                                      |
| `transparency`    | Blend modes, soft masks in the graphics state, and groups or patterns with opacity.                                |

Known limits: a visual difference smaller than one pixel at the scale used can go unreported. Shapes thinner than a pixel are drawn at least one pixel wide, whichever way the page scales or turns them, while shapes without area and shapes that cancel under their fill rule are not drawn. A path with too many overlapping thin pieces to tell apart adds `resolution`. A comparison draws at most 16,777,216 pixels per page and reports `resolution` when that lowers the scale. The changed lines are a shortest edit script while each section needs at most 1,022 edits; past that limit the script is still valid, but a line that moved can appear as removed and added. With `checkVisual: false` nothing is drawn, and only damaged content (`content`) and unreadable fonts (`font`) that hide text are reported.

```ts
import { PdfCore } from "@signature-kit/engine/node";
import { Effect } from "effect";

declare const before: Uint8Array<ArrayBuffer>;
declare const after: Uint8Array<ArrayBuffer>;

const needsReview = Effect.gen(function* () {
  const core = yield* PdfCore;
  const report = yield* core.diffPdfs(before, after);
  return report.pages.filter((page) => page.incompleteReasons.length > 0);
});
```

## Signatures and revisions

`signatures(pdf, analysis)` reports the signature dictionaries of a PDF. Every dictionary carries its kind (`signature`, `documentTimestamp` or `usageRights`), its object number and start offset, the exact byte spans of its `/ByteRange` and `/Contents` entries, the parsed byte-range values when they are four non-negative safe integers, its `subFilter` name when present, and whether it is an unsigned placeholder (`[0 /********** /********** /**********]` with a zero-filled `/Contents`).

- `"scan"` scans every indirect object once. `parseFailed`, `streamFailed`, and `streamUncertain` report syntax the scanner could not bound; callers treat them as fail-closed.
- `"dictionaries"` resolves forward indirect stream lengths from each revision's own number objects before rescanning, and reports `failure: "streamEnd"` when a stream still cannot be bounded.
- `"verification"` additionally reads every revision (classic tables, xref streams with Flate and PNG/TIFF predictors, hybrid `/XRefStm` sections, object streams), binds each dictionary to the revision whose `%%EOF` ends its byte range, and keeps only dictionaries reachable from an AcroForm signature field or from the catalog's `/Perms`. `/Perms /DocMDP` counts as a signature. A dictionary reached only through `/Perms /UR3` gets the kind `usageRights`, which the other two modes never report. The report of `verifyPdf` leaves those out of `signatures` and gives their number in `usageRightsSignatures`. It also resolves indirect `/SubFilter` names against the signature's revision.

Work is bounded: 128 revisions, 1,024 signature dictionaries, 200,000 indirect number values, 500,000 cross-reference entries, 16 MiB per xref or object stream, 64 MiB of decompressed object streams, and 200,000 reachability steps. Exceeding a bound reports a `failure` instead of a partial answer.

`revisionComplete(pdf, end)` is `true` when `pdf.subarray(0, end)` is a complete revision: it ends at `%%EOF` (trailing whitespace allowed), its cross-reference chain is intact, and the prefix opens as a document.

### Preparing a signature

`signatureFields(pdf)` reads the current AcroForm. Each signature field reports its fully qualified name, object reference when indirect, widgets, signed status, and FieldMDP lock. A signature value reports its parsed byte range, SubFilter, and covered revision end when available. The report also includes the catalog's DocMDP permission and the revision end offsets. A revision end includes the line break immediately following its `%%EOF` marker when present.

`prepareSignature(pdf, request)` appends one incremental update and preserves every input byte. Select an unsigned field by its fully qualified name or create a top-level field on a zero-based page. Rectangles use `[left, bottom, right, top]` in PDF points. A visible appearance uses widget-relative coordinates, standard Helvetica fonts with WinAnsi text, gray or RGB components in `[0, 1]`, and an optional border or PNG. A new invisible signature can use `[0, 0, 0, 0]` with `{ kind: "none" }`.

```ts
import { PdfCore } from "@signature-kit/engine/node";
import { Effect } from "effect";

declare const pdf: Uint8Array<ArrayBuffer>;

const prepared = Effect.gen(function* () {
  const core = yield* PdfCore;
  return yield* core.prepareSignature(pdf, {
    field: { kind: "create", name: "Approval", page: 0, rect: [36, 36, 252, 80] },
    appearance: {
      kind: "visible",
      lines: [
        { text: "Approved", font: "Helvetica-Bold", size: 12, position: [8, 16], color: [0] },
      ],
    },
    date: "D:20261125123000Z",
    contentsCapacity: 16384,
    sha512: true,
  });
});
```

The result contains the PDF, its four ByteRange numbers, SHA-256, and SHA-512 when requested. Embed the hex-encoded detached CMS at `contentsStart`, leaving any remaining zero padding in place through `contentsEnd` (exclusive). These offsets exclude the angle brackets. The default SubFilter is `ETSI.CAdES.detached`. `docMdp` can certify the first signature with permission 1, 2, or 3. Creating a field accepts `lock` with action `All`, `Include`, or `Exclude` and the applicable list of field names.

### Scoped A1 signing in Node

```ts
import { ManagedRuntime, Redacted } from "effect";
import { nodePdfSigningLayer } from "@signature-kit/engine/node";
import { withA1 } from "@signature-kit/engine/pdf-signatures";

declare const pfx: Uint8Array<ArrayBuffer>;
declare const password: string;
declare const pdf: Uint8Array<ArrayBuffer>;

await using runtime = ManagedRuntime.make(nodePdfSigningLayer());
const signed = await runtime.runPromise(
  withA1({ pfx: Redacted.make(pfx), password: Redacted.make(password) }, (signer) =>
    signer.signPdf({ pdf, signatoryId: "owner", stamp: "classic" }),
  ),
);
```

The callback can sign several PDFs in the same session. Retain `signed.pdf` for later use. Temporary handles in the receipt expire when signing finishes.

The application owns the runtime. Merge the Node layers it needs into one layer and build one `ManagedRuntime` from it. The layers share one runtime, so a handle opened in `Documents` works for signing and for validation. The Node layers already include the `Digest`, `Signature` and `SecureRandom` services from `webCryptoLayer`; Effect does not provide them by default. `ManagedRuntime` builds its layer once: if the build fails, for example because a WebAssembly file is missing, every later call returns the same failure until you dispose the runtime and create a new one.

```ts
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { DocumentValidation } from "@signature-kit/engine/document-validation";
import { Documents } from "@signature-kit/engine/engine";
import { nodePdfSigningLayer, nodeValidationLayer } from "@signature-kit/engine/node";
import { withA1 } from "@signature-kit/engine/pdf-signatures";

declare const pfx: Uint8Array<ArrayBuffer>;
declare const password: string;
declare const pdf: Uint8Array<ArrayBuffer>;

await using runtime = ManagedRuntime.make(
  Layer.merge(nodePdfSigningLayer(), nodeValidationLayer()),
);
const report = await runtime.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const documents = yield* Documents;
      const signed = yield* withA1(
        { pfx: Redacted.make(pfx), password: Redacted.make(password) },
        (signer) => signer.signPdf({ pdf, signatoryId: "owner", stamp: "classic" }),
      );
      const revision = yield* Effect.acquireRelease(documents.open(signed.pdf), ({ handle }) =>
        documents.release(handle).pipe(Effect.orDie),
      );
      return yield* (yield* DocumentValidation).validate(revision, { mode: "offline" });
    }),
  ),
);
```

### Browser and Node runtimes

The browser workers in `@signature-kit/browser` and the Node layers in `@signature-kit/engine/node` assemble the same engine services. `tooling/testing/runtime-contract.ts` runs one contract against three assemblies: a single browser worker, separate tools and signing workers, and Node `worker_threads`. It covers the document lifecycle (`unknownHandle` after release, `pdfReadFailed` on malformed input), compose and `registerFonts`, A1 sessions, prepare and confirm (`preparationUnknown` after release), batches (terminal states, cancel, retry rejections, release), merge and split, parsers, and OCSP, CRL and TSA evidence from local servers. Both runtimes return `Uint8Array<ArrayBuffer>` bytes. The contract does not yet cover the PDF tools (redact, sanitize, decrypt, optimize, transform, compare), page reading and rendering, signature fields, the Office and XML parsers or a successful batch retry.

| Capability                                               | Browser (`localClientLayer`)                                                      | Node (`@signature-kit/engine/node`)                                                                               |
| -------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Documents, revisions, ZIP export                         | `openDocument`, `exportDocument`, `releaseDocument`, `exportZip`                  | `Documents` in `nodePdfEngineLayer`                                                                               |
| PDF tools: inspect, fit, optimize, transform, split      | worker RPC                                                                        | `PdfEngine` in `nodePdfEngineLayer`; `PdfCore` in `nodePdfCoreLayer`                                              |
| Verify and compare signatures                            | `verifyPdf`, `comparePdf`                                                         | `PdfVerification` in `nodePdfEngineLayer`                                                                         |
| Compose                                                  | `composeDocument`                                                                 | `composeDocument` with `nodeComposeLayer` (`ComposeRuntime` and `FontLibrary`)                                    |
| Parsers and text extraction                              | parser RPC, `extractText`                                                         | `nodeParsersLayer`, `extractTextWithPdf` over `nodePdfCoreLayer`                                                  |
| Registered fonts                                         | `registerFonts`                                                                   | `nodePdfSigningLayer({ fonts })`                                                                                  |
| A1 sessions and PAdES signing                            | `openA1`, `withA1`, `preparePdf`/`confirmPdf`                                     | `A1Sessions`, `withA1`, `PdfSignatures` in `nodePdfSigningLayer`                                                  |
| Batch signing                                            | `prepareBatch` and the other batch RPCs                                           | `Batches` in `nodePdfSigningLayer()`; for another `BatchConfig`, merge `batchRuntimeLayer(config)` over it        |
| Validation                                               | offline; online in a worker built with `localWorker({ validation: { network } })` | `nodeValidationLayer()` offline; online only with `network` options                                               |
| Reading an A1 certificate                                | `readA1` returns `A1Details`                                                      | `readA1Certificate` returns `{ profile, certificateDer, chainDer }`; `a1Details(profile)` gives the browser shape |
| External signers, CAdES detached, AD-RT, AD-RV and AD-RA | not exposed                                                                       | `@signature-kit/engine/cades`, `signIcpBrasilPdf`, `PdfSignatures.prepare` with `signer` or a timestamped policy  |

Both runtimes report a PDF that text extraction cannot read as `LocalError` with code `pdfReadFailed` and the core code in `pdfCode`. External signers and the timestamped policies need a signing callback and network evidence, so they run on a server; the worker RPC contract does not carry them. Both runtimes validate against the ICP-Brasil trust store by default and take the same runtime options: `nodeValidationLayer({ trustStore, network })` in Node, and `localWorker({ validation: { trustStore, network } })` from `@signature-kit/browser/worker-server` in your own worker module.

The worker handlers live in the engine, so a Node server serves the same `LocalServerRpcs` contract. Provide `ServerPlatform` and `PageRenderer`; without a canvas, leave `PdfRenderPage` out of the advertised capabilities:

```ts
import { Effect, Layer } from "effect";
import * as RpcServer from "effect/rpc/RpcServer";
import { batchRuntimeLayer } from "@signature-kit/engine/batches";
import {
  nodeEngineLayer,
  nodePdfEngineLayer,
  nodeValidationLayer,
} from "@signature-kit/engine/node";
import { Parsers, ParsersLoader } from "@signature-kit/engine/parsers";
import { pdfSignaturesLayer } from "@signature-kit/engine/pdf-signatures";
import { LocalError, LocalServerRpcs, ToolMethod } from "@signature-kit/engine/rpc";
import {
  registeredFontsLayer,
  ServerPlatform,
  signingHandlersLayer,
} from "@signature-kit/engine/rpc-signing-handlers";
import {
  PageRenderer,
  registeredStampResolverLayer,
  toolsHandlersLayer,
} from "@signature-kit/engine/rpc-tools-handlers";

const capabilities = ToolMethod.literals.filter((method) => method !== "PdfRenderPage");

const handlers = Layer.mergeAll(signingHandlersLayer(capabilities, false), toolsHandlersLayer).pipe(
  Layer.provideMerge(batchRuntimeLayer()),
  Layer.provide([
    registeredStampResolverLayer,
    Layer.succeed(ServerPlatform, {
      offscreenCanvas: false,
      installObservability: () => Effect.void,
    }),
    Layer.succeed(PageRenderer, () =>
      Effect.fail(new LocalError({ code: "operationUnavailable" })),
    ),
    Layer.effect(ParsersLoader, Effect.map(Parsers, Effect.succeed)),
    nodeValidationLayer(),
  ]),
  Layer.provideMerge(pdfSignaturesLayer),
  Layer.provideMerge(Layer.mergeAll(nodePdfEngineLayer, nodeEngineLayer, registeredFontsLayer)),
);

const server = RpcServer.layer(LocalServerRpcs).pipe(Layer.provide(handlers));
```

Provide `server` with an `effect/rpc` protocol such as a `worker_threads` worker. `RegisterFonts` validates and merges in one atomic step with the same 60-font limit as the replayed `Hello` state. A request interrupted after the server created a document, A1 session or batch releases it; an interrupted batch is cancelled first. An interrupted `PdfPrepare` rolls back only its own preview and preparation, and an interrupted `PdfConfirm` releases the receipt only when no other confirm of that preparation delivered it.

### Vector signature badges

Pass `appearance: { kind: "badge" }` to `PdfSignatures.prepare`, the browser
client's `preparePdf`, or a batch template. The badge is composed into the
widget appearance before hashing the ByteRange. Engine consumers provide
`ComposeRuntime` alongside the signing layer. Browser workers load bundled
compose assets on first use.

```ts
import type { A1SessionBinding } from "@signature-kit/engine/contracts/signing";
import { PdfSignatures } from "@signature-kit/engine/pdf-signatures";
import type { RevisionRef } from "@signature-kit/engine/rpc";
import { Effect } from "effect";

declare const revision: RevisionRef;
declare const session: A1SessionBinding;

const preparation = Effect.gen(function* () {
  const signatures = yield* PdfSignatures;
  return yield* signatures.prepare(revision, {
    session,
    field: { kind: "create", name: "Approval", page: 0, rect: [36, 36, 256, 106] },
    policy: "icpBrasilAdRbV11",
    appearance: {
      kind: "badge",
      variant: "auto",
      content: { verificationUrl: "https://validar.iti.gov.br" },
      theme: { accent: "#164A66" },
    },
  });
});
```

Auto selects full at 170 × 56 pt or larger and compact below that size. The
minimum widget size is 18 × 10 pt. The default date is the preparation time in
pt-BR in `America/Sao_Paulo`, with the UTC offset and minute precision. The badge exposes only the middle six
CPF digits (`***.123.456-**`) and formats CNPJ in full. The signer name, ID,
organization and issuer come from the signing certificate and the time from the
preparation clock; they cannot be overridden. `content` accepts only
`verificationUrl` (`https://`); the badge writes "Verifique em" followed by the
address. Any other `content` key, or an address showing a CPF, CNPJ, time,
issuer or an ICP-Brasil/"qualificada" claim without the `icpBrasil` level,
fails `prepare` with `stampIdentityMismatch`. A `visible` appearance always
shows the certificate holder, holder kind and preparation time. The qualified ICP-Brasil legal copy appears only when
the certificate chain reaches a bundled ICP-Brasil root offline
(`icpBrasilTrustStoreSource`); otherwise the badge reads "Assinatura
eletrônica". An optional `logo` accepts up to 256 KiB of PNG or
JPEG bytes. The verification link needs a widget of at least 100 × 30 pt and a
document whose certification permissions allow adding annotations.

### Signature placement on arbitrary PDFs

The high-level `PdfPrepare` RPC accepts exactly three field placements: the existing `existing`/`create` forms and `{ kind: "text" }`, which is resolved before preparation:

```ts
import type { A1SessionBinding } from "@signature-kit/engine/contracts/signing";
import { PdfSignatures } from "@signature-kit/engine/pdf-signatures";
import type { RevisionRef } from "@signature-kit/engine/rpc";
import { Effect } from "effect";

declare const revision: RevisionRef;
declare const session: A1SessionBinding;

const preparation = Effect.gen(function* () {
  const signatures = yield* PdfSignatures;
  return yield* signatures.prepare(revision, {
    session,
    policy: "cades",
    appearance: { kind: "visible" },
    field: {
      kind: "text",
      name: "Approval",
      text: "[[licitei-assinatura]]",
      caseInsensitive: true,
      accentInsensitive: true,
      occurrence: { kind: "first" },
      pageIndexes: [0],
      position: "below",
      offset: [0, 6],
      size: { width: 160, height: 48 },
      fallback: {
        kind: "lastPageCorner",
        corner: "bottomRight",
        margin: 24,
        size: { width: 160, height: 48 },
      },
    },
  });
});
```

Text matching is whitespace-normalised, can cross text runs and line boundaries on one page, and searches only the selected pages. `occurrence` is `first` (default), `last`, `{ kind: "index", index }` using a one-based index, or `all`; since one preparation creates one widget, `all` succeeds only when the match is unique. `position` is viewer-relative (`below`, `above`, `right`, `left`, or `over`), so rotation and non-zero crop-box origins are translated back into PDF user space. For `above` and `below`, the engine tries the opposite side when the requested side lacks room. If the rectangle crosses an edge, the engine shifts it inside the page while preserving the requested size. Oversized or fully off-page rectangles fail placement.

Resolution failures are typed `LocalError` codes: `placementNoMatch`, `placementAmbiguous`, and `placementRectOutsidePage`. Without a fallback these codes surface unchanged as batch `needsAttention` reasons. `lastPageCorner` is opt-in and applies when the text is missing or the stamp cannot fit. Ambiguous matches still fail.

### Choosing where to sign

`@signature-kit/engine/placement` lets an app show the stamp over a rendered page and let the user drag it. A `SignaturePlacement` is a page index and a PDF-space rectangle, which becomes the `/Rect` of the signature widget. `PdfPlacementContext` (`LocalClient.pdfPlacementContext`) returns each page's MediaBox, CropBox and `/Rotate`, pdf-core text boxes, existing signature widgets, and zones (empty `/Sig` fields are `signature` zones; apps can add letterhead `signature`, `rubric` and `art` zones).

- `pdfToViewer` / `viewerToPdf` convert exactly between viewer CSS pixels (top-left origin of the page as displayed) and PDF space across shifted CropBoxes, `/Rotate` 0/90/180/270, `UserUnit`, and zoom; `viewerToDevice` applies the device pixel ratio. `pdf-core` reads `/UserUnit` directly into `userUnit` (defaulting to `1`).
- `movePlacement`, `resizePlacement` (aspect-preserving, opposite corner fixed) and `clampPlacement` keep the rectangle inside the safe area (`safeMargin`, 18 pt by default). `stampSize()` is the single source of the stamp proportion.
- `snapPlacement` snaps to signature zones, `____` lines near "Assinatura"/"Assinado por"/"Signatário" labels, and the labels themselves; `placementWarnings` returns `outsidePage`, `outsideSafeArea`, `textOverlap`, `fieldOverlap`, `placementOverlap` and `zoneOverlap` warnings without blocking anything.
- `suggestPlacement` / `suggestSignerPlacements` choose geometric best guesses (zone > text anchor > free space after the last text), and `rubricPlacements` / `rubricPlacementsFor` return rubric plans (`placements` plus typed `notices`: `textUnknown`, `noSpace`, `overContent`) for every page except the signature pages, without covering each other. Pages missing from `textPages` are unknown and never receive automatic placements; fetch them with `pdfPlacementContext(revision, pageIndexes)` and join with `mergePlacementContext`. When extraction limits are hit the context carries geometry only and `textLimited: true`.
- `signatureFieldsFor(pages, entries)` rejects duplicate names (`placementDuplicateName`), unknown pages (`invalidPageIndex`) and rectangles outside the page (`placementRectOutsidePage`) before creating fields; a single signer can also prepare with `field: { kind: "create", name, ...placement }`.

Signature appearances follow the page rotation: on `/Rotate` 90/180/270 pages pdf-core counter-rotates the appearance with `/Matrix` (and `/MK /R`), so the stamp reads upright at its displayed size.

`revisionChanges(pdf, fromRevisionEnd)` compares consecutive revisions after the supplied boundary. Each entry identifies its object, revision end, category, and whether the object was added, modified, or removed. `pageContentChanged` indicates a page content or resource change, including inherited resources. Entries with an unrecognized role are reported as `unknown`. A change to the document trailer uses the current catalog reference and the `catalogOther` category.

## Writing

`document(pdf, options)` describes what an edit needs: `nextObjectNumber`, every page (`ref`, boxes, rotation, annotation count), whether the catalog has an AcroForm, the annotations of `annotationPages` (reference, widget flag, `/T` presence, `/Rect`, the `uri` of `/Link` annotations with a URI action, and the signature slot analysis of empty signature widgets), and with `fieldNamePrefix` the first unused `<prefix><n>` field name (or why the field tree could not be read within its depth, node, and name-length budgets).

`edit(pdf, operations, options)` applies typed operations and serializes the result. Values are PDF syntax (`"<< /Fields [] >>"`, `"12 0 R"`, `"(text)"`); new objects use numbers from `nextObjectNumber` upward. Operations:

| `op`             | Effect                                                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `setObject`      | Replaces or adds an indirect object.                                                                                                |
| `setStream`      | Replaces or adds a stream object; `compress` Flate-encodes the data with the in-house zlib encoder.                                 |
| `set` / `remove` | Sets or removes a dictionary key at a target. Targets start at the catalog, a page, or an object and follow a path of keys/indexes. |
| `append`         | Appends to an array entry (indirect arrays are edited in place; a missing entry becomes a new array).                               |
| `removeItem`     | Removes every equal item from an array entry (for example an annotation reference).                                                 |
| `setFlags`       | ORs bits into an integer entry such as `/F` or `/SigFlags`.                                                                         |
| `appendContent`  | Adds a content stream to a page; with `wrapRef` the existing content is wrapped in `q`/`Q` first.                                   |
| `addResource`    | Adds a named resource (`Font`, `XObject`, `ExtGState`, …) to a page, materializing inherited resources.                             |
| `image`          | Adds an 8-bit gray or RGB image XObject; with `alpha` the alpha channel becomes an `/SMask` object.                                 |
| `png`            | Decodes a PNG (every color type and bit depth, Adam7 interlacing, `tRNS`) into an 8-bit image XObject with an `/SMask` when alpha.  |
| `standardFont`   | Adds a standard-14 Type 1 font (`WinAnsiEncoding` except Symbol and ZapfDingbats).                                                  |
| `signature`      | Adds a signature dictionary with a `/ByteRange` placeholder and a zero-filled `/Contents` of `contentsLength` bytes.                |
| `repairCatalog`  | Sets `/Type /Catalog` on the document catalog.                                                                                      |

`mode` chooses the serialization. `"incremental"` appends the changed objects after the untouched original bytes with a new cross-reference section linked by `/Prev` (a classic table, or an xref stream when the previous section is one), so earlier signatures stay valid; it fails when the cross-reference chain had to be repaired. `"rewrite"` copies the reachable object graph into a new file with renumbered objects, dropping unreachable ones; `objectStreams: true` packs non-stream objects into Flate object streams. `"auto"` (default) is incremental when possible and a rewrite otherwise.

PNG input is bounded to 16 MiB, 16 Mi pixels, 64 MiB of decoded scanlines and 4,096 chunks; malformed PNGs fail with `pdfCore.INVALID_OPTIONS`.

`create({ pages })` writes a new document with blank pages of the given sizes (1 to 10,000 pages, sides up to 14,400 points); edit it like any other PDF.

`fontMetrics(baseFont)` returns, for one of the twelve WinAnsi standard-14 fonts, the Unicode code point (`unicode`, `0` when undefined) and the advance width in 1/1000 em (`widths`) of each of the 256 WinAnsi codes, so callers can encode and measure text drawn with the `standardFont` operation.

`pngSize(png)` decodes a PNG with the same bounded decoder as the `png` edit operation and returns its `width` and `height`; it fails with `pdfCore.INVALID_OPTIONS` or `pdfCore.LIMIT_EXCEEDED` for anything that operation would reject, including animated PNG chunks and bytes after `IEND`.

`merge(sources, options)` copies pages into a new document: each source may select `pageIndexes`; inherited boxes, rotation, and resources are materialized, references to pages that are not copied become `null`, and `dropWidgets` removes widget annotations. `deflate(bytes)` returns a zlib stream.

Page transforms retain the catalog's `/AF` and `/Names` entries, including embedded files. Merging copies compatible catalog entries and rejects conflicts with `pdfCore.UNSUPPORTED_FEATURE`. Merging or rewriting a signed PDF requires `invalidateSignatures: true`. Incremental edits keep the signed bytes.

## Optimizing PDFs

`optimize(pdf, options)` performs a full rewrite for size reduction. It is lossless unless `jpegQuality` or `maxImageDpi` is set. It decodes Flate and uncompressed streams once, recompresses them with the in-house zlib encoder only when the result is smaller, deduplicates byte-identical streams and objects by content hash, rewrites references, drops unreachable objects, and writes object streams plus a cross-reference stream. JPX, JBIG2, and CCITT image data is always copied without re-encoding. DCT (JPEG) data is copied as well unless `jpegQuality` or `maxImageDpi` selects it for transcoding or downsampling, as described below.

```ts
import { PdfCore } from "@signature-kit/engine/node";
import { Effect } from "effect";

declare const pdf: Uint8Array<ArrayBuffer>;

const optimized = Effect.gen(function* () {
  const core = yield* PdfCore;
  return yield* core.optimize(pdf, {
    jpegQuality: 75,
    maxImageDpi: 150,
    sanitize: { info: true, xmpMetadata: true, javascript: true },
  });
});
```

`jpegQuality` (integer 1–100) enables recompression of supported 8-bit grayscale and YCbCr JPEGs. `maxImageDpi` downsamples eligible images when their placement matrix shows a higher effective resolution. For DPI-only resizing, the encoder estimates quality from the source quantization table and caps it at 85. JPEG replacements must be smaller than their source stream. Masked images and JPEGs with unsupported color transforms are preserved. The `sanitize` switches independently remove the Info dictionary, XMP metadata, PieceInfo, page thumbnails, document JavaScript/OpenAction JavaScript, and embedded files. Every switch is opt-in.

The result is `{ bytes, stats }`. Stats include input/output bytes, object and stream counts, recompressed byte totals, duplicate byte totals, image byte totals, and per-category sanitize counters. Signed PDFs fail with `pdfCore.SIGNED_PDF` because a full rewrite invalidates signatures; pass `invalidateSignatures: true` to permit that rewrite. Encrypted PDFs fail with `pdfCore.ENCRYPTED_PDF` rather than being corrupted.

## Redacting PDFs

`core.redact(pdf, request)` and `PdfEngine.redact` (worker RPC `PdfRedact`, client `redactPdf`) remove the content under each target rectangle, paint `fillColor` over it and rewrite the file. The output holds one revision: earlier incremental updates and unreachable objects are not copied.

> **A target covers one place.** Content that is drawn again somewhere else stays there when it is visible. Four of those cases can look hidden to a reader but count as visible: a use covered by an opaque object painted later, text in the same color as its background, content hidden by the blend mode of a later object, and image samples that are transparent under the image's own mask. Give each of those uses its own target.

On a targeted page, these are removed when they overlap a target: page text, vector outlines, image samples with their soft masks, explicit masks and alternates, inline images, Form XObjects, soft-mask groups, Type 3 glyph procedures, hidden optional content, annotations with their actions, attachments, replies and popups. `/ActualText`, `/Alt` and `/E` go when anything they describe overlaps a target, even if the shape itself did not change. Rebuilt pages and forms list only the resources their content still uses.

The call fails instead of returning a partly redacted file when it cannot inspect the content:

| Code                          | Cause                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pdfCore.UNSUPPORTED_FEATURE` | text in a font or character map that cannot be measured, text after a character of unknown width on a line that crosses a target, an unreadable embedded font next to a target, content behind a filter that cannot be decoded, an unknown kind of XObject, a tiling pattern or mesh shading painted inside a target or stroked on the page, or removed content that is used again where it is neither provably visible nor provably hidden |
| `pdfCore.LIMIT_EXCEEDED`      | forms, graphics states, marked content, form fields or structure elements nested too deeply, or decoded content over the stream limit                                                                                                                                                                                                                                                                                                       |
| `pdfCore.INVALID_PDF`         | a malformed matrix, resource dictionary or content stream                                                                                                                                                                                                                                                                                                                                                                                   |

`PdfEngine.redact` and `redactPdf` report these as `LocalError` with code `pdfTransformFailed` and the core code in `pdfCode`. No revision is written.

### What counts as under a target

- Overlap needs shared area. Content or annotations that only touch an edge of the rectangle are outside. An image loses every sample that the rectangle overlaps by more than 1e-9 points; less than that counts as touching, because decimal coordinates are not exact in binary. A glyph is under a target when its advance box, from descent to ascent, or its ink overlaps the rectangle. Ink comes from the outline of an embedded font, or from the published bounds of the standard 14 fonts and their usual aliases. Any other font that is not embedded has no outline, so only the advance box counts: a slanted or decorated glyph that a viewer substitutes can reach past it. Stroked text and lines include half the line width.
- An outline loses the points and the runs inside the target. A line that only crosses the target keeps both ends, so it is unchanged.
- Flat colors and axial or radial gradients under a target stay under the painted box.

### Content used in more than one place

Forms, images, masks, glyph procedures and page contents can be drawn again on another page, in a kept annotation or elsewhere on the same page. A target covers one place only, so every other use is read in its own graphics state, and the removed region has one of three outcomes there:

- **Visible: that use keeps it.** Only a short list counts. All of the region's ink lies inside the crop box and the active clip (for a letter, to within 2.5% of the font size). Text is filled, or outlined with a solid line, in a font that is not Type 3, with a glyph whose outline or standard metrics are known, at a readable size. The paint is a flat color or image with the normal blend mode, at least 5% opacity and no soft mask. Optional content is absent, or resolved and on. Add a target there to remove it.
- **Hidden: that use loses it too.** It lies outside the crop box or the clip, uses text mode 3, zero opacity or the `None` colorant, or sits on a switched-off layer or in a hidden annotation. The other use gets a copy without the region.
- **Neither can be shown: the call fails** with `pdfCore.UNSUPPORTED_FEATURE`. This is every use that is on neither list, such as ink that is only partly inside a clip, a clip made of several outlines or of text, a dashed outline, a blend mode, a soft mask, opacity under 5%, a tiling pattern, a glyph that is blank in the font of that use, a layer that cannot be resolved, and page streams that two pages split differently.

A common case is a page placed twice in one document, the second time cropped through the redacted word. Part of that word is hidden there but still in the file, so the call fails. Give the other use its own target, over the same word on that page, and both copies lose it.

An image is decided sample by sample, so an ordinary rectangular clip across it never causes a failure. The hidden samples turn black or to the first color of a palette, so a viewer that scales the image down can show a thin gray line along the edge of that clip. Default optional content settings decide what is on. Every appearance state of a form widget counts as visible when the widget is, because clicking or hovering can show it. For a read-only widget only the selected normal state counts, and the others lose the content. Alternate text is removed instead of failing.

### Fonts

A font that no remaining text uses is replaced by a plain Helvetica entry. In a font that is still used, codes that no longer appear anywhere lose their `/ToUnicode`, `/Differences`, `/Widths`, `/W`, `/CIDToGIDMap` and `/CharProcs` entries, and the embedded program is rebuilt with only the remaining glyphs. These can still tell which characters the document once used:

- an embedded program that cannot be rebuilt with identical outlines, such as one with color or variable glyphs, or Type 1 subroutines, which are kept
- the widths and program of a composite font that uses a predefined Unicode character map
- fonts in the `/AcroForm /DR` resources that are not subsets, which lose only `/ToUnicode` because a form may still need every character
- font names and subset tags

### Over-removal

Where a smaller edit could leave data behind, redaction removes more than the rectangle covers:

- An annotation that overlaps a target, or has no valid `/Rect`, is removed with its replies and popup. Highlight, ink, line and polygon points count as well as the `/Rect`. A form widget stays as an empty field: its value, default, options, tooltip, caption, actions and appearance go, on the widget and its parent fields.
- `/AcroForm /XFA` and every `/PieceInfo` are removed from the document. A redacted page also loses its `/Thumb`, `/Metadata` and `/AF`. Catalog XMP is removed when it embeds thumbnails or cannot be decoded.
- Structure elements that contain redacted content, and their ancestors, keep only their role, position and language. Marked content on a targeted page that paints nothing loses its properties.
- An image that cannot be decoded, or whose mask cannot, is removed whole.
- A page that is rewritten because it hides removed content also loses its `/Thumb`, `/Metadata` and `/AF`.

### What stays

Redaction works on positions, so it does not look for the same words elsewhere. Outline titles, named destinations, document attachments, JavaScript, field names, and document information or XMP (unless `stripMetadata: true`) are not changed.

Remaining text on a redacted line keeps its position. The gap therefore shows how wide the removed text was, which can be enough to test a short list of candidates. Cover the whole line, or a fixed width, when that matters.

## Rendering

`renderPages` turns pages into compact display lists; the browser painter draws them with Canvas 2D, so JPEG decoding and anti-aliased rasterization stay in the browser and the wasm module stays small.

```ts
import { renderDisplayListImage } from "@signature-kit/browser/canvas";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { Effect, Option } from "effect";

const firstPageThumbnail = (pdf: Uint8Array) =>
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const [first] = yield* core.renderPages(pdf, { pageIndexes: [0], scale: 150 / 72 });
    if (first === undefined) return Option.none();
    return Option.some(yield* renderDisplayListImage(first)); // { pageIndex, width, height, diagnostics, image: Blob }
  });
```

`scale` is device pixels per PDF point (default `150 / 72`, i.e. 150 DPI). Each display list carries `pageIndex`, `view` (crop box clipped to the media box), `rotate`, `scale`, the `ops` bytes, `blobs` and `diagnostics`. Check `truncated`, `substitutedImages` and `unsupportedFeatures` before using a preview. Canvas painting also reports image failures from the browser decoder. `scale` also bounds image work: images larger than their device footprint are box-filtered down in Rust before they cross the wasm boundary. `renderDisplayListImage(list, { scale, type, quality })` paints into an `OffscreenCanvas` on a white background and encodes a `Blob` (`type` is `image/png` by default, or `image/jpeg` / `image/webp` with an optional `quality`); a page whose canvas would exceed 16 384 px per side or 16 384² px in area is painted at the largest scale that fits, so `width`/`height` report the clamped size. `paintDisplayList(context, list, images, scale)` returns an `Effect` that paints into any 2D context and fails with `pdfCore.PAINT_FAILED` when the display list is malformed (truncated operands, unknown opcodes or path verbs) or the canvas rejects an operation. `prepareDisplayListImages(list)` decodes the page images into a map keyed by blob index; it requires a `Scope`, and every `ImageBitmap` it creates is closed when that scope closes (including when a later image fails).

PNG stays the default encoding: on 60 pages of five public tenders at 150 DPI in Chromium, PNG took 38 ms per page, JPEG (quality 0.92) 35 ms per page but lossy (a mean error of 3 levels on ink pixels), and WebP (quality 0.92) 376 ms per page. Images are drawn with smoothing only when they are downscaled or carry `/Interpolate true`, so upscaled 1-bit scans, QR codes and barcodes stay crisp.

Covered: paths (`m l c v y h re`), fill, stroke and even-odd rules, clipping (`W W*`), line width, cap, join, miter limit and dash patterns (lines thinner than one device pixel are drawn one pixel wide), `cm`, `q`/`Q`, DeviceGray/RGB/CMYK, CalGray/CalRGB, ICCBased (by `/N` or `/Alternate`), Lab, Indexed, Separation and DeviceN through their tint transforms (sampled, exponential, stitching and bounded PostScript calculator functions), ExtGState `LW LC LJ ML D CA ca BM Font`, Form XObjects clipped to their `/BBox`, image XObjects and inline images (Flate, LZW, RunLength, ASCIIHex, ASCII85 and raw samples decoded to RGBA in Rust with 1/2/4/8/16 bits per component, `/Decode` arrays, stencil masks, `/SMask` with `/Matte`, colour-key and stencil `/Mask`; DCT JPEG bytes are passed to the browser decoder; CCITT Group 3 and Group 4 are decoded in Rust), axial and radial shadings for `sh` and shading patterns, embedded TrueType, CFF (including CID-keyed), OpenType CFF and Type 1 (eexec) glyph outlines drawn as cached glyph paths, Type 3 glyph procedures, text render modes 0–7 (3 is invisible, 4–7 clip), and the normal appearance stream of every annotation that is not hidden, no-view or a popup. Non-embedded fonts are drawn with `fillText` in a mapped sans, serif or monospace family stretched to the PDF `/Widths`.

Approximations and gaps: JPX and JBIG2 images are drawn as a neutral grey placeholder; function-based and mesh shadings fill with their `/Background` (function-based ones with the colour at the domain centre); tiling patterns fill with the first non-white colour of the tile; ExtGState soft masks and transparency-group isolation/knockout are ignored; optional content honours the default configuration (`/D` with `/OFF`, `/ON` and `/BaseState`) for OCGs and OCMDs (`/P` policies and `/VE` expressions) in `BDC /OC` marked content, Form and image XObjects and annotations, while usage-based states and `/AS` arrays are not applied; clip render modes (4–7) with non-embedded fonts clip to one box per glyph (advance width wide, from 0.2 em below to 0.8 em above the baseline) instead of the glyph outline; a gradient painted on text uses its middle colour. Hostile input is bounded: content streams share the decoded-stream byte budget, a page stops after 4 000 000 operators or 96 MiB of display list, decoded images are capped at 64 Mi pixels (16 Mi after downsampling) and 384 MiB per page, Form XObject and Type 3 nesting stops at 16 levels with cycle detection and every Form or Type 3 glyph invocation counts as an operator, graphics-state and marked-content nesting stop at 256 and 1 024 levels, and glyph outlines are capped at 512 composite parts per glyph and 16 M units of outline work (points, parts and charstring steps) per page. Decoded Form XObject and Type 3 glyph streams (up to 64 MiB) and parsed colour spaces (with their Indexed lookups and tint functions) are cached per document. A page that hits a budget is returned truncated instead of failing.

## Encrypted PDFs

`inspect`, `text`, `tables`, `document`, `renderPages`, and `merge` accept Standard Security PDFs whose user password is empty. The supported algorithms are RC4 (40-bit or up to 128-bit, revisions 2–4), AESV2 (revision 4), and AESV3 (revisions 5–6). PDFs that require a nonempty opening password fail with `pdfCore.ENCRYPTED_PDF`.

`merge` writes an unencrypted PDF. When `edit` receives an encrypted PDF it uses a full rewrite in `auto` or `rewrite` mode, producing an unencrypted PDF. This lets a first signature cover the rewritten bytes. Rewriting changes the original bytes and invalidates any existing signatures. An explicit `incremental` edit fails with `pdfCore.ENCRYPTED_PDF`.

## Errors

Failures use `PdfCoreError` with the codes `pdfCore.WASM_LOAD_FAILED`, `pdfCore.INVALID_PDF`, `pdfCore.ENCRYPTED_PDF`, `pdfCore.LIMIT_EXCEEDED`, `pdfCore.UNSUPPORTED_FEATURE`, `pdfCore.INVALID_OPTIONS`, and `pdfCore.PAINT_FAILED` (the browser could not create a canvas, decode an image, or encode the page image). Invalid edit operations (malformed PDF syntax, missing targets, impossible incremental updates) fail with `pdfCore.INVALID_OPTIONS`. `pdfCoreErrorMessages` carries `en-US` and `pt-BR` copy.

WebAssembly module loads and browser font fetches fail with the owner's error (`PdfCoreError`, `ComposeError`, `ParsersError` or `VisionError`) carrying a typed `phase`: `fetch` for an HTTP error, a transport failure or a body dropped mid-stream, `read` for a missing file or a path that is not a file URL, and `compile` for an invalid module. On `PdfCoreError`, `ComposeError` and `ParsersError`, a non-OK response also keeps its HTTP `status`; `VisionError` has `phase` only, because `nodeVisionLayer` reads `vision.wasm` from a file. A bundled font read from disk by `fontLibraryFileLayer` fails with `ComposeError` `assetLoadFailed` and no `phase`. Browser loads run on the `effect/http` fetch client in one scope with the compile step: an interrupted load aborts the request, a failed response body is cancelled, and no trace propagation headers are sent, so cross-origin modules and fonts need no CORS preflight. Each download has one deadline over the request, the body and the compile step, 30 seconds by default: it is the `WasmLoadTimeout` reference from `@signature-kit/engine/wasm/config`, and `wasmLoadLayer({ timeoutMillis })` replaces it with a positive integer number of milliseconds (decoded with `WasmLoadOptionsSchema`; an invalid value is a defect when the layer is built). A load past the deadline aborts its request and fails with `phase: "fetch"` and the owner's timeout code: `PdfCoreError` `pdfCore.WASM_LOAD_TIMEOUT`, `ParsersError` `wasmLoadTimeout` or `ComposeError` `assetLoadTimeout`. Interrupting a load still aborts the request without a timeout error. The deadline is the `WasmLoadTimeout` in the context of the fiber that starts a load: a call that joins a load already in flight, such as a worker's background prefetch, shares that load and its deadline; a retry after a failure starts a new load with the retrying caller's deadline; a loader that keeps its module in an `RcRef` (codecs, parsers, compose) uses the context captured when its layer was built. Over the worker RPC these errors reach the client in different fields: PDF operations fail with `LocalError` (an operation code such as `pdfInspectFailed`) carrying `pdfCode: "pdfCore.WASM_LOAD_TIMEOUT"`, composition fails with `LocalError` `pdfComposeFailed` carrying `composeCode: "assetLoadTimeout"`, and parser calls fail with `ParsersError` `wasmLoadTimeout` itself. The client's own RPC deadline still applies: when it is shorter than the download deadline, the call fails first with `workerTimeout`. Each loader is cached once by the service that owns it: successes are kept, failures (timeouts included) are retried on the next call. Rejected input on `ParsersError`, `CmsError`, `VisionError` and `PdfCoreError` carries `schemaName` and `issueMessage` with the localized message unchanged. A trapped parsers or compose instance is discarded (`ParsersError` `invalidResult`, `ComposeError` `wasmFailed`) and the next call uses a fresh one; ordinary failures keep the healthy instance.

## Read selected pages from a byte-range source

Use `openLazy` when the PDF lives on disk, in a Blob, or behind a byte-range API. The source provides the file size and a positional reader. Return exactly the requested bytes, keep the source immutable for the document's lifetime, and allow up to four ranges in flight per document.

```ts
import { Effect } from "effect";
import { PdfCore, pdfCoreBlobSource } from "@signature-kit/engine/wasm/pdf-core";

const firstPageMarkdown = (pdf: Blob) =>
  Effect.scoped(
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const doc = yield* core.openLazy(pdfCoreBlobSource(pdf), { pageLimit: 1 });
      const pages = yield* doc.text({ format: "markdown" });
      return { pages, stats: yield* doc.stats };
    }),
  );
```

The service also exports `pdfCoreBytesSource(bytes)`. For disk files, `pdfCoreFileSource(path)` opens a scoped Effect `FileSystem` handle and uses positional reads. The file closes when the scope closes. `nodePdfCoreLayer` provides the Node file system; with `pdfCoreFileLayer`, provide the platform's file system yourself.

```ts
import { Effect, ManagedRuntime } from "effect";
import { nodePdfCoreLayer, PdfCore, pdfCoreFileSource } from "@signature-kit/engine/node";

await using runtime = ManagedRuntime.make(nodePdfCoreLayer);
const result = await runtime.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const doc = yield* core.openLazy(yield* pdfCoreFileSource("notice.pdf"));
      const pages = yield* doc.text({ pageIndexes: [0], format: "markdown" });
      return { pages, stats: yield* doc.stats };
    }),
  ),
);
```

`openLazy` accepts `pageLimit` and range tuning in the second argument. `pageLimit` reads the first N pages, up to the document length. Zero selects no pages. An explicit `pageIndexes` list on `text`, `tables` or `renderPages` overrides the limit, so `doc.text({ pageIndexes: [7] })` parses only page 8. Omit both settings to process every page. The defaults are `probeBytes: 65536` for each end of the file, `gapBytes: 32768` for read-ahead and coalescing, and `maxRoundBytes: 2097152` for a batch of selective reads. Small files use smaller probes. Set `gapBytes: 0` to fetch the required ranges without read-ahead. The core uses valid linearization hints to prefetch the first page section and checks the cross-reference chain before using the bytes.

Page indexes are zero-based and retain their original values in results. For selected pages, the reader stops walking the page tree when it reaches the last requested page. It fetches page content and dependencies only for the selection. The retained ranges can serve later calls on the same document. When the cross-reference data or requested objects require repair, the core fetches only the missing bytes in batches bounded by `maxRoundBytes` and reuses the complete input on later calls. Set `allowFullRead: false` to return `pdfCore.UNSUPPORTED_FEATURE` when the file requires full recovery.

`maxCachedBytes` controls how many source bytes remain in the selective cache between operations. The default is 2 MiB. When the cache exceeds that limit, the core releases page ranges and parsed objects while retaining the cross-reference index and a small prefix of the file. Set it to zero to release page ranges after each operation. The limit applies between operations because a selected page may itself need larger streams. Fully recovered input stays cached until the handle closes.

Stats include cumulative `bytesRead`, request `rounds`, and retained source `cachedBytes` after each operation. `strategy` reports `"lazy"` or `"fallback"`. `pdfCore.RANGE_READ_FAILED` means the source read failed or returned the wrong byte count. `pdfCore.DOCUMENT_CLOSED` means the document's scope has closed, or that a WebAssembly trap discarded the instance holding the document. After a trap the error carries a `reason` and the attempted `operation`; open the document again to continue on a fresh instance. `pdfCore.LIMIT_EXCEEDED` covers sources over 512 MiB and the usual extraction limits. `pdfCore.MEMORY_EXHAUSTED` means the instance ran out of Wasm memory or lazy document handles; it depends on the instance, not the document, so retry after other documents close. Invalid tuning reports `pdfCore.INVALID_OPTIONS`. Use `core.wasmMemoryBytes()` for the instance's current linear-memory capacity, which is also its high-water capacity.

### Choose pages for external OCR

`pageDiagnostics()` reports the native text layer on each selected page. `usable` means the parser found readable native text. `weak` flags uncertain extraction, such as a short stamp over a full-page scan or glyphs with missing mappings. `none` means no native text was found and includes blank pages. The result includes the original zero-based `pageIndex` and counts for glyphs, usable characters, unmapped glyphs and images. Diagnostics are heuristic and preserve the caller's decision about when to use OCR.

The service exposes diagnostics on both full PDFs and lazy documents. On a lazy document, the same `pageLimit` and `pageIndexes` rules apply. Render only the candidate pages for your OCR pipeline:

```ts
import { PdfCore, pdfCoreFileSource } from "@signature-kit/engine/node";
import { Effect } from "effect";

const pagesForOcr = Effect.scoped(
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const source = yield* pdfCoreFileSource("scan.pdf");
    const doc = yield* core.openLazy(source, { pageLimit: 8 });
    const diagnostics = yield* doc.pageDiagnostics();
    const pageIndexes = diagnostics
      .filter(
        (page) => page.textLayer === "weak" || (page.textLayer === "none" && page.imageCount > 0),
      )
      .map((page) => page.pageIndex);
    return yield* doc.renderPages({ pageIndexes });
  }),
);
```

### Build an OCR-only PDF

If your OCR service accepts a PDF and you have the original bytes, pass the diagnosed page indices to the existing page copier. It preserves page order and copies the page content and resources without rendering images. Keep `sourcePageIndexes` alongside the new PDF to map each OCR page back to its source. This policy includes blank pages and pages whose text is drawn as vectors. If you only want image-only and weak pages, use the filter from the previous example. For a range source without the original bytes in memory, use the per-page rendering flow above.

```ts
import { PdfCore } from "@signature-kit/engine/node";
import { Effect } from "effect";

declare const pdf: Uint8Array<ArrayBuffer>;
declare const submitForOcr: (pdf: Uint8Array, pageIndexes: ReadonlyArray<number>) => Promise<void>;

const ocrHandoff = Effect.gen(function* () {
  const core = yield* PdfCore;
  const diagnostics = yield* core.pageDiagnostics(pdf);
  const sourcePageIndexes = diagnostics
    .filter((page) => page.textLayer !== "usable")
    .map((page) => page.pageIndex);

  if (sourcePageIndexes.length > 0) {
    const ocrPdf = yield* core.merge([{ pdf, pageIndexes: sourcePageIndexes }], {
      dropWidgets: true,
    });
    yield* Effect.promise(() => submitForOcr(ocrPdf, sourcePageIndexes));
  }
});
```

Run `PDF_CORPUS=/path/to/pdfs bun run bench:pdf --quick` to measure PDF operations.
After building the repository, run `PDF_CORPUS=/path/to/pdfs bun packages/engine/bench/lazy.bench.ts` to compare Markdown output and measure a fresh process per path and PDF. Append `--warm` for a long-lived Wasm instance with one warm-up and the median of three trials per PDF, `--rtt` for a real 40 ms timer per request with four concurrent range reads, or `--http` for real loopback HTTP Range requests on up to twelve evenly spaced files. Set `PDF_PROBE_BYTES`, `PDF_GAP_BYTES`, and `PDF_MAX_ROUND_BYTES` to compare tuning. The benchmark exits nonzero on mismatches or failed extractions.

### Detect page regions on Node

`nodeVisionLayer(skvmBytes, options?, wasmUrl?)` from `@signature-kit/engine/node-vision` provides `VisionDetector`. Without `wasmUrl` it runs the JavaScript CPU path; with a file URL it reads and compiles `vision.wasm`. A missing or invalid file fails with `vision.BACKEND_UNAVAILABLE` and `phase: "read"` or `"compile"`, and `backend: "webgpu"` fails with `vision.BACKEND_UNAVAILABLE` on Node. `maxDetections` is an integer between 1 and 2^32 − 1.

```ts
import { Effect } from "effect";
import { VisionDetector } from "@signature-kit/engine/vision";
import { nodeVisionLayer } from "@signature-kit/engine/node-vision";

declare const model: Uint8Array;
declare const rgba: Uint8Array;

const detections = Effect.gen(function* () {
  const detector = yield* VisionDetector;
  return yield* detector.detectPage({ pageIndex: 0, width: 1240, height: 1754, rgba });
}).pipe(Effect.provide(nodeVisionLayer(model, { maxDetections: 64 })));
```

`vision.wasm` pointers and lengths are read as unsigned 32-bit values, every upload is released on every exit, and a trapped instance is rebuilt on the next page. Results must hold exactly the declared records; unknown class ids or non-finite values fail with `vision.INFERENCE_FAILED`.

## Extraction benchmarks

The benchmark exercises text and Markdown extraction with all input bytes already in memory. OCR is disabled. Timings exclude file reads and engine initialization. The numbers describe these inputs and runtimes.

### Reproduce the comparison

Build the checkout with `bun run build`. The [benchmark runner](https://github.com/Licitei/signature-kit/tree/main/packages/engine/bench/comparison) uses an isolated lockfile for the comparison engines. The example uses Bun 1.4.5 on Linux x64.

```sh
export SIGNATURE_KIT_ROOT="$PWD"
bench_dir=$(mktemp -d)
cp packages/engine/bench/comparison/{package.json,bun.lock,run.ts} "$bench_dir/"
(
  cd "$bench_dir"
  bun install --frozen-lockfile
  bun run run.ts
) > pdf-parser-benchmark.jsonl
```

By default this runs the repository fixtures. Set `PDF_CORPUS` to an absolute directory containing `pdfs/` and optionally `gabarito/` to run your own procurement corpus. Use `PDF_BENCH_TRIALS` to set the number of timed calls per file, engine, and workload. Run one benchmark at a time on a quiet host. The runner warms each engine once per file and rotates engine order. Every engine receives the same bytes and page selection, with OCR disabled. The output includes all timings, output hashes, empty results, failures, evidence counts, and retained Wasm memory. Compare latencies and evidence on the common successful, nonempty cohort, and report excluded files separately.

The procurement corpus behind the results below is maintained separately from the repository. The committed fixtures provide an immediately runnable comparison using the same engine versions.

### Public procurement PDFs

Thirty Brazilian public-procurement documents with selectable text, totaling 5,435 pages. Individual files range from 15 to 697 pages.

| Engine                                                                      | First-page Markdown p50 / p90 | Whole-document Markdown p50 / p90 | Whole-document ms/page |  Evidence found | Whole-document failures |
| --------------------------------------------------------------------------- | ----------------------------: | --------------------------------: | ---------------------: | --------------: | ----------------------: |
| SignatureKit pdf-core (Wasm)                                                |               5.07 / 18.15 ms |                 71.92 ms / 1.54 s |                   2.42 | 248/251 (98.8%) |                    0/30 |
| [LiteParse 2.20.0](https://github.com/run-llama/liteparse) (native PDFium)  |              22.69 / 56.23 ms |                382.55 ms / 9.75 s |                  13.41 | 229/251 (91.2%) |                    0/30 |
| [PDF Inspector 1.27.0](https://github.com/firecrawl/pdf-inspector) (native) |           379.84 ms / 13.82 s |                    1.55 / 19.80 s |                  34.68 | 211/251 (84.1%) |                    1/30 |
| PDF Inspector 1.27.0 (Wasm)                                                 |            208.96 ms / 3.69 s |                    2.25 / 33.32 s |                  49.26 | 211/251 (84.1%) |                    1/30 |

The same Bun 1.4.5 process ran the public parser APIs in rotating order. The first file warmed up each engine. Each file contributes one timed call per workload. Timings and evidence use the 29 successful, nonempty files common to all engines for each workload. The native Inspector returned an empty first page for the 626-page file. Both Inspector builds reported a parse error on the 559-page whole-document run. The Inspector's native first-page API computes document-wide font statistics, which contributes to the cost of selecting one page.

The corpus answer key supplies literal evidence for questions such as opening date, contract value and deadlines. The evaluator searches for contiguous normalized evidence in the whole-document Markdown after stripping case, accents, punctuation and whitespace. This measures recovery of those snippets in order. Table geometry, visual layout, and accuracy on scanned PDFs are outside the score. Among the 96 first-page snippets, pdf-core recovered 94, LiteParse 86, and each Inspector build 83.

#### Evidence audit

Across all 30 documents, the original raw Markdown evaluator found 257 of 260 evidence snippets. A separate audit found all 260 after checking the raw Markdown and its rendered text and correcting one reference against the source PDF. The two email-related snippets were contiguous in the rendered text because it omits link destinations. The 633-page IFMA document shows the opening time once, while the reference snippet repeated `09h`. The audit preserves the original Markdown output and reports the original benchmark score in the comparison table.

With a local file-backed range source, pdf-core's first-page Markdown p50 was **5.02 ms** and p90 was **8.73 ms** on the common first-page cohort. It read **46.85%** of file bytes at p50 in **3 rounds** and completed all 30 files without falling back to a full-file recovery. Network round-trip time is outside these measurements.

#### Selected-page traversal

A separate run isolates a subsequent change that stops the full-input page-tree walk after the requested pages. With the PDF already in memory, pass `pageIndexes: [0]` to `text` with `format: "markdown"`. Across all 30 files, the first-page median fell from **4.82 ms to 3.31 ms** and p90 from **11.80 ms to 6.49 ms** versus `67c61c3`. The final build's slowest first page took **11.83 ms**. Whole-document Markdown took **74.29 ms** at p50, **1.34 s** at p90, and **2.08 s** on the slowest file.

Each build warmed up once per file and workload. First-page results use seven timed calls per file, interleaved between builds. Whole-document results use one timed call per file after warm-up. All 60 first-page and whole-document outputs matched the baseline byte for byte.

#### Books

`PdfCore.book(pdf, range?)` converts a text-layer PDF into prose Markdown and returns
`{ pages, nonemptyPages, markdown }`. Use zero-based, half-open ranges
`{ start, end }`. Concatenate fragments in order with `join("")`. A fragment can
start with the whitespace needed at its seam or finish inside a paragraph.
The same range contract is available on a scoped `openLazy(source).book(range)`
for immutable file, Blob or HTTP range sources.

`PdfCore.bookPlan(pdf)` prepares a serialized `index` and one estimated byte cost
per page. A coordinator can send the index alongside the same immutable PDF to
workers and call `PdfCore.bookPlanned(pdf, index, range)`. Each worker reuses the
indexed object offsets and page references. The index is specific to the source
bytes and the current WASM build. Encrypted and repaired PDFs, direct page
objects, and pages with inherited resources can require the ordinary `book` path.
For sparse first-page extraction, `openLazy(source, { probeBytes: 1024 * 1024 })`
can reduce round trips on books with densely packed objects.

Book extraction preserves reading order, supports chapter and volume headings,
and reflows prose across pages. It uses bounded page windows to infer typography
and recurring page furniture. Use `text(pdf, { format: "markdown" })` for GFM
table recognition and the general document-wide reflow heuristics. Both paths
require a PDF text layer.

Run the opt-in benchmark from the repository root after building the engine.
It compares whole-document Markdown, eager and lazy WASM workers, release Rust,
and Poppler. It reports process CPU time, wall time, phase timings, memory,
page coverage and text counts. It prints hashes and counts without printing
the extracted text.

```sh
cargo build --release -p signature-kit-pdf-core --example book
SIGNATURE_KIT_BOOK_CORPUS=/path/to/local/pdfs bun packages/engine/bench/book.ts
```

Set `SIGNATURE_KIT_BOOK_TRIALS=9` for interleaved repetitions and minimum wall
times. Set `SIGNATURE_KIT_BOOK_MODES` to a comma-separated subset of
`poppler,poppler-layout,baseline,wasm,parallel,parallel-lazy,native` and
`SIGNATURE_KIT_BOOK_WORKERS` to change the worker count. The baseline uses the
general Markdown path. Set `SIGNATURE_KIT_BOOK_BASELINE_WASM` to compare a
preserved pre-change build. Optionally pass specific filenames after the script
path. Lazy worker results report how many workers needed full-file recovery.
Set `SIGNATURE_KIT_BOOK_REQUIRE_LAZY=1` to require sparse reads. The benchmark
skips when `SIGNATURE_KIT_BOOK_CORPUS` is unset.

Use `parallel-control`, `parallel-planned`, `parallel-sliced`, `parallel-sliced-worker`,
`parallel-weighted`, and `parallel-steal` to compare equal ranges, indexed workers,
byte projection, projection with a short-lived planner, byte-weighted ranges, and
a shared work queue. Sliced workers use the projection when it reduces input bytes
and retry with the full input when they encounter an omitted dependency. The harness
reports coordinator time, worker startup and completion times, and bytes copied into
WASM. Set `SIGNATURE_KIT_BOOK_SHARED=0` to exercise the structured-clone path. Set
`SIGNATURE_KIT_BOOK_PROBE_BYTES` to tune the sparse read probe and compare planning
rounds with `parallel-lazy`.

For the Chromium comparison, pass a local PDF path through
`SIGNATURE_KIT_BENCH_NOVEL_PDF` and run the browser performance test. The book
and viewer benchmarks read the same loopback route. Selecting shared-input modes
enables cross-origin isolation. Set `SIGNATURE_KIT_BOOK_BROWSER_MODES=copy` for
structured-clone tests without isolation. The book test runs nine interleaved
trials by default and checks each result against the single-worker digest. Use
`SIGNATURE_KIT_BOOK_BROWSER_MODES` to select a subset of `copy,shared,shared-control,planned,sliced,sliced-worker,weighted,steal`.

```sh
SIGNATURE_KIT_BENCH_NOVEL_PDF=/path/to/local/book.pdf bun x vitest run \
  --no-file-parallelism --config tooling/vitest/browser-performance.config.ts \
  packages/engine/__tests__/pdf/book.performance.browser.test.ts
```

For a native optimization, point `SIGNATURE_KIT_BOOK_NATIVE_BASELINE` at a
preserved release binary. Set
`SIGNATURE_KIT_BOOK_MODES=native-baseline,native-control,native` and
`SIGNATURE_KIT_BOOK_TRIALS=9` to rotate two runs of that binary and one run
of the candidate. The comparison checks identical output and compares the
median paired CPU gain with the largest CPU difference between the controls.

#### Markdown rendering

A separate paired run compared whole-document Markdown before and after removing temporary renderer allocations. Each of the 30 procurement PDFs warmed up both builds and contributed five timed calls per build in alternating order. The median paired latency improved **2.35%**. The candidate was faster on 26 of 30 files. Across the corpus, p50 moved from 67.49 to 66.61 ms, p90 from 1.519 to 1.524 s, and the slowest file from 2.282 to 2.118 s. Output hashes matched on all 30 files. The optimized Wasm was 1,144,819 bytes.

A follow-up profile of two large procurement PDFs found number parsing among the largest hot paths. The parser now uses bounded accumulation for the first 19 integer digits and the first 18 fractional digits, with the existing checked path for longer integers. In a separate paired run over the same 30 files, the number parser improved median paired latency by **2.03%**, and p90 moved from **1.329 s to 1.268 s**. All 30 whole-document outputs matched the prior build byte for byte. The optimized Wasm was 1,144,864 bytes.

### Repository fixtures

Sixteen PDFs from [the fixture directory](./__tests__/fixtures) run in Bun 1.4.5. Each engine gets one unmeasured warm-up per file and workload, followed by seven timed calls in rotating engine order. The table reports the median of the per-file medians.

| Engine                                                                      | First-page Markdown | Whole-document Markdown | Whole-document text |
| --------------------------------------------------------------------------- | ------------------: | ----------------------: | ------------------: |
| SignatureKit pdf-core (Wasm)                                                |             1.21 ms |                 0.90 ms |             0.71 ms |
| [LiteParse 2.20.0](https://github.com/run-llama/liteparse) (native PDFium)  |             3.34 ms |                 3.54 ms |             2.86 ms |
| [PDF Inspector 1.27.0](https://github.com/firecrawl/pdf-inspector) (native) |             1.99 ms |                 1.70 ms |             0.51 ms |
| PDF Inspector 1.27.0 (Wasm)                                                 |             3.58 ms |                 2.82 ms |             2.23 ms |

All four engines returned nonempty output for every fixture. On six [hand-written Markdown fixtures](./__tests__/fixtures), the mean word-overlap F1 was 100% for pdf-core, 97.8% for LiteParse, and 90.1% for both PDF Inspector builds. The order of all words matched in 6/6, 3/6, and 1/6 fixtures, respectively. Word overlap ignores formatting and order. These fixtures are maintained by SignatureKit and measure regression against its target output.

The pdf-core Wasm binary was 1,144,864 bytes. The PDF Inspector Wasm binary was 6,003,685 bytes. After the full run, their retained linear memory was 1.94 MiB and 6.31 MiB, respectively. The native variants are timed as Node addons and have different memory accounting.

## Wasm ABI

All six modules export `memory`, `sk_alloc` and `sk_free`. Initialize every input byte before calling the engine. Release each owned block once in the same instance, using its original request length or its complete result length including the header. Use `codecs_wipe` to erase and release sensitive codec blocks. The PDF module also exports the PDF functions below. Each Wasm instance owns its lazy handles until `pdf_core_lazy_close`.

| Export                                                                                                   | Contract                                                                                                         |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `sk_alloc(len) -> ptr`                                                                                   | Uninitialized, 8-byte aligned block or `0` for invalid sizes or allocation failure.                              |
| `sk_free(ptr, len)`                                                                                      | Releases a block returned by `sk_alloc` or any result-returning export.                                          |
| `pdf_core_inspect(pdf_ptr, pdf_len, flags, pages_ptr, pages_len) -> result_ptr`                          | Returns a result block, or `0` when out of memory.                                                               |
| `pdf_core_text(pdf_ptr, pdf_len, flags, pages_ptr, pages_len) -> result_ptr`                             | Returns a text result block, or `0` when out of memory.                                                          |
| `pdf_core_tables(pdf_ptr, pdf_len, flags, pages_ptr, pages_len) -> result_ptr`                           | Returns a tables result block, or `0` when out of memory.                                                        |
| `pdf_core_page_diagnostics(pdf_ptr, pdf_len, flags, pages_ptr, pages_len) -> result_ptr`                 | Returns native text layer diagnostics for the selected pages.                                                    |
| `pdf_core_render(pdf_ptr, pdf_len, flags, pages_ptr, pages_len, scale: f64) -> result_ptr`               | Returns a render result block, or `0` when out of memory. `scale` is device pixels per point, `0 < scale <= 64`. |
| `pdf_core_signatures(pdf_ptr, pdf_len, mode) -> result_ptr`                                              | Signature analysis; `mode` `0` scan, `1` dictionaries, `2` verification.                                         |
| `pdf_core_signature_fields(pdf_ptr, pdf_len) -> result_ptr`                                              | Current signature fields, permissions, and revision boundaries.                                                  |
| `pdf_core_prepare_signature(pdf_ptr, pdf_len, request_ptr, request_len) -> result_ptr`                   | Appends and hashes a single signature preparation.                                                               |
| `pdf_core_revision_changes(pdf_ptr, pdf_len, from_revision_end) -> result_ptr`                           | Classifies object changes by revision.                                                                           |
| `pdf_core_revision_complete(pdf_ptr, pdf_len, end) -> u32`                                               | `1` when the first `end` bytes are a complete revision, else `0`.                                                |
| `pdf_core_document(pdf_ptr, pdf_len, flags, pages_ptr, pages_len, prefix_ptr, prefix_len) -> result_ptr` | Document description; `flags` bit 2 selects annotation pages.                                                    |
| `pdf_core_edit(pdf_ptr, pdf_len, ops_ptr, ops_len) -> result_ptr`                                        | Applies an edit payload; the result payload is the new PDF.                                                      |
| `pdf_core_merge(payload_ptr, payload_len, flags) -> result_ptr`                                          | Merges sources; `flags` bit 0 drops widgets, bit 1 packs object streams, bit 2 allows signature invalidation.    |
| `pdf_core_deflate(data_ptr, data_len) -> result_ptr`                                                     | The result payload is a zlib stream.                                                                             |
| `pdf_core_create(sizes_ptr, sizes_len) -> result_ptr`                                                    | `sizes_len` `f64` values, width and height per page; the payload is the new PDF.                                 |
| `pdf_core_font_metrics(name_ptr, name_len) -> result_ptr`                                                | Standard-14 font metrics; see the font metrics payload.                                                          |
| `pdf_core_png_size(png_ptr, png_len) -> result_ptr`                                                      | Decoded PNG `width` and `height` as two little-endian `u32` values.                                              |

`flags`: bit 0 = extract text, bit 1 = extract links, bit 2 = `pages_ptr` holds `pages_len` little-endian `u32` page indexes (otherwise every page), bit 3 = markdown output (`pdf_core_text`), bit 4 = drop running headers and footers (`pdf_core_text` and table continuation matching), bit 5 = split text items at repositioning and style changes (`pdf_core_inspect`), bit 6 = merge continuations across pages (`pdf_core_tables` and Markdown `pdf_core_text`), bit 7 = the explicit selection holds one page limit instead of indexes and selects that many leading pages, up to the document length, bit 8 = force recovery in `pdf_core_lazy_plan`, bit 9 = collect page graphics (`pdf_core_inspect`), bit 10 = leave out text drawn in an invisible or clip-only render mode, below 10% opacity, or outside the clip rectangle (`pdf_core_inspect`).

### Lazy handle and plan

| Export                                                                           | Contract                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pdf_core_lazy_open(size, probe_bytes, gap_bytes, max_round_bytes) -> handle`    | Registers a document of `size` bytes and returns a nonzero handle, or `0` if the file size or handle space exceeds a limit.                                                                                                                                                                                                       |
| `pdf_core_lazy_feed(handle, offset, ptr, len) -> u32`                            | Copies `len` bytes from the caller's buffer at file offset `offset`. Returns `1` when accepted or `0` on an invalid handle or range.                                                                                                                                                                                              |
| `pdf_core_lazy_plan(handle, flags, pages_ptr, pages_len, profile) -> result_ptr` | Uses bits 2 and 7 for page selection and bit 8 to enter recovery. The success payload starts with a `u32` plan state.                                                                                                                                                                                                             |
| `pdf_core_lazy_run(handle, profile, flags, scale: f64) -> result_ptr`            | Runs the last ready plan, with the same profile and the standard text, tables, or render flags. Returns the text, tables, render, or page diagnostics payload. An empty successful payload requests recovery with plan flag bit 8. A single `u32` of value `1` asks the caller to plan more ranges before retrying the operation. |
| `pdf_core_lazy_full_bytes(handle) -> ptr`                                        | Borrows the complete recovered input from the handle. Returns zero until recovery finishes. The pointer is valid until the handle closes.                                                                                                                                                                                         |
| `pdf_core_lazy_trim(handle, limit) -> usize`                                     | Applies the selective cache byte limit and reports the remaining source bytes.                                                                                                                                                                                                                                                    |
| `pdf_core_lazy_close(handle)`                                                    | Releases the handle and all its cached bytes. Closing an unknown handle is harmless.                                                                                                                                                                                                                                              |

The profiles are `0` for text, `1` for tables, `2` for rendering, and `3` for page diagnostics. Plan states are `0` ready, `1` need ranges, `2` complete recovered input, and `3` need recovery ranges. In states `1` and `3`, the remaining payload is a sequence of little-endian `u32 offset, u32 length` pairs in file order. Feed each pair and call plan again with the same arguments. A plan or run result pointer of `0` indicates allocation failure.

### Result block

All integers are little-endian. The block is 8-byte aligned and `total_len` is the length to pass to `sk_free`.

| Offset | Type  | Field                                                                                                       |
| ------ | ----- | ----------------------------------------------------------------------------------------------------------- |
| 0      | `u32` | `total_len` — header plus payload                                                                           |
| 4      | `u32` | `status` — `0` ok, `1` invalid PDF, `2` encrypted, `3` limit exceeded, `4` unsupported, `5` invalid request |
| 8      | bytes | payload (UTF-8 reason when `status != 0`)                                                                   |

### Payload (version 4)

Payload offsets are relative to the payload start, so every float section stays 8-byte aligned in memory and can be viewed as a `Float64Array` without copying. Every section is padded with zero bytes to a multiple of 8.

Header (32 bytes), all `u32`: `magic` (`0x43464450`, "PDFC"), `version` (`4`), `page_count`, `link_count`, `text_page_count`, `pages_offset`, `links_offset`, `text_offset`.

Pages — `page_count` records of 80 bytes: `media_box` (4 × `f64`), `crop_box` (4 × `f64`), `rotate` (`i32`), 4 bytes padding, `user_unit` (`f64`, defaulting to `1.0`). Version 3 had 72-byte records without `user_unit`.

Links — `link_count` records of 48 bytes: `rect` (4 × `f64`), `page_index` (`u32`), `uri_offset` (`u32`), `uri_len` (`u32`), 4 bytes padding; then one UTF-8 blob holding every URI (`uri_offset` is relative to the blob start), padded to 8.

Text — `text_page_count` pages back to back. Each page: header of 16 bytes (`page_index`, `item_count`, `text_len` — all `u32` — and 4 bytes padding); `item_count` × 5 `f64` (`x0`, `y0`, `x1`, `y1`, `font_size`); `item_count + 1` `u32` UTF-16 code unit offsets into the decoded text blob, padded to 8; `item_count` style bytes (bit 0 bold, bit 1 italic), padded to 8; the UTF-8 text blob of `text_len` bytes, padded to 8. Version 2 had no style bytes; version 1 used UTF-8 byte offsets.

Graphics — present only when flag bit 9 is set and at least one page was selected, directly after the text section: `graphics_page_count` (`u32`) and 4 bytes padding, then `graphics_page_count` pages back to back. Each page: header of 16 bytes (`page_index`, `ruling_count`, `image_count` — all `u32` — and 4 bytes padding); `ruling_count` × 5 `f64` (`x0`, `y0`, `x1`, `y1`, `width`); `image_count` × 4 `f64` (`x0`, `y0`, `x1`, `y1`).

### Text payload (version 1)

`pdf_core_text` uses the same result block and status codes. `flags` bits 2 (page indexes), 3 (markdown), 4 (drop running headers) and 6 (merge tables in Markdown) apply. The payload is little-endian and 8-byte aligned: `magic` (`0x58544450`, "PDTX"), `version` (`1`), `page_count`, `text_len` — all `u32`; then `page_count + 1` `u32` offsets into the blob, padded to 8; then the UTF-8 blob of `text_len` bytes, padded to 8. Page `n` is `blob[offsets[n]..offsets[n + 1]]`.

### Page diagnostics payload (version 1)

The 16-byte header contains four little-endian `u32` values `magic` (`0x47444450`, "PDDG"), `version` (`1`), page count, and padding. Each 24-byte record holds six `u32` values in this order: page index, text layer (`0` none, `1` usable, `2` weak), glyph count, usable character count, unmapped glyph count, and image count.

### Tables payload (version 2)

`pdf_core_tables` uses the same result block and status codes. `flags` bits 2 (page indexes), 4 (ignore running headers) and 6 (merge tables) apply. The payload is little-endian and 8-byte aligned. Header of 16 bytes, all `u32`: `magic` (`0x42544450`, "PDTB"), `version` (`2`), `table_count`, `cell_count`. Then `table_count` tables back to back, each a 56-byte record — `page_index`, `rows`, `cols`, `cell_count` (all `u32`), `bbox` (4 × `f64`), `last_page_index` (`u32`, inclusive) and 4 bytes of padding — followed by its cells in row-major order, 64 bytes each: `row`, `col`, `row_span`, `col_span` (all `u32`), `bbox` (4 × `f64`), `text_offset`, `text_len` (`u32`, relative to the text blob), `page_index` (`u32`), and 4 bytes of padding. The UTF-8 text blob follows the last record and is padded to 8.

### Signatures payload (version 2)

Header of 24 bytes, all `u32`: `magic` (`0x47534450`, "PDSG"), `version` (`2`), `failure` (`0` none, then `1`–`10` in the order `streamEnd`, `revisionLengths`, `indirectLengths`, `lengthBudget`, `dictionaryParse`, `revisionStructure`, `crossReferenceStream`, `objectStream`, `traversalBudget`, `invalidByteRange`), `flags` (bit 0 parse failed, bit 1 stream failed, bit 2 stream uncertain, bit 3 limit exceeded), `count`, padding. Then `count` records of 80 bytes: `object_number`, `generation`, `object_start`, `flags` (bit 0 document timestamp, bit 1 has `/ByteRange`, bit 2 has `/Contents`, bit 3 byte-range values valid, bit 4 unsigned placeholder, bit 5 usage rights), the `/ByteRange` span and the `/Contents` span (`key_start`, `value_start`, `value_end` each, all `u32`), the four byte-range values as `f64`, and `sub_filter_offset` and `sub_filter_len` (both `u32`). The offset is relative to the payload start, with zero indicating an absent name. The UTF-8 name blob follows the records and is padded to 8 bytes.

### Document payload (version 3)

Header of 32 bytes, all `u32`: `magic` (`0x49444450`, "PDDI"), `version` (`3`), `page_count`, `annotation_count`, `next_object_number`, `flags` (bit 0 AcroForm, bit 1 field name available, bit 2 field name failed), `field_failure` (`1`–`6`: depth, node budget, cyclic, name length, qualified name length, character budget), `field_name_len`. Pages are 88-byte records: `media_box` and `crop_box` (4 × `f64` each), `rotate` (`i32`), `ref_number`, `ref_generation` (`0` when the page is not indirect), `annotation_count`, `user_unit` (`f64`, defaulting to `1.0`). Annotations are 72-byte records: `page_index`, `index`, `ref_number`, `ref_generation`, `flags` (bit 0 widget, bit 1 has rect, bit 2 has `/T`, bit 3 has a link URI), `slot` (`0` none, `1` open on the widget, `2` open on the referenced field, `3` open on the widget's direct `/Parent`, `4` malformed), `slot_a` (field object number, or `1` cyclic, `2` invalid parent, `3` depth), `slot_b` (field generation), `rect` (4 × `f64`), then `uri_offset` and `uri_len` (`u32`, relative to the URI blob). The UTF-8 URI blob (every link URI back to back) follows the records, then the UTF-8 field name, padded to 8. Version 2 had 80-byte page records without `user_unit`; version 1 had 64-byte annotation records and no URIs.

### Font metrics payload (version 1)

Little-endian: `magic` (`0x4d464450`, "PDFM"), `version` (`1`), then 256 records of `unicode` and `width` (`u16` each), indexed by WinAnsi code.

### Edit payload (version 1)

Little-endian and unaligned: `magic` (`0x44455044`, "PDED"), `version` (`1`), `flags` (bits 0–1 mode: `0` auto, `1` incremental, `2` rewrite; bit 2 object streams, bit 3 allows signature invalidation), `count`, then `count` operations. Each operation starts with its opcode (`1` setObject … `10` image, `11` standardFont, `12` signature, `13` repairCatalog, `14` png). Byte strings are a `u32` length followed by the bytes; references are `number`, `generation`; optional references use number `0` for none; targets are `kind` (`0` catalog, `1` page, `2` object), two `u32` arguments (page index, or number and generation), a step count, and steps (`0` + key bytes, or `1` + `u32` index).

### Signature preparation and revision changes payloads

All values are little-endian and unaligned. Integers are `u32` unless specified. A sized string or byte array is a byte length followed by data. Strings are UTF-8. Object references are number and generation, with zero number indicating an absent reference. Optional request data begins with a 0/1 presence word.

- Preparation request (`0x52505350`, version 1) contains the field selector (0 existing, 1 create), name, page and four `f64` rectangle coordinates for create, contents capacity, SubFilter (0 CAdES, 1 PKCS#7), SHA-512 flag, DocMDP permission (0 absent), date, and optional reason, location, and contact. The lock word (0 absent, 1 All, 2 Include, 3 Exclude) precedes a counted list of field names when present. The appearance selector is 0 for none, 1 for counted text lines with optional border and PNG, or 2 for a length-prefixed one-page compose PDF. Text lines store the bold flag, `f64` size and positions, color, and text. Colors use a component count and `f64` components.
- Preparation result (`0x4F505350`, version 1) contains four ByteRange numbers, the two contents offsets, 32 raw SHA-256 bytes, sized SHA-512 bytes (zero length when absent), and the sized PDF.
- Fields result (`0x46435350`, version 1) contains DocMDP, a counted list of revision ends, and a counted list of fields. Each field has name, reference, and flags (bits 0 signed, 1 signature details, 2 lock). Signature details contain an optional four-element `f64` ByteRange, revision end (zero absent), and SubFilter. The lock contains action and a counted list of names. Each counted widget has a reference, a page index (`0xFFFFFFFF` absent), and an optional four-element `f64` rectangle.
- Changes result (`0x48435350`, version 1) contains flags (bit 0 page content changed, bit 1 the check for covered signed text was not finished), the index of the revision that the comparison starts from, a counted list of changes and a counted list of policies. Each change has a reference, category (indices 0 through 13 in `PdfCoreRevisionChangeKindSchema` order), flags (bit 0 added, bit 1 removed, bit 2 covers signed text), revision end, and a counted list of the names of the fields it belongs to, so records have variable length. Each policy describes a signature in the compared revisions: four `f64` ByteRange numbers, DocMDP permission (0 absent), field name, and a counted list of locks, each with an action and a counted list of field names.

### Merge payload

`count`, then per source `pdf_len` and `page_count` (`0xFFFFFFFF` for every page) followed by that many page indexes, then the PDFs back to back.

### Render payload (version 2)

`pdf_core_render` uses the same result block and status codes; only `flags` bit 2 applies. Header of 16 bytes: `magic` (`0x4C524450`, "PDRL"), `version` (`2`), `page_count`, padding (all `u32`). Then one section per page, 8-byte aligned: `page_index` (`u32`), `rotate` (`i32`), `ops_len` (`u32`), `blob_count` (`u32`), `view` (4 × `f64`), `section_len` (`u32`, from the section start to the next section), `truncated`, `substituted_images` and unsupported feature bits (1 content stream, 2 XObject, 4 shading), all `u32`. Next come the `ops_len` op bytes, padded to 8; `blob_count` × (`offset`, `len`) `u32` pairs relative to the blob data, padded to 8; the blob data, each blob padded to 8.

Ops are a byte code followed by little-endian operands (`f32` numbers, `u32` counts and ids). A matrix is 6 × `f32`; a path is `u32` verb count, verbs (`0` move 2, `1` line 2, `2` cubic 6, `3` close 0, `4` quadratic 4 coordinates), `u32` coordinate count, `f32` coordinates. Paths and images are in PDF user space under the last `TRANSFORM`; the painter maps user space to device pixels from `view`, `rotate` and the scale.

| Code | Op                | Operands                                                                                                                                                                                                                       |
| ---- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | `SAVE`            | —                                                                                                                                                                                                                              |
| 2    | `RESTORE`         | —                                                                                                                                                                                                                              |
| 3    | `TRANSFORM`       | matrix (absolute CTM)                                                                                                                                                                                                          |
| 4    | `PATH`            | path (becomes the current path)                                                                                                                                                                                                |
| 5    | `FILL`            | `u8` rule (`0` non-zero, `1` even-odd)                                                                                                                                                                                         |
| 6    | `STROKE`          | —                                                                                                                                                                                                                              |
| 7    | `CLIP`            | `u8` rule                                                                                                                                                                                                                      |
| 8    | `FILL_COLOR`      | 4 × `u8` RGBA                                                                                                                                                                                                                  |
| 9    | `STROKE_COLOR`    | 4 × `u8` RGBA                                                                                                                                                                                                                  |
| 10   | `LINE_WIDTH`      | `f32`                                                                                                                                                                                                                          |
| 11   | `LINE_CAP`        | `u8`                                                                                                                                                                                                                           |
| 12   | `LINE_JOIN`       | `u8`                                                                                                                                                                                                                           |
| 13   | `MITER`           | `f32`                                                                                                                                                                                                                          |
| 14   | `DASH`            | `u32` count, `f32` lengths, `f32` phase                                                                                                                                                                                        |
| 15   | `BLEND`           | `u8` PDF blend mode (`0` Normal … `15` Luminosity)                                                                                                                                                                             |
| 16   | `GLYPH_DEFINE`    | `u32` id, path in glyph space                                                                                                                                                                                                  |
| 17   | `GLYPH`           | `u8` modes (`1` fill, `2` stroke, `4` add to text clip), `u32` id, matrix (glyph space to user space)                                                                                                                          |
| 18   | `TEXT_CLIP`       | — (clip with the glyphs collected since the last `TEXT_CLIP`)                                                                                                                                                                  |
| 19   | `TEXT`            | `u8` flags (`1` serif, `2` monospace, `4` bold, `8` italic, `16` fill, `32` stroke), matrix (em space to user space), `f32` advance in em, `u32` length, UTF-8 text                                                            |
| 20   | `IMAGE`           | `u8` flags (`1` JPEG, `2` JPEG soft mask, `4` matte, `8` interpolate), `u8` alpha, `u32` blob, width, height, mask blob (`0xFFFFFFFF` none), mask width, mask height, 4 × `u8` matte RGB + padding; drawn into the unit square |
| 21   | `SHADE`           | gradient: `u8` flags (`1` radial, `2` extend start, `4` extend end), 6 × `f32` coordinates (`x0 y0 x1 y1` or `x0 y0 r0 x1 y1 r1`), `u32` stop count, stops (`f32` offset, 4 × `u8` RGBA)                                       |
| 22   | `FILL_GRADIENT`   | gradient flags and coordinates, matrix (pattern space to page space), stops; later fills use it until the next fill colour                                                                                                     |
| 23   | `STROKE_GRADIENT` | same as `FILL_GRADIENT` for strokes                                                                                                                                                                                            |

Raw image blobs are RGBA (`width × height × 4`); stencil masks carry the opaque fill colour and the fill alpha travels only in the `IMAGE` alpha operand; raw mask blobs are 8-bit alpha (`mask width × mask height`); JPEG blobs are the stream bytes after any non-image filters.

## Development

```sh
cd crates/pdf
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```

### Formal verification

Kani 0.68 runs from `crates/pdf` as `cargo kani -Z stubbing --exact --harness <name>` with `RUSTFLAGS=--cap-lints=warn` (Kani's injected prelude trips the crate's deny lints). The `Kani proofs (pdf-core)` CI job lists the proven harnesses explicitly, every row below except the one marked not in CI: 11 harnesses, about 155 s of CBMC time and 3 minutes wall locally including the build. Times are CBMC verification times with the default CaDiCaL solver.

Proven (every input within the stated bound):

| Harness                                                                    | Property                                                                                                                                                                         | Bound                                                                                                | Time             |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------- |
| `columns::proofs::column_slots_cover_every_item_and_split_both_sides`      | every item of a column region lands in exactly one of the four parts, and items on both sides of a gutter land in different parts, so the recursive split shrinks and terminates | any `usize` line and gutter                                                                          | 1 s              |
| `markdown::proofs::glue_only_drops_a_trailing_break_hyphen`                | joining two lines drops a character only when the left fragment ends in `-` or a soft hyphen after a non-empty stem, and never panics on multibyte input                         | UTF-8 fragments of 4 and 2 bytes, hyphenation heuristics and `char` classes stubbed nondeterministic | 18 s             |
| `markdown::proofs::page_joins_pair_body_with_body_and_notes_with_notes`    | a page continuation pairs body with body and footnote with footnote, never touches captions or tables, and only appends a paragraph to a paragraph or list item                  | two pages of two blocks, any kind, band, size and line count                                         | 17 s             |
| `syntax::proofs::object_headers_never_panic`                               | `N G obj` header parsing never panics and never returns an end past the input                                                                                                    | 8 arbitrary bytes, any offset                                                                        | 48 s             |
| `syntax::proofs::unsigned_numbers_read_every_leading_digit`                | `read_unsigned` returns exactly the decimal value of the leading digits and stops after the last one, or rejects without moving                                                  | 6 arbitrary bytes, any start                                                                         | 4 s              |
| `syntax::proofs::find_bytes_returns_the_first_match_at_or_after_the_start` | the keyword search behind `startxref`, `xref` and `endstream` lookups returns the first match at or after the start, or none                                                     | 7-byte haystack, 2-byte needle, any start                                                            | 49 s             |
| `filters::proofs::png_reconstruction_matches_the_png_specification`        | PNG row reconstruction (None, Sub, Up, Average, Paeth and unknown tags) equals the PNG specification                                                                             | every byte tuple                                                                                     | 1 s              |
| `filters::proofs::packed_samples_round_trip_and_leave_neighbours_alone`    | the packed-sample reader and writer used by the TIFF predictor round-trip a sample and leave every other sample untouched                                                        | 3-byte row, 1, 2, 4, 8 and 16 bits per component                                                     | 17 s             |
| `filters::proofs::ascii_hex_output_respects_its_budget`                    | `ASCIIHexDecode` never exceeds the output budget                                                                                                                                 | 5 arbitrary bytes, budget up to 4                                                                    | 12 s             |
| `filters::proofs::ascii85_full_groups_decode_to_big_endian_words`          | every full `ASCII85Decode` group whose value fits in 32 bits decodes to its big-endian bytes                                                                                     | every 5-character group                                                                              | 12 s             |
| `inflate::proofs::bit_reader_returns_bits_lsb_first_and_never_overreads`   | the deflate bit reader returns bits least-significant first across its 8-byte refill and the byte-wise tail, and reports exhaustion instead of reading past the input            | 9 arbitrary bytes, two reads of up to 16 bits                                                        | 13 s             |
| `filters::proofs::run_length_output_respects_its_budget`                   | `RunLengthDecode` never exceeds the output budget                                                                                                                                | 3 arbitrary bytes, budget up to 3                                                                    | 411 s, not in CI |

Tested only (randomized properties, fuzzing and fixtures; CBMC does not converge within the 16 GiB job cap on code that allocates, sorts or recurses):

- Reading order, column splits, page joins and line joins: the proptests `reading_order_is_a_permutation`, `partitions_keep_every_item_exactly_once`, `column_layouts_keep_every_word_exactly_once`, `page_joins_conserve_blocks_and_skip_floats` and `line_joins_only_ever_drop_a_break_hyphen`. The XY-cut band step and whole-page join conservation harnesses exhausted memory even at two blocks and were removed.
- Portuguese hyphen rules: `hyphen_keeps_portuguese_clitics_prefixes_and_weekdays` and `hyphen_keeps_digit_groups_and_capitalised_continuations` check stems of up to 12 characters (their Kani versions did not converge).
- Inflate: `inflate_inverts_the_crate_compressor_at_every_cut` and `truncated_streams_yield_a_prefix_or_fail`; the whole-decoder and `copy_match` harnesses exhausted memory in the propositional reduction of their `Vec` copies.
- Stream predictors: `png_predictors_invert_png_filtering` (1 to 4 colours, every row tag, Predictor 10 to 15) and `tiff_predictor_inverts_tiff_differencing` (1, 2, 4, 8 and 16 bits per component).
- The object parser, content lexer and `startxref` lookup on arbitrary input: the fuzz targets below. Their Kani harnesses ran past the 10-minute budget.

Fuzzing uses `cargo-fuzz` on nightly from `crates/pdf` (`cargo +nightly fuzz run <target> --fuzz-dir fuzz fuzz/corpus/<target>`, seeded with `tests/fixtures/pdf/**/*.pdf`). The entry points live in `src/fuzzing.rs` behind `cfg(fuzzing)`:

- `markdown`, `tables`, `inspect` (inspection, diagnostics and form fields), `render` (first page), `signatures` (all three analyses and `revision_complete`).
- `edit_and_merge`: an empty incremental, rewrite or object-stream edit and a two-source merge; every written PDF must reopen.
- `lazy`: drives the range-request planner on the input bytes and asserts every planned range is in bounds, accepted, and that lazy text equals eager text whenever the lazy path answers.
- `decoders`: filter chains and functions of a single indirect object, raw inflate, CCITT, PNG, CMaps, font programs, Type 1 glyphs, the RC4 and AES ciphers, the content lexer and the object parser.

`bun run build` compiles the WASM crate for `wasm32-unknown-unknown` using the root toolchain pin and the per-engine compiler settings in `crates/wasm/scripts/build-wasm.sh` (the `build-wasm` Nx target), shrinks each module with Binaryen `wasm-opt`, and copies the tools engine to `dist/wasm/signature-kit.wasm`, the signing engine to `dist/wasm/signature-kit-signing.wasm`, compose to `dist/wasm/compose.wasm`, and compose with the `art` feature (graphics, typography, photos, dither, glyph art and the print-safe guard) to `dist/wasm/compose-art.wasm`. It requires a Rust toolchain with that target installed. The size test caps each PDF engine on its own. The [build settings per engine](docs/signing-performance.md#build-settings-per-engine) record the size and runtime trade-offs.

## License

MIT. See `LICENSE`.
