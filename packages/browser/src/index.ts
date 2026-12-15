import {
  eventsLayer,
  type SignatureKitEvent,
  type TelemetryConfig,
} from "@signature-kit/engine/events";
import {
  LocalError,
  type A1OpenInput,
  type A1SignDocument,
  type PdfComposeDocumentInput,
} from "@signature-kit/engine/rpc";
import { Context, Effect, Layer, ManagedRuntime, Schema } from "effect";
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
  CanvasRect,
  VisibleRect,
  PdfRect,
  type Placement,
  type ViewerState,
  type ViewerSettings,
} from "./viewer.js";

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

export const createSignatureKit = (settings: SignatureKitSettings = {}) => {
  const lifecycle = channel<LifecycleEvent>();
  const telemetry = channel<SignatureKitEvent>();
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
  const runtime = ManagedRuntime.make(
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
  const resources = new Set<() => Promise<void>>();
  let disposing: Promise<void> | undefined;
  const own = <A extends AsyncDisposable & { readonly close: () => Promise<void> }>(
    create: () => A,
  ): A => {
    Schema.asserts(Schema.Undefined, disposing);
    const resource = create();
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
  const run = <A>(
    work: (client: LocalClient["Service"]) => Effect.Effect<A, LocalError>,
    signal?: AbortSignal,
  ) =>
    disposing !== undefined
      ? Promise.reject(new LocalError({ code: "runtimeClosed" }))
      : runtime.runPromise(LocalClient.use(work), { signal });
  const local: Lifecycle = { subscribe: lifecycle.subscribe };
  const sampled: Telemetry = { subscribe: telemetry.subscribe };
  return {
    signer: {
      prewarm: (signal?: AbortSignal) => run((client) => client.prewarm(), signal),
      readA1: (input: A1OpenInput, signal?: AbortSignal) =>
        run((client) => client.readA1(input), signal),
      signPdf: (input: A1OpenInput, document: A1SignDocument, signal?: AbortSignal) =>
        run((client) => client.withA1(input, (signer) => signer.signPdf(document)), signal),
    },
    documents: {
      registerFonts: (fonts: readonly RegisteredFont[], signal?: AbortSignal) =>
        run((client) => client.registerFonts(fonts), signal),
      compose: (input: PdfComposeDocumentInput, signal?: AbortSignal) =>
        run(
          (client) =>
            Effect.scoped(
              Effect.gen(function* () {
                const revision = yield* Effect.acquireRelease(
                  client.composeDocument(input),
                  ({ handle }) => client.releaseDocument(handle).pipe(Effect.orDie),
                );
                return yield* client.exportDocument(revision.handle);
              }),
            ),
          signal,
        ),
    },
    viewer: {
      create: (options: ViewerSettings) =>
        own(() => createViewerController({ ...options, runtime })),
    },
    thumbnails: {
      create: (options: ThumbnailSettings) =>
        own(() => createThumbnailCache({ ...options, runtime })),
    },
    placement: {
      create: (options: Parameters<typeof createPlacementController>[0]) =>
        own(() => createPlacementController(options)),
      createPageTransform,
      toSignatureField,
    },
    lifecycle: local,
    telemetry: sampled,
    layer: Layer.effectContext(Effect.suspend(() => runtime.contextEffect)),
    dispose,
    [Symbol.asyncDispose]: dispose,
  };
};

export class SignatureKit extends Context.Service<
  SignatureKit,
  ReturnType<typeof createSignatureKit>
>()("@signature-kit/browser/SignatureKit") {
  static layer(settings: SignatureKitSettings = {}) {
    return Layer.effect(
      SignatureKit,
      Effect.acquireDisposable(Effect.sync(() => createSignatureKit(settings))),
    );
  }
}
