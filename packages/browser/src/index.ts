import {
  eventsLayer,
  type SignatureKitEvent,
  type TelemetryConfig,
} from "@signature-kit/engine/events";
import type {
  A1OpenInput,
  A1SignDocument,
  LocalError,
  PdfComposeDocumentInput,
  PdfReceipt,
} from "@signature-kit/engine/rpc";
import { Context, Effect, Layer, type Scope } from "effect";
import {
  LocalClient,
  localClientLayer,
  type LifecycleEvent,
  type LocalClientOptions,
  type WorkerFactories,
} from "./client.js";
import type { RegisteredFont } from "./font-rpc.js";
import { releaseQuietly } from "./page-paint.js";
import { PageMounts } from "./viewer.js";

export { createAnonymousPostHogSink } from "./telemetry.js";
export { LocalClient, type LifecycleEvent };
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
export type Lifecycle = {
  readonly subscribe: (
    listener: (event: LifecycleEvent) => void,
  ) => Effect.Effect<void, never, Scope.Scope>;
};
export type Telemetry = {
  readonly subscribe: (
    listener: (event: SignatureKitEvent) => void,
  ) => Effect.Effect<void, never, Scope.Scope>;
};
export type SignatureKitSettings = LocalClientOptions & {
  readonly workers?: WorkerFactories | (() => Worker);
  readonly telemetry?: Omit<TelemetryConfig, "onEvent"> & Partial<Pick<TelemetryConfig, "onEvent">>;
};

const scopedChannel = <A>() =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listeners = new Set<(event: A) => void>();
      return {
        subscribe: (listener: (event: A) => void) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              listeners.add(listener);
            }),
            () =>
              Effect.sync(() => {
                listeners.delete(listener);
              }),
          ),
        emit: (event: A) => {
          for (const listener of listeners) listener(event);
        },
        clear: () => listeners.clear(),
      };
    }),
    ({ clear }) => Effect.sync(clear),
  );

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
    readonly lifecycle: Lifecycle;
    readonly telemetry: Telemetry;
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
      onLifecycle,
      telemetry: config,
      ...options
    } = settings;
    return Layer.unwrap(
      Effect.gen(function* () {
        const lifecycle = yield* scopedChannel<LifecycleEvent>();
        const telemetry = yield* scopedChannel<SignatureKitEvent>();
        if (onLifecycle !== undefined) yield* lifecycle.subscribe(onLifecycle);
        const clientLayer = Layer.mergeAll(
          localClientLayer(workers, { ...options, onLifecycle: lifecycle.emit }),
          PageMounts.layer,
          eventsLayer({
            ...config,
            onEvent: (event) => {
              if (event.type.startsWith("worker.")) return;
              telemetry.emit(event);
              return config?.onEvent?.(event);
            },
          }),
        );
        const make = Effect.map(Effect.service(LocalClient), (client) =>
          SignatureKit.of({
            signer: {
              prewarm: client.prewarm,
              readA1: client.readA1,
              signPdf: (input, document) =>
                client.withA1(input, (signer) => signer.signPdf(document)),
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
            lifecycle: { subscribe: lifecycle.subscribe },
            telemetry: { subscribe: telemetry.subscribe },
          }),
        );
        return Layer.effect(SignatureKit, make).pipe(Layer.provideMerge(clientLayer));
      }),
    );
  }
}
