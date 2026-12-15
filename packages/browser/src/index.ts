import {
  eventsLayer,
  type SignatureKitEvent,
  type TelemetryConfig,
} from "@signature-kit/engine/events";
import {
  LocalError,
  type A1Details,
  type A1OpenInput,
  type A1SignDocument,
  type PdfComposeDocumentInput,
  type PdfReceipt,
} from "@signature-kit/engine/rpc";
import { Context, Effect, Layer, ManagedRuntime } from "effect";
import {
  LocalClient,
  localClientLayer,
  type LifecycleEvent,
  type LocalClientOptions,
  type WorkerFactories,
} from "./client.js";
import { createViewerController, type ViewerSettings } from "./viewer.js";
import { createThumbnailCache, type ThumbnailSettings } from "./thumbnails.js";
import {
  createPlacementController,
  createPageTransform,
  toSignatureField,
  toVisibleRect,
} from "./placement-controller.js";
import type { RegisteredFont } from "./font-rpc.js";

export { createAnonymousPostHogSink } from "./telemetry.js";
export { LocalClient, type LifecycleEvent };
export type { RegisteredFont, SignatureKitEvent };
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
export type { ThumbnailOptions } from "./thumbnails.js";
export type Lifecycle = {
  readonly subscribe: (listener: (event: LifecycleEvent) => void) => () => void;
};
export type Telemetry = {
  readonly subscribe: (listener: (event: SignatureKitEvent) => void) => () => void;
};
export type SignatureKitSettings = LocalClientOptions & {
  readonly workers?: WorkerFactories | (() => Worker);
  readonly telemetry?: Omit<TelemetryConfig, "onEvent"> & Partial<Pick<TelemetryConfig, "onEvent">>;
};

const channel = <A>() => {
  const listeners = new Set<(event: A) => void>();
  return {
    subscribe: (listener: (event: A) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit: (event: A) => {
      for (const listener of listeners) listener(event);
    },
    clear: () => listeners.clear(),
  };
};

type Channel<A> = ReturnType<typeof channel<A>>;

export class SignatureKit extends Context.Service<
  SignatureKit,
  {
    readonly client: LocalClient["Service"];
    readonly signer: {
      readonly prewarm: () => Effect.Effect<void, LocalError>;
      readonly readA1: (input: A1OpenInput) => Effect.Effect<A1Details, LocalError>;
      readonly signPdf: (
        input: A1OpenInput,
        document: A1SignDocument,
      ) => Effect.Effect<
        { readonly pdf: Uint8Array<ArrayBuffer>; readonly receipt: PdfReceipt },
        LocalError
      >;
    };
    readonly documents: {
      readonly registerFonts: (fonts: readonly RegisteredFont[]) => Effect.Effect<void, LocalError>;
      readonly compose: (
        input: PdfComposeDocumentInput,
      ) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
    };
    readonly lifecycle: Lifecycle;
    readonly telemetry: Telemetry;
  }
>()("@signature-kit/browser/SignatureKit") {
  static layer(settings: SignatureKitSettings = {}) {
    return Layer.unwrap(
      Effect.sync(() =>
        kitLayer(settings, channel<LifecycleEvent>(), channel<SignatureKitEvent>()),
      ),
    );
  }
}

const kitLayer = (
  settings: SignatureKitSettings,
  lifecycle: Channel<LifecycleEvent>,
  telemetry: Channel<SignatureKitEvent>,
) => {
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
  if (onLifecycle !== undefined) lifecycle.subscribe(onLifecycle);
  return Layer.effectContext(
    Effect.gen(function* () {
      const context = yield* Layer.build(
        Layer.merge(
          localClientLayer(workers, { ...options, onLifecycle: lifecycle.emit }),
          eventsLayer({
            ...config,
            onEvent: (event) => {
              if (event.type.startsWith("worker.")) return;
              telemetry.emit(event);
              return config?.onEvent?.(event);
            },
          }),
        ),
      );
      const client = Context.get(context, LocalClient);
      const service = SignatureKit.of({
        client,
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
                  ({ handle }) => client.releaseDocument(handle).pipe(Effect.ignore),
                );
                return yield* client.exportDocument(revision.handle);
              }),
            ),
        },
        lifecycle: { subscribe: lifecycle.subscribe },
        telemetry: { subscribe: telemetry.subscribe },
      });
      return Context.add(context, SignatureKit, service);
    }),
  );
};

export const createSignatureKit = (settings: SignatureKitSettings = {}) => {
  const lifecycle = channel<LifecycleEvent>();
  const telemetry = channel<SignatureKitEvent>();
  const runtime = ManagedRuntime.make(kitLayer(settings, lifecycle, telemetry));
  const resources = new Set<() => Promise<void>>();
  let disposing: Promise<void> | undefined;
  const own = <A extends AsyncDisposable & { readonly close: () => Promise<void> }>(
    create: () => A,
  ): A => {
    const resource = create();
    if (disposing !== undefined) {
      void resource.close();
      return resource;
    }
    let closing: Promise<void> | undefined;
    const close = () =>
      (closing ??= resource.close().finally(() => {
        resources.delete(close);
      }));
    resources.add(close);
    return { ...resource, close, [Symbol.asyncDispose]: close };
  };
  const dispose = () =>
    (disposing ??= Promise.allSettled(Array.from(resources, (close) => close())).then(
      async (results) => {
        await runtime.dispose();
        lifecycle.clear();
        telemetry.clear();
        const failure = results.find((result) => result.status === "rejected");
        if (failure !== undefined) return Promise.reject(failure.reason);
      },
    ));
  const runPromise = <A, E>(
    effect: Effect.Effect<A, E, ManagedRuntime.ManagedRuntime.Services<typeof runtime>>,
    options?: { readonly signal?: AbortSignal },
  ) =>
    disposing !== undefined
      ? Promise.reject(new LocalError({ code: "runtimeClosed" }))
      : runtime.runPromise(effect, options);
  const kit = <A>(
    work: (service: SignatureKit["Service"]) => Effect.Effect<A, LocalError>,
    signal?: AbortSignal,
  ) => runPromise(SignatureKit.use(work), signal === undefined ? undefined : { signal });
  return {
    runtime,
    runPromise,
    signer: {
      prewarm: (signal?: AbortSignal) => kit(({ signer }) => signer.prewarm(), signal),
      readA1: (input: A1OpenInput, signal?: AbortSignal) =>
        kit(({ signer }) => signer.readA1(input), signal),
      signPdf: (input: A1OpenInput, document: A1SignDocument, signal?: AbortSignal) =>
        kit(({ signer }) => signer.signPdf(input, document), signal),
    },
    documents: {
      registerFonts: (fonts: readonly RegisteredFont[], signal?: AbortSignal) =>
        kit(({ documents }) => documents.registerFonts(fonts), signal),
      compose: (input: PdfComposeDocumentInput, signal?: AbortSignal) =>
        kit(({ documents }) => documents.compose(input), signal),
    },
    viewer: {
      create: (options: ViewerSettings) =>
        own(() => createViewerController({ ...options, runtime })),
    },
    thumbnails: {
      create: (options: ThumbnailSettings = {}) =>
        own(() => createThumbnailCache({ ...options, runtime })),
    },
    placement: {
      create: (options: Parameters<typeof createPlacementController>[0]) =>
        own(() => createPlacementController(options)),
      createPageTransform,
      toSignatureField,
      toVisibleRect,
    },
    lifecycle: { subscribe: lifecycle.subscribe } satisfies Lifecycle,
    telemetry: { subscribe: telemetry.subscribe } satisfies Telemetry,
    layer: Layer.effectContext(Effect.suspend(() => runtime.contextEffect)),
    dispose,
    [Symbol.asyncDispose]: dispose,
  };
};
