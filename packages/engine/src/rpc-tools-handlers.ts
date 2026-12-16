import { Context, Deferred, Effect, Order, Ref, Schema, Stream, TxPriorityQueue } from "effect";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import { composeDocumentInput } from "./compose-input.js";
import { ToolsServerRpcs } from "./contracts/font-registration.js";
import type { PdfComposeDocumentInput, PdfPageBitmap, PdfRenderInput } from "./contracts/rpc.js";
import { fontKey } from "./contracts/fonts.js";
import {
  type Handle,
  isDedicatedBuffer,
  LocalError,
  RegisteredFontsSchema,
  type RevisionRef,
} from "./contracts/signing.js";
import { DocumentValidation } from "./document-validation.js";
import { Documents } from "./documents.js";
import { PdfEngine } from "./pdf-engine.js";
import { extractTextWithPdf } from "./extract-text.js";
import { extendFontLibrary, FontLibrary } from "./fonts.js";
import { PdfSignatures, StampResolver } from "./pdf-signatures.js";
import { stampResolverLayerWith } from "./pdf-stamps.js";
import { validationReportPdf } from "./pdf-validation-report.js";
import { PdfVerification } from "./pdf-verification.js";
import { releaseCreated, releaseOnInterrupt } from "./rpc-ownership.js";
import { RegisteredFonts } from "./rpc-signing-handlers.js";
import type { ParsersError } from "./wasm/config.js";
import { Parsers } from "./wasm/parsers.js";
import { PdfCore } from "./wasm/pdf-core.js";
import { PdfTools } from "./wasm/pdf-signing-core.js";
import { ParsersLoader } from "./wasm/signing-browser.js";

export class PageRenderer extends Context.Service<
  PageRenderer,
  (input: PdfRenderInput) => Effect.Effect<PdfPageBitmap, LocalError>
>()("@signature-kit/engine/PageRenderer") {}

const fitsReplay = Schema.is(RegisteredFontsSchema);

export const registeredStampResolverLayer = stampResolverLayerWith(
  Effect.all([FontLibrary, RegisteredFonts]).pipe(
    Effect.map(([fonts, registered]) =>
      Effect.map(Ref.get(registered), (faces) =>
        extendFontLibrary(fonts, Array.from(faces.values())),
      ),
    ),
  ),
);

type ToolsHandlers = RpcGroup.HandlersFrom<RpcGroup.Rpcs<typeof ToolsServerRpcs>>;
type RasterPriority = "visible" | "search" | "thumbnail";
type RasterTicket = {
  readonly priority: number;
  readonly ready: Deferred.Deferred<void>;
  readonly done: Deferred.Deferred<void>;
};

const rasterPriority: Record<RasterPriority, number> = { visible: 0, search: 1, thumbnail: 2 };

const toolsHandlers = Effect.gen(function* () {
  const documents = yield* Documents;
  const pdf = yield* PdfEngine;
  const verification = yield* PdfVerification;
  const validation = yield* DocumentValidation;
  const resolveStamp = yield* StampResolver;
  const signatures = yield* PdfSignatures;
  const tools = yield* PdfTools;
  const parsers = yield* ParsersLoader;
  const registered = yield* RegisteredFonts;
  const renderPage = yield* PageRenderer;
  const parser =
    <I, A>(run: (service: Parsers["Service"], input: I) => Effect.Effect<A, ParsersError>) =>
    (input: I) =>
      Effect.flatMap(parsers, (service) => run(service, input));
  const keepRevision = <E, R>(create: Effect.Effect<RevisionRef, E, R>, input?: Handle) =>
    releaseOnInterrupt(create, releaseCreated(documents, input));
  const keepResult = <A extends { readonly revision: RevisionRef }, E, R>(
    create: Effect.Effect<A, E, R>,
    input: Handle,
  ) => releaseOnInterrupt(create, ({ revision }) => releaseCreated(documents, input)(revision));
  const openComposed = Effect.fn(function* (input: PdfComposeDocumentInput) {
    const faces = Array.from((yield* Ref.get(registered)).values());
    const bytes = yield* composeDocumentInput(input, faces).pipe(
      Effect.mapError(LocalError.fromCompose),
    );
    return yield* keepRevision(documents.open(bytes, { transfer: true }));
  });
  const queue = yield* TxPriorityQueue.empty(
    Order.mapInput(Order.Number, (ticket: RasterTicket) => ticket.priority),
  );
  yield* Effect.gen(function* () {
    const ticket = yield* TxPriorityQueue.take(queue);
    if (yield* Deferred.isDone(ticket.done)) return;
    yield* Deferred.succeed(ticket.ready, undefined);
    yield* Deferred.await(ticket.done);
  }).pipe(Effect.forever, Effect.forkScoped);
  const raster = <A, E>(priority: RasterPriority, work: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const ticket: RasterTicket = {
        priority: rasterPriority[priority],
        ready: yield* Deferred.make<void>(),
        done: yield* Deferred.make<void>(),
      };
      return yield* Effect.acquireUseRelease(
        TxPriorityQueue.offer(queue, ticket),
        () => Deferred.await(ticket.ready).pipe(Effect.andThen(work)),
        () =>
          Deferred.succeed(ticket.done, undefined).pipe(
            Effect.andThen(TxPriorityQueue.removeIf(queue, (queued) => queued === ticket)),
          ),
      );
    });
  return {
    PdfResolveStamp: ({ revision, options, facts }) => resolveStamp(revision, options, facts),
    PdfReadPage: (input) => raster("visible", pdf.readPage(input)),
    PdfFindText: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const { pageCount } = yield* raster("search", pdf.inspect(input.handle));
          return Stream.range(0, pageCount - 1, 8).pipe(
            Stream.mapEffect((pageIndex) =>
              raster("search", pdf.findText(input, pageIndex)).pipe(
                Effect.map((matches) => ({ pageCount, pageIndex, matches })),
              ),
            ),
          );
        }),
      ),
    PdfMerge: (input) => keepRevision(pdf.merge(input)),
    PdfRedact: (input) => keepResult(pdf.redact(input), input.revision.handle),
    PdfSanitize: (input) => keepResult(pdf.sanitize(input), input.revision.handle),
    PdfDecrypt: (input) => keepRevision(pdf.decrypt(input), input.revision.handle),
    PdfOptimizeToTarget: (input) => keepResult(pdf.optimizeToTarget(input), input.revision.handle),
    RegisterFonts: ({ fonts }) =>
      Ref.modify(registered, (current) => {
        const next = new Map(current);
        for (const font of fonts) next.set(fontKey(font), font);
        return fitsReplay(Array.from(next.values())) ? [true, next] : [false, current];
      }).pipe(
        Effect.flatMap((merged) =>
          merged
            ? Effect.void
            : Effect.fail(new LocalError({ code: "pdfComposeFailed", composeCode: "invalidFont" })),
        ),
      ),
    PdfComposeDocument: openComposed,
    PdfValidationReport: ({ report, options }) =>
      validationReportPdf(report, options).pipe(
        Effect.map((bytes) => (isDedicatedBuffer(bytes) ? bytes : new Uint8Array(bytes))),
      ),
    PdfAddRubricFields: ({ revision, fields }) =>
      keepRevision(signatures.addRubricFields(revision, fields), revision.handle),
    ParserParseCsv: parser((service, { bytes, options }) => service.parseCsv(bytes, options)),
    ParserWriteCsv: parser((service, { rows, options }) => service.writeCsv(rows, options)),
    ParserParseXlsx: parser((service, { bytes, options }) => service.parseXlsx(bytes, options)),
    ParserWriteXlsx: parser((service, { workbook }) => service.writeXlsx(workbook)),
    ParserParseDocx: parser((service, { bytes, options }) => service.parseDocx(bytes, options)),
    ParserParseRtf: parser((service, { bytes, options }) => service.parseRtf(bytes, options)),
    ParserScanXml: parser((service, { bytes, options }) => service.scanXml(bytes, options)),
    ParserZipList: parser((service, { bytes, options }) => service.zipList(bytes, options)),
    ParserZipReadEntry: parser((service, { bytes, name, options }) =>
      service.zipReadEntry(bytes, name, options),
    ),
    ParserZipCreate: parser((service, { entries, options }) => service.zipCreate(entries, options)),
    ParserExtractText: Effect.fn(function* ({ bytes, options }) {
      const service = yield* parsers;
      if (tools._tag === "Unavailable")
        return yield* new LocalError({ code: "operationUnavailable" });
      const core = yield* tools.load.pipe(Effect.mapError(LocalError.fromPdfCore("pdfReadFailed")));
      return yield* extractTextWithPdf(bytes, options).pipe(
        Effect.provideService(Parsers, service),
        Effect.provideService(PdfCore, core),
      );
    }),
    PdfRenderPage: (input) => raster(input.priority ?? "visible", renderPage(input)),
    PdfVerify: ({ revision, options }) => verification.verify(revision, options),
    PdfCompare: ({ sent, returned, options }) => verification.compare(sent, returned, options),
    PdfValidate: ({ revision, options }) => validation.validate(revision, options),
    PdfOptimize: ({ revision, options }) =>
      keepResult(pdf.optimize(revision, options), revision.handle),
    PdfTransform: ({ revision, steps, options }) =>
      keepResult(pdf.transform(revision, steps, options), revision.handle),
    PdfSplit: ({ revision, plan, options }) =>
      releaseOnInterrupt(pdf.split(revision, plan, options), ({ revisions }) =>
        Effect.forEach(revisions, releaseCreated(documents, revision.handle), { discard: true }),
      ),
    ZipExtract: ({ bytes, limits }) => pdf.extractZip(bytes, limits),
  } satisfies ToolsHandlers;
});

export const toolsHandlersLayer = ToolsServerRpcs.toLayer(toolsHandlers);
