import { Effect, Exit, Redacted, Scope } from "effect";

import { pdfCoreBrowserModule } from "./browser.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "./config.js";
import type { PdfCoreLazyOptions, PdfCoreLazyStats } from "./tool-schemas.js";
import { makePdfCore } from "./pdf-core.js";
import type { PdfCoreLazyDocument, PdfCoreService } from "./pdf-core.js";

export type PdfCorePromiseRangeSource = {
  readonly size: number;
  readonly read: (offset: number, length: number) => Uint8Array | Promise<Uint8Array>;
};

type PromiseMethods<Service> = {
  readonly [Name in keyof Service]: Service[Name] extends (
    ...args: infer Args
  ) => Effect.Effect<infer A, PdfCoreError>
    ? (...args: Args) => Promise<A>
    : never;
};

export type PdfCorePromiseDocument = PromiseMethods<Omit<PdfCoreLazyDocument, "stats">> & {
  readonly stats: () => Promise<PdfCoreLazyStats>;
  readonly close: () => Promise<void>;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
};

export type PdfCoreClient = PromiseMethods<
  Omit<PdfCoreService, "openLazy" | "openSigningDocument" | "sha2" | "decryptPdf">
> & {
  // [allow-string-secret: Promise callers pass plain strings; wrapped in Redacted before use]
  readonly decryptPdf: (pdf: Uint8Array, password: string) => Promise<Uint8Array<ArrayBuffer>>;
  readonly openLazy: (
    source: PdfCorePromiseRangeSource,
    options?: PdfCoreLazyOptions,
  ) => Promise<PdfCorePromiseDocument>;
};
const run = <A>(effect: Effect.Effect<A, PdfCoreError>): Promise<A> =>
  // effect-boundary: promise entry point for apps without Effect [allow-run: rejects with the PdfCoreError]
  Effect.runPromise(effect);

const openLazy = (
  core: PdfCoreService,
  source: PdfCorePromiseRangeSource,
  options?: PdfCoreLazyOptions,
) =>
  run(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const document = yield* core
        .openLazy(
          {
            size: source.size,
            read: (offset, length) =>
              Effect.tryPromise({
                try: async () => source.read(offset, length),
                catch: () =>
                  new PdfCoreError({
                    code: PdfCoreErrorCodeValue.rangeReadFailed,
                    operation: PdfCoreOperationValue.readRange,
                    reason: `The PDF source could not read ${length} bytes at offset ${offset}.`,
                  }),
              }),
          },
          options,
        )
        .pipe(
          Scope.provide(scope),
          Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
        );
      const close = () => run(Scope.close(scope, Exit.void));
      return {
        text: (...args: Parameters<PdfCoreLazyDocument["text"]>) => run(document.text(...args)),
        book: (...args: Parameters<PdfCoreLazyDocument["book"]>) => run(document.book(...args)),
        tables: (...args: Parameters<PdfCoreLazyDocument["tables"]>) =>
          run(document.tables(...args)),
        pageDiagnostics: (...args: Parameters<PdfCoreLazyDocument["pageDiagnostics"]>) =>
          run(document.pageDiagnostics(...args)),
        renderPages: (...args: Parameters<PdfCoreLazyDocument["renderPages"]>) =>
          run(document.renderPages(...args)),
        stats: () => run(document.stats),
        close,
        [Symbol.asyncDispose]: close,
      };
    }),
  );

const toClient = (core: PdfCoreService): PdfCoreClient => ({
  openLazy: (source, options) => openLazy(core, source, options),
  wasmMemoryBytes: () => run(core.wasmMemoryBytes()),
  inspect: (...args) => run(core.inspect(...args)),
  text: (...args) => run(core.text(...args)),
  book: (...args) => run(core.book(...args)),
  bookPlan: (...args) => run(core.bookPlan(...args)),
  bookPlanned: (...args) => run(core.bookPlanned(...args)),
  tables: (...args) => run(core.tables(...args)),
  pageDiagnostics: (...args) => run(core.pageDiagnostics(...args)),
  signatures: (...args) => run(core.signatures(...args)),
  signatureFields: (...args) => run(core.signatureFields(...args)),
  prepareSignature: (...args) => run(core.prepareSignature(...args)),
  revisionChanges: (...args) => run(core.revisionChanges(...args)),
  revisionComplete: (...args) => run(core.revisionComplete(...args)),
  document: (...args) => run(core.document(...args)),
  edit: (...args) => run(core.edit(...args)),
  optimize: (...args) => run(core.optimize(...args)),
  optimizeToTargetSize: (...args) => run(core.optimizeToTargetSize(...args)),
  overlay: (...args) => run(core.overlay(...args)),
  redact: (...args) => run(core.redact(...args)),
  embedOcrTextLayer: (...args) => run(core.embedOcrTextLayer(...args)),
  decryptPdf: (pdf, password) => run(core.decryptPdf(pdf, Redacted.make(password))),
  diffPdfs: (...args) => run(core.diffPdfs(...args)),
  sanitizePdf: (...args) => run(core.sanitizePdf(...args)),
  merge: (...args) => run(core.merge(...args)),
  transform: (...args) => run(core.transform(...args)),
  split: (...args) => run(core.split(...args)),
  deflate: (...args) => run(core.deflate(...args)),
  create: (...args) => run(core.create(...args)),
  fontMetrics: (...args) => run(core.fontMetrics(...args)),
  pngSize: (...args) => run(core.pngSize(...args)),
  renderPages: (...args) => run(core.renderPages(...args)),
  zipCreate: (...args) => run(core.zipCreate(...args)),
  zipExtract: (...args) => run(core.zipExtract(...args)),
});

export const createPdfCoreClient = (module: WebAssembly.Module): Promise<PdfCoreClient> =>
  run(makePdfCore(module).pipe(Effect.map(toClient)));

export const loadPdfCoreBrowser = (): Promise<PdfCoreClient> =>
  run(pdfCoreBrowserModule.pipe(Effect.flatMap(makePdfCore), Effect.map(toClient)));
