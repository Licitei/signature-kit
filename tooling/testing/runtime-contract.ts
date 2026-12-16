import { Effect, Exit, Redacted, Stream } from "effect";
import type { Scope } from "effect";
import { expect } from "vitest";
import { Document, Page, Text } from "../../packages/engine/dist/compose.js";
import { signingOptions } from "../../packages/engine/dist/rpc-signing.js";
import type { TrustStoreSource } from "../../packages/engine/dist/document-validation.js";
import type {
  A1Details,
  A1OpenInput,
  A1SessionBinding,
  A1SessionInfo,
  A1SignDocument,
  BatchEvent,
  BatchItemIds,
  BatchPrepareInput,
  BatchSelection,
  BatchSnapshot,
  ExtractedText,
  Handle,
  ParsersService,
  PdfComposeDocumentInput,
  PdfInspection,
  PdfMergeInput,
  PdfPreparation,
  PdfReceipt,
  PdfSplitInput,
  PdfSplitResult,
  PdfValidationData,
  PdfVerificationReport,
  PdfVerifyOptions,
  PreparationId,
  RegisteredFont,
  RevisionRef,
  ValidationOptions,
  ValidationReport,
  WorkerPrepareOptions,
} from "../../packages/engine/dist/rpc.js";

type Parser<K extends "parseCsv" | "zipList" | "zipCreate", E> = (
  ...args: Parameters<ParsersService[K]>
) => Effect.Effect<Effect.Success<ReturnType<ParsersService[K]>>, E>;

export type RuntimeContractClient<E> = {
  readonly composeDocument: (input: PdfComposeDocumentInput) => Effect.Effect<RevisionRef, E>;
  readonly registerFonts: (fonts: readonly RegisteredFont[]) => Effect.Effect<void, E>;
  readonly openDocument: (bytes: Uint8Array<ArrayBuffer>) => Effect.Effect<RevisionRef, E>;
  readonly exportDocument: (handle: Handle) => Effect.Effect<Uint8Array<ArrayBuffer>, E>;
  readonly releaseDocument: (handle: Handle) => Effect.Effect<void, E>;
  readonly inspectPdf: (handle: Handle) => Effect.Effect<PdfInspection, E>;
  readonly extractText: (bytes: Uint8Array<ArrayBuffer>) => Effect.Effect<ExtractedText, E>;
  readonly parseCsv: Parser<"parseCsv", E>;
  readonly zipList: Parser<"zipList", E>;
  readonly zipCreate: Parser<"zipCreate", E>;
  readonly mergePdfs: (sources: PdfMergeInput["sources"]) => Effect.Effect<RevisionRef, E>;
  readonly splitPdf: (
    revision: RevisionRef,
    plan: PdfSplitInput["plan"],
  ) => Effect.Effect<PdfSplitResult, E>;
  readonly withA1: <A, E2>(
    input: A1OpenInput,
    use: (signer: {
      readonly signPdf: (
        input: A1SignDocument,
      ) => Effect.Effect<{ readonly pdf: Uint8Array<ArrayBuffer> }, E>;
    }) => Effect.Effect<A, E2>,
  ) => Effect.Effect<A, E | E2>;
  readonly openA1: (input: A1OpenInput) => Effect.Effect<A1SessionInfo, E>;
  readonly readA1: (input: A1OpenInput) => Effect.Effect<A1Details, E>;
  readonly a1Details: (session: A1SessionBinding) => Effect.Effect<A1Details, E>;
  readonly closeA1: (generation?: number) => Effect.Effect<void, E>;
  readonly preparePdf: (
    revision: RevisionRef,
    options: WorkerPrepareOptions,
  ) => Effect.Effect<PdfPreparation, E>;
  readonly confirmPdf: (preparationId: PreparationId) => Effect.Effect<PdfReceipt, E>;
  readonly releasePdf: (preparationId: PreparationId) => Effect.Effect<void, E>;
  readonly prepareBatch: (input: BatchPrepareInput) => Effect.Effect<BatchSnapshot, E>;
  readonly confirmBatch: (
    batchId: string,
    selection: BatchSelection,
  ) => Effect.Effect<BatchSnapshot, E>;
  readonly batchEvents: (batchId: string) => Stream.Stream<BatchEvent, E>;
  readonly batchSnapshot: (batchId: string) => Effect.Effect<BatchSnapshot, E>;
  readonly releaseBatch: (batchId: string) => Effect.Effect<BatchSnapshot, E>;
  readonly cancelBatch: (batchId: string) => Effect.Effect<BatchSnapshot, E>;
  readonly retryBatch: (batchId: string, itemIds: BatchItemIds) => Effect.Effect<BatchSnapshot, E>;
  readonly verifyPdf: (
    revision: RevisionRef,
    options?: PdfVerifyOptions,
  ) => Effect.Effect<PdfVerificationReport, E>;
  readonly validatePdf: (
    revision: RevisionRef,
    options: ValidationOptions,
  ) => Effect.Effect<ValidationReport, E>;
  readonly addPdfValidationData: (
    revision: RevisionRef,
    evidence: PdfValidationData,
  ) => Effect.Effect<RevisionRef, E>;
  readonly preparePdfDocumentTimestamp: (
    revision: RevisionRef,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, E>;
  readonly addPdfDocumentTimestamp: (
    revision: RevisionRef,
    token: Uint8Array,
  ) => Effect.Effect<RevisionRef, E>;
};

export type RuntimeContractEvidence<E> = {
  readonly ocsp: (input: {
    readonly certificate: Uint8Array;
    readonly issuer: Uint8Array;
    readonly url: string;
  }) => Effect.Effect<Uint8Array, E>;
  readonly crl: (url: string) => Effect.Effect<Uint8Array, E>;
  readonly timestamp: (input: {
    readonly imprint: Uint8Array;
    readonly tsaUrl: string;
    readonly trustedRoots: readonly [Uint8Array, ...Array<Uint8Array>];
  }) => Effect.Effect<Uint8Array, E>;
};

export type RuntimeContractPkiFixture = {
  readonly host: string;
  readonly ocspUrl: string;
  readonly crlUrl: string;
  readonly tsaUrl: string;
  readonly ca: Uint8Array<ArrayBuffer>;
  readonly caSha256: string;
  readonly caNotAfter: Date;
  readonly ocspSigner: Uint8Array<ArrayBuffer>;
  readonly ocspSignerCertificate: Uint8Array<ArrayBuffer>;
  readonly tsaCertificate: Uint8Array<ArrayBuffer>;
  readonly revokedSigner: Uint8Array<ArrayBuffer>;
  readonly revokedSignerCertificate: Uint8Array<ArrayBuffer>;
  readonly requests: Effect.Effect<ReadonlyArray<string>>;
  readonly identifyingHeaders: Effect.Effect<ReadonlyArray<string>>;
};

export type RuntimeContractTrustStore = (typeof TrustStoreSource)["Type"];

export type RuntimeContractFixtures<E> = {
  readonly ecpf: Uint8Array<ArrayBuffer>;
  readonly brandFont: Uint8Array<ArrayBuffer>;
  readonly pki: Effect.Effect<RuntimeContractPkiFixture, never, Scope.Scope>;
  readonly evidence: RuntimeContractEvidence<E>;
  readonly trustedClient: (
    trustStore: RuntimeContractTrustStore,
  ) => Effect.Effect<RuntimeContractClient<E>, never, Scope.Scope>;
};

type ContractCase = <E>(
  client: RuntimeContractClient<E>,
  fixtures: RuntimeContractFixtures<E>,
) => Effect.Effect<void, E, Scope.Scope>;

const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.orDie(Effect.flip(effect));

const marker = "SignatureKit runtime contract";
const lastPage = { kind: "lastPage", size: { width: 220, height: 70 } } as const;
const credentials = (pfx: Uint8Array<ArrayBuffer>): A1OpenInput => ({
  pfx: Redacted.make(pfx.slice()),
  password: Redacted.make("changeit"),
});
const isPdf = (bytes: Uint8Array<ArrayBuffer>) =>
  bytes.buffer instanceof ArrayBuffer && new TextDecoder().decode(bytes.subarray(0, 5)) === "%PDF-";
const terminal = new Set<BatchSnapshot["state"]>(["completed", "cancelled", "failed"]);
const isTerminal = (event: BatchEvent) =>
  (event._tag === "snapshot" && terminal.has(event.snapshot.state)) ||
  (event._tag === "batchStateChanged" && terminal.has(event.state));
const soon = () => new Date(Date.now() + 60_000);
const pkiTrustStore = (pki: RuntimeContractPkiFixture): RuntimeContractTrustStore => ({
  id: "runtime-contract",
  version: "1",
  source: pki.ocspUrl,
  retrievedAt: new Date().toISOString(),
  anchors: [
    {
      id: "runtime-contract-ca",
      name: "Runtime Contract CA",
      kind: "custom",
      certificate: pki.ca,
      sha256: pki.caSha256,
      notAfter: pki.caNotAfter,
    },
  ],
});

const kept =
  <E>(client: RuntimeContractClient<E>) =>
  (revision: RevisionRef) =>
    Effect.acquireRelease(Effect.succeed(revision), ({ handle }) =>
      Effect.orDie(client.releaseDocument(handle)),
    );

const composed = <E>(client: RuntimeContractClient<E>, text: string) =>
  client
    .composeDocument({ document: Document(Page([Text(text)])) })
    .pipe(Effect.flatMap(kept(client)));

const session = <E>(client: RuntimeContractClient<E>, pfx: Uint8Array<ArrayBuffer>) =>
  Effect.acquireRelease(client.openA1(credentials(pfx)), ({ generation }) =>
    Effect.orDie(client.closeA1(generation)),
  );

const lastPageOptions = (binding: A1SessionInfo) => {
  const options = signingOptions({ field: lastPage, stamp: "classic" }, binding);
  return options === undefined
    ? Effect.die("lastPage signing options are always defined")
    : Effect.succeed(options);
};

const signed = <E>(
  client: RuntimeContractClient<E>,
  revision: RevisionRef,
  binding: A1SessionInfo,
) =>
  Effect.gen(function* () {
    const prepared = yield* client.preparePdf(revision, yield* lastPageOptions(binding));
    yield* kept(client)(prepared.previewRevision);
    const receipt = yield* client.confirmPdf(prepared.preparationId);
    return yield* kept(client)(receipt.signedRevision);
  });

export const runtimeContractCases: ReadonlyArray<readonly [string, ContractCase]> = [
  [
    "composes, exports, extracts and releases documents",
    (client) =>
      Effect.gen(function* () {
        const handles: Array<Handle> = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const document = yield* composed(client, marker);
            handles.push(document.handle);
            const pdf = yield* client.exportDocument(document.handle);
            expect(isPdf(pdf)).toBe(true);
            expect((yield* client.extractText(pdf.slice())).text).toContain(marker);
            const reopened = yield* client.openDocument(pdf).pipe(Effect.flatMap(kept(client)));
            handles.push(reopened.handle);
            expect((yield* client.inspectPdf(reopened.handle)).pageCount).toBe(1);
          }),
        );
        for (const handle of handles)
          expect(yield* failure(client.exportDocument(handle))).toMatchObject({
            _tag: "LocalError",
            code: "unknownHandle",
          });
        expect(
          yield* failure(client.extractText(new TextEncoder().encode("%PDF-1.7\nbroken"))),
        ).toMatchObject({ _tag: "LocalError", code: "pdfReadFailed" });
      }),
  ],
  [
    "composes markdown and resolves registered fonts",
    (client, { brandFont }) =>
      Effect.gen(function* () {
        const memo = yield* client
          .composeDocument({
            markdown: "Licitação confidencial\n\nCláusula primeira",
            signatories: [{ id: "one", name: "Primeiro" }],
          })
          .pipe(Effect.flatMap(kept(client)));
        const text = yield* client.extractText(yield* client.exportDocument(memo.handle));
        expect(text.text).toContain("Licitação confidencial");
        expect(text.text).toContain("Primeiro");

        const brand = (): RegisteredFont => ({
          family: "Brand",
          weight: 400,
          style: "normal",
          bytes: brandFont.slice(),
        });
        const bounds = (options: { readonly fonts?: [RegisteredFont] }) =>
          client
            .composeDocument({
              document: Document(Page([Text("Brand")])),
              options: { theme: { fontFamily: "Brand" }, ...options },
            })
            .pipe(
              Effect.flatMap(kept(client)),
              Effect.flatMap(({ handle }) => client.exportDocument(handle)),
              Effect.map(
                (pdf) => new TextDecoder().decode(pdf).match(/\/FontBBox \[[^\]]+\]/)?.[0],
              ),
            );
        const inline = yield* bounds({ fonts: [brand()] });
        expect(inline).toBeDefined();
        expect(yield* failure(bounds({}))).toMatchObject({
          code: "pdfComposeFailed",
          composeCode: "invalidFont",
        });
        yield* client.registerFonts([brand()]);
        expect(yield* bounds({})).toEqual(inline);
      }),
  ],
  [
    "signs with a scoped A1 session and verifies the signature",
    (client, { ecpf }) =>
      Effect.gen(function* () {
        const source = yield* composed(client, marker);
        const pdf = yield* client.exportDocument(source.handle);
        const { pdf: signedPdf } = yield* client.withA1(credentials(ecpf), (signer) =>
          signer.signPdf({ pdf, field: lastPage, stamp: "classic" }),
        );
        expect(isPdf(signedPdf)).toBe(true);
        expect(signedPdf.byteLength).toBeGreaterThan(pdf.byteLength);
        const handle = yield* Effect.scoped(
          Effect.gen(function* () {
            const revision = yield* client
              .openDocument(signedPdf)
              .pipe(Effect.flatMap(kept(client)));
            const verification = yield* client.verifyPdf(revision);
            expect(verification.signatures.map(({ integrity }) => integrity)).toEqual(["valid"]);
            const report = yield* client.validatePdf(revision, { mode: "offline" });
            expect(report.signatures.map(({ integrity }) => integrity.status)).toEqual(["intact"]);
            return revision.handle;
          }),
        );
        expect(yield* failure(client.exportDocument(handle))).toMatchObject({
          _tag: "LocalError",
          code: "unknownHandle",
        });

        const read = yield* client.readA1(credentials(ecpf));
        const details = yield* Effect.scoped(
          Effect.flatMap(session(client, ecpf), (binding) => client.a1Details(binding)),
        );
        expect(details).toEqual(read);
      }),
  ],
  [
    "prepares, confirms and releases signatures",
    (client, { ecpf }) =>
      Effect.gen(function* () {
        const source = yield* composed(client, marker);
        const binding = yield* session(client, ecpf);
        const revision = yield* signed(client, source, binding);
        expect(
          (yield* client.verifyPdf(revision)).signatures.map(({ integrity }) => integrity),
        ).toEqual(["valid"]);

        const abandoned = yield* client.preparePdf(source, yield* lastPageOptions(binding));
        yield* kept(client)(abandoned.previewRevision);
        yield* client.releasePdf(abandoned.preparationId);
        expect(yield* failure(client.confirmPdf(abandoned.preparationId))).toMatchObject({
          _tag: "LocalError",
          code: "preparationUnknown",
        });
      }),
  ],
  [
    "drives a batch to a terminal state with per-item outcomes",
    (client, { ecpf }) =>
      Effect.gen(function* () {
        const binding = yield* session(client, ecpf);
        const anchored = yield* composed(client, "Anchored");
        const unanchored = yield* composed(client, "Unanchored");
        const prepared = yield* client.prepareBatch({
          session: binding,
          documents: [
            {
              itemId: "anchored",
              revision: anchored,
              anchors: { signer: { page: 0, rect: [72, 72, 292, 142] } },
            },
            { itemId: "unanchored", revision: unanchored },
          ],
          template: {
            field: { kind: "anchor", name: "contract-signer", anchor: "signer" },
            stampConfig: "classic",
            policy: "cades",
          },
        });
        yield* Effect.addFinalizer((exit) =>
          Exit.isSuccess(exit) ? Effect.void : Effect.ignore(client.releaseBatch(prepared.batchId)),
        );
        const states = Object.fromEntries(
          prepared.items.map(({ itemId, state }) => [itemId, state]),
        );
        expect(states).toEqual({ anchored: "ready", unanchored: "needsAttention" });
        const ready = prepared.items.find(({ itemId }) => itemId === "anchored")?.preparation;
        if (ready === undefined) return yield* Effect.die("the anchored item has a preparation");
        expect(yield* failure(client.retryBatch(prepared.batchId, ["unanchored"]))).toMatchObject({
          _tag: "LocalError",
          code: "batchTransition",
        });
        yield* client.confirmBatch(prepared.batchId, [
          { itemId: "anchored", preparationId: ready.preparationId },
        ]);
        const events = yield* client
          .batchEvents(prepared.batchId)
          .pipe(Stream.takeUntil(isTerminal), Stream.runCollect);
        const last = events.at(-1);
        expect(last !== undefined && isTerminal(last)).toBe(true);
        const completed = yield* client.batchSnapshot(prepared.batchId);
        expect(completed.state).toBe("completed");
        expect(
          Object.fromEntries(completed.items.map(({ itemId, state }) => [itemId, state])),
        ).toEqual({ anchored: "signed", unanchored: "needsAttention" });
        expect(yield* failure(client.retryBatch(prepared.batchId, ["anchored"]))).toMatchObject({
          _tag: "LocalError",
          code: "batchSelection",
        });
        expect(completed.progress.signed).toBe(1);
        const receipt = completed.items.find(({ itemId }) => itemId === "anchored")?.receipt;
        if (receipt === undefined) return yield* Effect.die("the anchored item has a receipt");
        expect(
          (yield* client.verifyPdf(receipt.signedRevision)).signatures.map(
            ({ integrity }) => integrity,
          ),
        ).toEqual(["valid"]);
        expect(
          completed.items.find(({ itemId }) => itemId === "unanchored")?.receipt,
        ).toBeUndefined();
        expect((yield* client.releaseBatch(prepared.batchId)).progress.retainedBytes).toBe(0);
      }),
  ],
  [
    "cancels a reviewed batch and reports the terminal snapshot",
    (client, { ecpf }) =>
      Effect.gen(function* () {
        const binding = yield* session(client, ecpf);
        const document = yield* composed(client, "Cancelled");
        const prepared = yield* client.prepareBatch({
          session: binding,
          documents: [{ itemId: "only", revision: document }],
          template: { field: lastPage, stampConfig: "classic", policy: "cades" },
        });
        expect(prepared.items.map(({ state }) => state)).toEqual(["ready"]);
        const cancelled = yield* client.cancelBatch(prepared.batchId);
        expect(cancelled.state).toBe("cancelled");
        expect(cancelled.items.map(({ itemId, state }) => [itemId, state])).toEqual([
          ["only", "cancelled"],
        ]);
        const events = yield* client.batchEvents(prepared.batchId).pipe(Stream.runCollect);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ _tag: "snapshot", snapshot: { state: "cancelled" } });
        expect((yield* client.releaseBatch(prepared.batchId)).progress.retainedBytes).toBe(0);
        expect(yield* failure(client.batchSnapshot(prepared.batchId))).toMatchObject({
          _tag: "LocalError",
          code: "batchUnknown",
        });
      }),
  ],
  [
    "merges and splits documents",
    (client) =>
      Effect.gen(function* () {
        const first = yield* composed(client, "First");
        const second = yield* composed(client, "Second");
        const merged = yield* client
          .mergePdfs([{ revision: first }, { revision: second }])
          .pipe(Effect.flatMap(kept(client)));
        expect((yield* client.inspectPdf(merged.handle)).pageCount).toBe(2);
        const { revisions } = yield* client.splitPdf(merged, { kind: "everyPages", pages: 1 });
        const parts = yield* Effect.forEach(revisions, kept(client));
        const texts = yield* Effect.forEach(parts, ({ handle }) =>
          client.exportDocument(handle).pipe(
            Effect.flatMap(client.extractText),
            Effect.map(({ text }) => text.trim()),
          ),
        );
        expect(texts).toEqual([
          expect.stringContaining("First"),
          expect.stringContaining("Second"),
        ]);
      }),
  ],
  [
    "parses CSV and lists ZIP archives",
    (client) =>
      Effect.gen(function* () {
        const csv = yield* client.parseCsv(new TextEncoder().encode("name,role\nAna,signer\n"));
        expect(csv).toMatchObject({ headers: ["name", "role"], rows: [["Ana", "signer"]] });
        const zip = yield* client.zipCreate([
          { name: "a.txt", data: "alpha" },
          { name: "dir/b.txt", data: new TextEncoder().encode("beta") },
        ]);
        expect((yield* client.zipList(zip)).map(({ name }) => name)).toEqual([
          "a.txt",
          "dir/b.txt",
        ]);
        expect(yield* failure(client.zipList(new Uint8Array([1, 2, 3])))).toMatchObject({
          _tag: "ParsersError",
        });
      }),
  ],
  [
    "embeds OCSP and CRL evidence from local servers and archives a local TSA timestamp",
    (client, { pki: startPki, evidence }) =>
      Effect.gen(function* () {
        const pki = yield* startPki;
        const trust = { trust: [pki.ca], tsaTrust: [pki.ca], at: soon() };
        const source = yield* composed(client, marker);
        const good = yield* signed(client, source, yield* session(client, pki.ocspSigner));
        const revoked = yield* signed(client, source, yield* session(client, pki.revokedSigner));

        const untrusted = yield* client.validatePdf(good, {
          mode: "online",
          network: { hosts: [pki.host] },
        });
        expect(
          untrusted.signatures.map(({ trust, revocation }) => [trust.status, revocation.status]),
        ).toEqual([["untrusted", "notChecked"]]);
        expect(yield* pki.requests).toEqual([]);

        const crl = yield* evidence.crl(pki.crlUrl);
        const revokedWithCrl = yield* client
          .addPdfValidationData(revoked, {
            certificates: [pki.revokedSignerCertificate, pki.ca],
            ocsp: [],
            crls: [crl],
          })
          .pipe(Effect.flatMap(kept(client)));
        expect(
          (yield* client.verifyPdf(revokedWithCrl, trust)).signatures.map(
            ({ revocation }) => revocation,
          ),
        ).toEqual([
          expect.objectContaining({
            kind: "verified",
            source: "crl",
            result: expect.objectContaining({ status: "revoked" }),
          }),
        ]);

        const ocsp = yield* Effect.forEach(
          [pki.ocspSignerCertificate, pki.tsaCertificate],
          (certificate) => evidence.ocsp({ certificate, issuer: pki.ca, url: pki.ocspUrl }),
        );
        const withDss = yield* client
          .addPdfValidationData(good, {
            certificates: [pki.ocspSignerCertificate, pki.tsaCertificate, pki.ca],
            ocsp,
            crls: [],
          })
          .pipe(Effect.flatMap(kept(client)));
        const token = yield* evidence.timestamp({
          imprint: yield* client.preparePdfDocumentTimestamp(withDss),
          tsaUrl: pki.tsaUrl,
          trustedRoots: [pki.ca],
        });
        const archived = yield* client
          .addPdfDocumentTimestamp(withDss, token)
          .pipe(Effect.flatMap(kept(client)));
        expect(
          (yield* client.verifyPdf(archived, trust)).signatures.map(
            ({ kind, integrity, trust, ltvLevel, revocation }) => ({
              kind,
              integrity,
              trust,
              ltvLevel,
              revocation: revocation.kind === "verified" ? revocation.source : revocation.kind,
            }),
          ),
        ).toEqual([
          {
            kind: "signature",
            integrity: "valid",
            trust: "trusted",
            ltvLevel: "B-LTA",
            revocation: "ocsp",
          },
          expect.objectContaining({
            kind: "documentTimestamp",
            integrity: "valid",
            trust: "trusted",
          }),
        ]);
        expect(yield* pki.requests).toEqual(["GET /crl", "POST /ocsp", "POST /ocsp", "POST /tsa"]);
      }),
  ],
  [
    "validates online against a runtime trust store with OCSP good and CRL revoked",
    (_, { pki: startPki, trustedClient }) =>
      Effect.gen(function* () {
        const pki = yield* startPki;
        const client = yield* trustedClient(pkiTrustStore(pki));
        const source = yield* composed(client, marker);
        const good = yield* signed(client, source, yield* session(client, pki.ocspSigner));
        const revoked = yield* signed(client, source, yield* session(client, pki.revokedSigner));
        const online = { mode: "online", network: { hosts: [pki.host] } } as const;
        const revocation = (report: ValidationReport) =>
          report.signatures.map(({ trust, revocation }) => ({
            trust: trust.status,
            status: revocation.status,
            source: revocation.source,
            origin: revocation.origin,
          }));

        expect(revocation(yield* client.validatePdf(good, { mode: "offline" }))).toEqual([
          expect.objectContaining({ trust: "trusted", status: "notChecked" }),
        ]);
        expect(yield* pki.requests).toEqual([]);
        expect(revocation(yield* client.validatePdf(good, online))).toEqual([
          { trust: "trusted", status: "good", source: "ocsp", origin: "fetched" },
        ]);
        expect(revocation(yield* client.validatePdf(revoked, online))).toEqual([
          { trust: "trusted", status: "revoked", source: "crl", origin: "fetched" },
        ]);
        expect(yield* pki.requests).toEqual(["POST /ocsp", "GET /crl"]);
        expect(yield* pki.identifyingHeaders).toEqual([]);
      }),
  ],
];
