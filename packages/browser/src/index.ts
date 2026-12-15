import {
  eventsLayer,
  SignatureKitEvents,
  type SignatureKitEvent,
  type SignatureKitEventsService,
  type TelemetryConfig,
} from "@signature-kit/engine/events";
import type {
  A1OpenInput,
  A1SignDocument,
  LocalError,
  PdfComposeDocumentInput,
  PdfReceipt,
} from "@signature-kit/engine/rpc";
import { Context, Effect, Layer, Stream } from "effect";
import {
  LocalClient,
  localClientLayer,
  type LocalClientOptions,
  type WorkerFactories,
} from "./client.js";
import {
  Lifecycle,
  lifecycleLayer,
  type LifecycleEvent,
  type LifecycleService,
} from "./lifecycle.js";
import type { RegisteredFont } from "./font-rpc.js";
import { releaseQuietly } from "./page-paint.js";
import { PageMounts } from "./viewer.js";

export { LocalClient, Lifecycle, lifecycleLayer, type LifecycleEvent };
export { ObservabilityConfigSchema, type ObservabilityConfig } from "@signature-kit/engine/rpc";
export type { RegisteredFont, SignatureKitEvent };
export type { Viewer } from "./viewer.js";
export type { PlacementController } from "./placement-controller.js";
export type { Thumbnail, ThumbnailCache } from "./thumbnails.js";
export {
  createViewerController,
  openViewer,
  createThumbnailCache,
  createPlacementController,
  createPageTransform,
  toSignatureField,
  toVisibleRect,
  CanvasRect,
  VisibleRect,
  PdfRect,
  type Placement,
  type ViewerState,
  type ViewerSettings,
} from "./viewer.js";

export type { VisibleRectField } from "./placement-controller.js";
export type { ThumbnailOptions, ThumbnailSettings } from "./thumbnails.js";
export type SignatureKitSettings = LocalClientOptions & {
  readonly workers?: WorkerFactories | (() => Worker);
  readonly telemetry?: TelemetryConfig;
};

const product = (stream: Stream.Stream<SignatureKitEvent>) =>
  Stream.filter(stream, (event) => !event.type.startsWith("worker."));

type Client = LocalClient["Service"];
export type Parsers = Pick<
  Client,
  | "parseCsv"
  | "writeCsv"
  | "parseXlsx"
  | "writeXlsx"
  | "parseDocx"
  | "parseRtf"
  | "scanXml"
  | "zipList"
  | "zipReadEntry"
  | "zipCreate"
  | "zipExtract"
  | "extractText"
>;

type Signer = {
  readonly prewarm: Client["prewarm"];
  readonly readA1: Client["readA1"];
  readonly signPdf: (
    input: A1OpenInput,
    document: A1SignDocument,
  ) => Effect.Effect<
    { readonly pdf: Uint8Array<ArrayBuffer>; readonly receipt: PdfReceipt },
    LocalError
  >;
};
type Documents = {
  readonly registerFonts: Client["registerFonts"];
  readonly compose: (
    input: PdfComposeDocumentInput,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
  readonly open: Client["openDocument"];
  readonly inspect: Client["inspectPdf"];
  readonly fit: Client["fitPdf"];
  readonly release: Client["releaseDocument"];
};

export class SignatureKit extends Context.Service<
  SignatureKit,
  {
    readonly signer: Signer;
    readonly documents: Documents;
    readonly parsers: Parsers;
    readonly lifecycle: Pick<LifecycleService, "changes" | "subscribe">;
    readonly telemetry: Pick<SignatureKitEventsService, "events" | "subscribe">;
  }
>()("@signature-kit/browser/SignatureKit") {
  static layer(settings: SignatureKitSettings = {}) {
    const {
      workers = {
        createToolsWorker: () =>
          new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
        createSignerWorker: () =>
          new Worker(new URL("./signing-worker.js", import.meta.url), { type: "module" }),
      },
      telemetry: config,
      ...options
    } = settings;
    const clientLayer = Layer.mergeAll(
      localClientLayer(workers, options).pipe(
        Layer.provideMerge(Layer.merge(lifecycleLayer, eventsLayer(config))),
      ),
      PageMounts.layer,
    );
    const make = Effect.gen(function* () {
      const client = yield* LocalClient;
      const lifecycle = yield* Lifecycle;
      const events = yield* SignatureKitEvents;
      return SignatureKit.of({
        signer: {
          prewarm: client.prewarm,
          readA1: client.readA1,
          signPdf: (input, document) => client.withA1(input, (signer) => signer.signPdf(document)),
        },
        documents: {
          registerFonts: client.registerFonts,
          compose: (input) =>
            Effect.scoped(
              Effect.gen(function* () {
                const revision = yield* Effect.acquireRelease(
                  client.composeDocument(input),
                  (composed) => releaseQuietly(client, composed),
                );
                return yield* client.exportDocument(revision.handle);
              }),
            ),
          open: client.openDocument,
          inspect: client.inspectPdf,
          fit: client.fitPdf,
          release: client.releaseDocument,
        },
        parsers: {
          parseCsv: client.parseCsv,
          writeCsv: client.writeCsv,
          parseXlsx: client.parseXlsx,
          writeXlsx: client.writeXlsx,
          parseDocx: client.parseDocx,
          parseRtf: client.parseRtf,
          scanXml: client.scanXml,
          zipList: client.zipList,
          zipReadEntry: client.zipReadEntry,
          zipCreate: client.zipCreate,
          zipExtract: client.zipExtract,
          extractText: client.extractText,
        },
        lifecycle: { changes: lifecycle.changes, subscribe: lifecycle.subscribe },
        telemetry: {
          events: product(events.events),
          subscribe: Effect.map(events.subscribe, product),
        },
      });
    });
    return Layer.effect(SignatureKit, make).pipe(Layer.provideMerge(clientLayer));
  }
}
