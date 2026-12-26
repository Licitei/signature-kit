import {
  Array as Arr,
  Bytes,
  Cache,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  RcMap,
  Scope,
  ScopedCache,
  Semaphore,
} from "effect";
import type { A1Hash } from "./a1-certificate.js";
import { Documents } from "./documents.js";
import { DocumentStore, PdfRevisions, retainedDocumentFaultCodes } from "./engine-internals.js";
import type { PdfRevision } from "./engine-internals.js";
import type { Handle } from "./rpc-signing.js";
import { LocalError } from "./rpc-signing.js";
import type {
  PdfDecryptInput,
  PdfFindTextInput,
  PdfInspection,
  PdfMergeInput,
  PdfOptimizeToTargetInput,
  PdfOptimizeToTargetResult,
  PdfReadPageInput,
  PdfReadPageResult,
  PdfRedactInput,
  PdfRedactResult,
  PdfRenderInput,
  PdfSanitizeInput,
  PdfSanitizeResult,
  PdfSplitResult,
  PdfTransformResult,
  PdfViewport,
  RevisionRef,
  ZipExtractedEntry,
  ZipLimits,
} from "./rpc.js";
import { withRollback } from "./rpc-ownership.js";
import { makeFitPdf } from "./scoped-pdf.js";
import * as Traced from "./tracing.js";
import { PdfCoreErrorCodeValue } from "./wasm/config.js";
import type { PdfCoreError, PdfCoreErrorCode } from "./wasm/config.js";
import { displayListViewport } from "./wasm/display-list.js";
import type { PdfCoreService } from "./wasm/pdf-core.js";
import { pdfCoreBlobSource, pdfCoreBytesSource } from "./wasm/pdf-range.js";
import { PdfTools, SigningPdfCore } from "./wasm/pdf-signing-core.js";
import type {
  PdfCoreDisplayList,
  PdfCoreOptimizeOptions,
  PdfCoreOptimizeResult,
  PdfCoreSplitOptions,
  PdfCoreSplitPlan,
  PdfCoreTransformOptions,
  PdfCoreTransformSteps,
} from "./wasm/tool-schemas.js";

const signingDigestSpareBytes = 128 * 1024;

const documentFaultTimeToLive =
  <E>(pdfCode: (error: E) => PdfCoreErrorCode | undefined) =>
  (exit: Exit.Exit<unknown, E>) =>
    Exit.isSuccess(exit) ||
    Option.exists(Exit.findErrorOption(exit), (error) => {
      const code = pdfCode(error);
      return code !== undefined && retainedDocumentFaultCodes.has(code);
    })
      ? Duration.infinity
      : Duration.zero;

const localDocumentFault = documentFaultTimeToLive((error: LocalError) => error.pdfCode);
const coreDocumentFault = documentFaultTimeToLive((error: PdfCoreError) => error.code);

export class PdfEngine extends Context.Service<
  PdfEngine,
  {
    readonly findText: (
      input: PdfFindTextInput,
      pageIndex: number,
    ) => Effect.Effect<ReadonlyArray<string>, LocalError>;
    readonly inspect: (handle: Handle) => Effect.Effect<PdfInspection, LocalError>;
    readonly optimize: (
      revision: RevisionRef,
      options?: PdfCoreOptimizeOptions,
    ) => Effect.Effect<
      { readonly revision: RevisionRef; readonly stats: PdfCoreOptimizeResult["stats"] },
      LocalError
    >;
    readonly transform: (
      revision: RevisionRef,
      steps: PdfCoreTransformSteps,
      options?: PdfCoreTransformOptions,
    ) => Effect.Effect<PdfTransformResult, LocalError>;
    readonly split: (
      revision: RevisionRef,
      plan: PdfCoreSplitPlan,
      options?: PdfCoreSplitOptions,
    ) => Effect.Effect<PdfSplitResult, LocalError>;
    readonly readPage: (input: PdfReadPageInput) => Effect.Effect<PdfReadPageResult, LocalError>;
    readonly merge: (input: PdfMergeInput) => Effect.Effect<RevisionRef, LocalError>;
    readonly redact: (input: PdfRedactInput) => Effect.Effect<PdfRedactResult, LocalError>;
    readonly sanitize: (input: PdfSanitizeInput) => Effect.Effect<PdfSanitizeResult, LocalError>;
    readonly decrypt: (input: PdfDecryptInput) => Effect.Effect<RevisionRef, LocalError>;
    readonly fitPdf: ReturnType<typeof makeFitPdf>;
    readonly optimizeToTarget: (
      input: PdfOptimizeToTargetInput,
    ) => Effect.Effect<PdfOptimizeToTargetResult, LocalError>;
    readonly renderPage: (
      input: PdfRenderInput,
    ) => Effect.Effect<
      { readonly list: PdfCoreDisplayList; readonly viewport: PdfViewport },
      LocalError
    >;
    readonly extractZip: (
      bytes: Uint8Array,
      limits?: ZipLimits,
    ) => Effect.Effect<ReadonlyArray<ZipExtractedEntry>, LocalError>;
  }
>()("@signature-kit/engine/PdfEngine") {}

export const pdfEngineLayer = Layer.effectContext(
  Effect.gen(function* () {
    const documents = yield* Documents;
    const store = yield* DocumentStore;
    const core = yield* SigningPdfCore;
    const tools = yield* PdfTools;
    const useTools: Effect.Effect<PdfCoreService, LocalError | PdfCoreError> =
      tools._tag === "Available"
        ? tools.load
        : Effect.failSync(() => new LocalError({ code: "operationUnavailable" }));
    const lock = (yield* Semaphore.make(1)).withPermits(1);
    const cache = yield* RcMap.make({
      idleTimeToLive: Duration.infinity,
      lookup: Effect.fnUntraced(function* (handle: Handle) {
        const source = yield* store.loadRevision(handle);
        const { parts, byteLength } = source;
        const scope = yield* Effect.scope;
        const bytes = () =>
          parts.length === 1 && parts[0] !== undefined ? parts[0] : Bytes.concat(parts);
        const inspection = yield* Effect.cachedWithTTL(
          core.pipe(
            Effect.flatMap((backend) => backend.inspect(bytes(), { links: false, text: false })),
            Effect.map(({ pages }) => ({ pageCount: pages.length, pages })),
            Effect.mapError(LocalError.fromPdfCore("pdfInspectFailed")),
          ),
          localDocumentFault,
        );
        const signing = yield* Effect.cachedWithTTL(
          Effect.flatMap(Scope.fork(scope), (attempt) =>
            core.pipe(
              Effect.flatMap((backend) =>
                backend.openSigningDocument(parts, signingDigestSpareBytes),
              ),
              Scope.provide(attempt),
              Effect.onError((cause) => Scope.close(attempt, Exit.failCause(cause))),
            ),
          ).pipe(Effect.mapError(LocalError.fromPdfCore("pdfReadFailed"))),
          localDocumentFault,
        );
        const fields = yield* Effect.cachedWithTTL(
          signing.pipe(
            Effect.flatMap(({ fields }) =>
              fields.pipe(Effect.mapError(LocalError.fromPdfCore("pdfReadFailed"))),
            ),
          ),
          localDocumentFault,
        );
        const layouts = yield* Cache.makeWith(
          (key: string) => {
            const pageIndexes =
              key === "all" ? undefined : key === "" ? [] : key.split(",").map(Number);
            return core.pipe(
              Effect.flatMap((backend) =>
                backend.inspect(bytes(), { links: false, text: true, graphics: true, pageIndexes }),
              ),
              Effect.map(({ pages, text, graphics }) => ({
                pages,
                text,
                graphics,
                textLimited: false,
              })),
              Effect.mapError(LocalError.fromPdfCore("pdfInspectFailed")),
              Effect.catchIf(
                ({ pdfCode }) => pdfCode === PdfCoreErrorCodeValue.limitExceeded,
                () =>
                  Effect.map(inspection, ({ pages }) => ({
                    pages,
                    text: [],
                    graphics: [],
                    textLimited: true,
                  })),
              ),
            );
          },
          { capacity: 64, timeToLive: localDocumentFault },
        );
        const layout: PdfRevision["layout"] = (pageIndexes) =>
          Cache.get(
            layouts,
            pageIndexes === undefined
              ? "all"
              : Array.from(new Set(pageIndexes))
                  .sort((left, right) => left - right)
                  .join(","),
          );
        const digest: PdfRevision["digest"] = (hash, before, after) =>
          source.hash.update(
            hash,
            before,
            after,
            signing.pipe(
              Effect.flatMap((session) => session.digestUpdate(hash, before, after)),
              Effect.orElseSucceed(() => Option.none()),
            ),
          );
        const append: PdfRevision["append"] = (appendix, rollback) =>
          store.storeRevision(source, appendix, rollback);
        const check: PdfRevision["check"] = (appendix, validate) => {
          const fallback = core.pipe(
            Effect.flatMap((backend) => backend.openSigningDocument([...parts, appendix])),
            Effect.mapError(
              ({ code }) =>
                new LocalError({
                  code: "selfVerificationFailed",
                  check: "signatureDictionary",
                  pdfCode: code,
                }),
            ),
            Effect.flatMap(validate),
            Effect.scoped,
          );
          return signing.pipe(
            Effect.flatMap((session) => session.withAppendix(appendix, validate)),
            Effect.catchTag("PdfCoreError", () => Effect.succeedNone),
            Effect.flatMap((result) =>
              Option.isSome(result) ? Effect.succeed(result.value) : fallback,
            ),
          );
        };

        return {
          prefersCheckpoint: (hash: A1Hash) =>
            Effect.map(source.hash.ready(hash), (state) => state !== undefined),
          parts,
          hash: source.hash,
          byteLength,
          read: Effect.sync(() => Bytes.concat(parts)),
          inspection,
          signing,
          fields,
          layout,
          visibleText: core.pipe(
            Effect.flatMap((backend) =>
              backend.inspect(bytes(), { links: false, text: true, visibleOnly: true }),
            ),
            Effect.mapError(LocalError.fromPdfCore("pdfInspectFailed")),
          ),
          digest,
          append,
          check,
        };
      }, Traced.withSpan("local.pdf.open")),
    });

    const getDocument = (handle: Handle) =>
      RcMap.get(cache, handle).pipe(Effect.onError(() => RcMap.invalidate(cache, handle)));

    const views = yield* ScopedCache.makeWith({
      capacity: Infinity,
      lookup: Effect.fn(function* (handle: Handle) {
        const source = yield* store.loadSource(handle);
        const backend = yield* useTools;
        const range =
          "blob" in source
            ? pdfCoreBlobSource(source.blob)
            : pdfCoreBytesSource(
                source.parts.length === 1 && source.parts[0] !== undefined
                  ? source.parts[0]
                  : Bytes.concat(source.parts),
              );
        const pdf = yield* backend.openLazy(range);
        const inspection = yield* Effect.cachedWithTTL(
          pdf
            .inspect({ links: false, text: false })
            .pipe(Effect.map(({ pages }) => ({ pageCount: pages.length, pages }))),
          coreDocumentFault,
        );
        const searches = yield* Cache.makeWith(
          (key: Omit<PdfFindTextInput, "handle"> & { readonly pageIndex: number }) =>
            pdf
              .findText({
                query: key.query,
                accentInsensitive: key.accentInsensitive,
                caseInsensitive: key.caseInsensitive,
                occurrence: { kind: "all" },
                pageIndexes: [key.pageIndex],
              })
              .pipe(Effect.map(({ matches }) => matches.map(({ text }) => text))),
          { capacity: 2048, timeToLive: coreDocumentFault },
        );
        return { pdf, inspection, searches };
      }),
    });
    const getView = (handle: Handle) =>
      ScopedCache.get(views, handle).pipe(
        Effect.onError(() => ScopedCache.invalidate(views, handle)),
        Effect.catchTag("PdfCoreError", (error) =>
          Effect.fail(LocalError.fromPdfCore("pdfInspectFailed")(error)),
        ),
      );

    const revisionBytes = Effect.fnUntraced(function* (revision: RevisionRef) {
      const { parts, byteLength } = yield* store.loadRevision(revision.handle);
      if (revision.byteLength !== byteLength)
        return yield* new LocalError({ code: "preparationStale" });
      return parts.length === 1 && parts[0] !== undefined ? parts[0] : Bytes.concat(parts);
    });
    const tool = <A>(
      code: "pdfTransformFailed" | "pdfOptimizeFailed" | "pdfInspectFailed" | "pdfSplitFailed",
      run: (backend: PdfCoreService) => Effect.Effect<A, LocalError | PdfCoreError>,
    ) =>
      lock(
        useTools.pipe(
          Effect.flatMap(run),
          Effect.catchTag("PdfCoreError", (error) =>
            Effect.fail(
              new LocalError({
                code:
                  code === "pdfInspectFailed" && error.code === PdfCoreErrorCodeValue.pageOutOfRange
                    ? "invalidPageIndex"
                    : code,
                pdfCode: error.code,
              }),
            ),
          ),
        ),
      );
    const split: PdfEngine["Service"]["split"] = (revision, plan, options = {}) =>
      withRollback(undefined, (rollback) =>
        tool("pdfSplitFailed", (backend) =>
          Effect.gen(function* () {
            const documentsOut = yield* backend.split(
              yield* revisionBytes(revision),
              plan,
              options,
            );
            const revisions = yield* store.storeDocuments(
              Arr.map(documentsOut, ({ bytes }) => bytes),
              rollback,
            );
            const overBudget = documentsOut.flatMap(({ overBudget: flagged }, index) =>
              flagged ? [index] : [],
            );
            return { revisions, overBudget };
          }),
        ).pipe(Traced.withSpan("local.pdf.split")),
      );
    const optimizeToTarget: PdfEngine["Service"]["optimizeToTarget"] = ({
      revision,
      targetMaxBytes,
      options,
    }) =>
      withRollback(undefined, (rollback) =>
        tool("pdfOptimizeFailed", (backend) =>
          Effect.gen(function* () {
            const { bytes, ...report } = yield* backend.optimizeToTargetSize(
              yield* revisionBytes(revision),
              targetMaxBytes,
              options,
            );
            return {
              revision: yield* documents.open(bytes, { transfer: true }, rollback),
              ...report,
            };
          }),
        ),
      );
    yield* documents.onRelease((handle) =>
      lock(
        RcMap.invalidate(cache, handle).pipe(Effect.andThen(ScopedCache.invalidate(views, handle))),
      ),
    );
    const withRevision: PdfRevisions["Service"]["withRevision"] = (revision, use) =>
      Effect.scopedWith((scope) =>
        lock(
          documents
            .validate(revision)
            .pipe(Effect.andThen(getDocument(revision.handle)), Scope.provide(scope)),
        ).pipe(Effect.flatMap(use)),
      );

    return Context.make(
      PdfEngine,
      PdfEngine.of({
        fitPdf: makeFitPdf(
          documents,
          (revision, targetMaxBytes, options) =>
            optimizeToTarget({ revision, targetMaxBytes, options }),
          split,
        ),
        inspect: (handle) =>
          (tools._tag === "Unavailable"
            ? lock(getDocument(handle)).pipe(
                Effect.flatMap(({ inspection }) => inspection),
                Effect.scoped,
              )
            : tool("pdfInspectFailed", () =>
                getView(handle).pipe(Effect.flatMap(({ inspection }) => inspection)),
              )
          ).pipe(Traced.withSpan("local.pdf.inspect")),
        findText: ({ handle, ...search }, pageIndex) =>
          tool("pdfInspectFailed", () =>
            getView(handle).pipe(
              Effect.flatMap(({ searches }) => Cache.get(searches, { ...search, pageIndex })),
            ),
          ),
        optimize: (revision, options = {}) =>
          withRollback(undefined, (rollback) =>
            tool("pdfOptimizeFailed", (backend) =>
              Effect.gen(function* () {
                const { bytes, stats } = yield* backend.optimize(
                  yield* revisionBytes(revision),
                  options,
                );
                const [stored] = yield* store.storeDocuments([bytes], rollback);
                return { revision: stored, stats };
              }),
            ).pipe(Traced.withSpan("local.pdf.optimize")),
          ),
        transform: (revision, steps, options = {}) =>
          withRollback(undefined, (rollback) =>
            tool("pdfTransformFailed", (backend) =>
              Effect.gen(function* () {
                const bytes = yield* backend.transform(
                  yield* revisionBytes(revision),
                  steps,
                  options,
                );
                const [stored] = yield* store.storeDocuments([bytes], rollback);
                return { revision: stored };
              }),
            ).pipe(Traced.withSpan("local.pdf.transform")),
          ),
        split,
        readPage: ({ handle, pageIndex }) =>
          tool("pdfInspectFailed", () =>
            Effect.gen(function* () {
              const { pdf } = yield* getView(handle);
              const pageIndexes = [pageIndex];
              const { pages, links, text } = yield* pdf.inspect({
                text: true,
                runs: true,
                links: true,
                pageIndexes,
              });
              const page = pages[pageIndex];
              if (page === undefined) return yield* new LocalError({ code: "invalidPageIndex" });
              const [diagnostics] = yield* pdf.pageDiagnostics({ pageIndexes });
              if (diagnostics === undefined) return yield* Effect.die("Missing page diagnostics");
              const runs = text.flatMap(({ rects, text, offsets, styles }) =>
                Array.from(
                  { length: offsets.length - 1 },
                  (_, index): PdfReadPageResult["runs"][number] => {
                    const i = index * 5;
                    return {
                      rect: [
                        rects[i] ?? 0,
                        rects[i + 1] ?? 0,
                        rects[i + 2] ?? 0,
                        rects[i + 3] ?? 0,
                      ],
                      text: text.slice(offsets[index], offsets[index + 1]),
                      fontSize: rects[i + 4] ?? 0,
                      style: styles[index] ?? 0,
                    };
                  },
                ),
              );
              return {
                pageIndex,
                page,
                runs,
                links: links.filter((link) => link.pageIndex === pageIndex),
                diagnostics,
              };
            }),
          ),
        merge: ({ sources, options }) =>
          withRollback(undefined, (rollback) =>
            tool("pdfTransformFailed", (backend) =>
              Effect.gen(function* () {
                const inputs = yield* Effect.forEach(sources, ({ revision, pageIndexes }) =>
                  revisionBytes(revision).pipe(Effect.map((pdf) => ({ pdf, pageIndexes }))),
                );
                const bytes = yield* backend.merge(inputs, options);
                return yield* documents.open(bytes, { transfer: true }, rollback);
              }),
            ),
          ),
        decrypt: ({ revision, password }) =>
          withRollback(undefined, (rollback) =>
            tool("pdfTransformFailed", (backend) =>
              Effect.gen(function* () {
                const bytes = yield* backend
                  .decryptPdf(yield* revisionBytes(revision), password)
                  .pipe(
                    Effect.catchIf(
                      ({ code }) => code === PdfCoreErrorCodeValue.encryptedPdf,
                      (error) => Effect.fail(LocalError.fromPdfCore("pdfWrongPassword")(error)),
                    ),
                  );
                return yield* documents.open(bytes, { transfer: true }, rollback);
              }),
            ),
          ),
        redact: ({ revision, request }) =>
          withRollback(undefined, (rollback) =>
            tool("pdfTransformFailed", (backend) =>
              Effect.gen(function* () {
                const { bytes, ...report } = yield* backend.redact(
                  yield* revisionBytes(revision),
                  request,
                );
                return {
                  revision: yield* documents.open(bytes, { transfer: true }, rollback),
                  ...report,
                };
              }),
            ),
          ),
        sanitize: ({ revision, options }) =>
          withRollback(undefined, (rollback) =>
            tool("pdfTransformFailed", (backend) =>
              Effect.gen(function* () {
                const { bytes, stats } = yield* backend.sanitizePdf(
                  yield* revisionBytes(revision),
                  options,
                );
                return {
                  revision: yield* documents.open(bytes, { transfer: true }, rollback),
                  stats,
                };
              }),
            ),
          ),
        optimizeToTarget,
        renderPage: Effect.fn(
          function* ({ handle, pageIndex, scale, rotation = 0 }) {
            const { pdf } = yield* getView(handle);
            const [rendered] = yield* pdf.renderPages({ pageIndexes: [pageIndex], scale }).pipe(
              Effect.mapError(
                (error) =>
                  new LocalError({
                    code:
                      error.code === PdfCoreErrorCodeValue.pageOutOfRange
                        ? "invalidPageIndex"
                        : "pdfRenderFailed",
                    pdfCode: error.code,
                  }),
              ),
            );
            if (rendered === undefined) return yield* Effect.die("The PDF core omitted a page.");

            const angle = (((rendered.rotate + rotation) % 360) + 360) % 360;
            const rotate = angle === 90 || angle === 180 || angle === 270 ? angle : 0;
            const list = { ...rendered, rotate };
            return {
              list,
              viewport: { ...displayListViewport(list), rotation: rotate } satisfies PdfViewport,
            };
          },
          (effect) => lock(effect).pipe(Traced.withSpan("local.pdf.renderPage")),
        ),
        extractZip: Effect.fn(function* (bytes, limits) {
          yield* Effect.annotateCurrentSpan("byteLength", bytes.byteLength);
          return yield* useTools.pipe(
            Effect.flatMap((backend) => backend.zipExtract(bytes, limits)),
            Effect.catchTag("PdfCoreError", ({ code, zipCode }) =>
              Effect.fail(
                new LocalError({
                  code: "zipExtractFailed",
                  pdfCode: code,
                  ...(zipCode === undefined ? {} : { zipCode }),
                }),
              ),
            ),
          );
        }, Traced.withSpan("local.zip.extract")),
      }),
    ).pipe(Context.add(PdfRevisions, PdfRevisions.of({ withRevision })));
  }),
);
