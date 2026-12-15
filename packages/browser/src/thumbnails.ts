import { LocalError, type RevisionRef } from "@signature-kit/engine/rpc";
import { Cause, Effect, Exit, Schema, Scope, type ManagedRuntime } from "effect";
import { LocalClient } from "./client.js";
import { paintPage } from "./page-paint.js";

type Thumbnail = {
  readonly url: string;
  readonly width: number;
  readonly height: number;
  readonly size: number;
};
type Entry = {
  readonly pending: Promise<Thumbnail>;
  readonly controller: AbortController;
  refs: number;
  image?: Thumbnail;
};

const encode = (canvas: HTMLCanvasElement, type: string) =>
  Effect.callback<Blob, LocalError>((resume) => {
    canvas.toBlob(
      (blob) =>
        resume(
          blob === null
            ? Effect.fail(new LocalError({ code: "canvasUnavailable" }))
            : Effect.succeed(blob),
        ),
      type,
    );
  });

export const renderThumbnail = (
  canvas: HTMLCanvasElement,
  revision: RevisionRef,
  pageIndex: number,
  scale: number,
) =>
  Effect.gen(function* () {
    const { width, height } = yield* paintPage(canvas, {
      handle: revision.handle,
      pageIndex,
      scale,
      priority: "thumbnail",
    });
    const blob = yield* encode(canvas, "image/webp").pipe(
      Effect.catch(() => encode(canvas, "image/png")),
    );
    return { width, height, url: URL.createObjectURL(blob), size: blob.size };
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        canvas.width = canvas.height = 0;
      }),
    ),
  );

export type ThumbnailSettings = {
  readonly source?: Uint8Array | Blob;
  readonly maxBytes?: number;
};
const ThumbnailOptionsSchema = Schema.Struct({
  scale: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  signal: Schema.optional(Schema.instanceOf(AbortSignal)),
});
export type ThumbnailOptions = typeof ThumbnailOptionsSchema.Type;
type ThumbnailRuntime = Pick<
  ManagedRuntime.ManagedRuntime<LocalClient, LocalError>,
  "runPromise" | "runPromiseExit"
>;
type Source = {
  readonly id: number;
  readonly bytes: Uint8Array | Blob;
  readonly scope: Scope.Closeable;
  revision: Promise<RevisionRef> | undefined;
  used: boolean;
};

const isStale = (error: unknown) => Schema.is(LocalError)(error) && error.code === "staleHandle";

export const createThumbnailCache = ({
  runtime,
  source,
  maxBytes = 16 * 1024 * 1024,
}: ThumbnailSettings & { readonly runtime: ThumbnailRuntime }) => {
  Schema.asserts(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), maxBytes);
  const primary = Symbol();
  const sources = new Map<string | symbol, Source>();
  const entries = new Map<string, Entry>();
  let total = 0;
  let generation = 0;
  let closing: Promise<void> | undefined;
  const closeSource = (origin: Source) =>
    origin.used
      ? runtime.runPromiseExit(Scope.close(origin.scope, Exit.void)).then(() => undefined)
      : Promise.resolve();
  const open = (origin: Source) => {
    if (origin.revision !== undefined) return origin.revision;
    origin.used = true;
    const pending = runtime.runPromise(
      LocalClient.use((client) =>
        Effect.acquireRelease(
          client.openDocument(origin.bytes, { transfer: false }),
          ({ handle }) => client.releaseDocument(handle).pipe(Effect.ignore),
        ),
      ).pipe(Scope.provide(origin.scope)),
    );
    origin.revision = pending;
    pending.catch(() => {
      if (origin.revision === pending) origin.revision = undefined;
    });
    return pending;
  };
  const render = async (
    origin: Source,
    pageIndex: number,
    scale: number,
    signal: AbortSignal,
    retry = true,
  ): Promise<Thumbnail> => {
    const opening = open(origin);
    const revision = await opening;
    const exit = await runtime.runPromiseExit(
      renderThumbnail(document.createElement("canvas"), revision, pageIndex, scale),
      { signal },
    );
    if (Exit.isSuccess(exit)) return exit.value;
    const error = Cause.squash(exit.cause);
    if (!retry || !isStale(error)) return Promise.reject(error);
    if (origin.revision === opening) origin.revision = undefined;
    return render(origin, pageIndex, scale, signal, false);
  };
  const evict = () => {
    for (const [key, entry] of entries) {
      if (closing === undefined && total <= maxBytes) break;
      if (entry.refs !== 0 || entry.image === undefined) continue;
      entries.delete(key);
      total -= entry.image.size;
      URL.revokeObjectURL(entry.image.url);
    }
  };
  const lease = async (
    name: string | symbol,
    bytes: Uint8Array | Blob,
    pageIndex: number,
    { scale = 0.25, signal }: ThumbnailOptions,
  ) => {
    if (closing !== undefined) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    let origin = sources.get(name);
    if (origin?.bytes !== bytes) {
      if (origin !== undefined) void drop(name);
      origin = {
        id: generation++,
        bytes,
        scope: Scope.makeUnsafe(),
        revision: undefined,
        used: false,
      };
      sources.set(name, origin);
    }
    const key = origin.id + "/" + pageIndex + "/" + scale;
    let entry = entries.get(key);
    if (entry === undefined) {
      const controller = new AbortController();
      const created: Entry = {
        refs: 0,
        controller,
        pending: render(origin, pageIndex, scale, controller.signal).then((image) => {
          created.image = image;
          total += image.size;
          evict();
          return image;
        }),
      };
      created.pending.catch(() => {
        if (entries.get(key) === created) entries.delete(key);
      });
      entry = created;
    } else entries.delete(key);
    entries.set(key, entry);
    const current = entry;
    current.refs++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      current.refs--;
      if (current.refs === 0 && current.image === undefined) {
        current.controller.abort();
        if (entries.get(key) === current) entries.delete(key);
      }
      evict();
    };
    const image = await new Promise<Thumbnail>((resolve, reject) => {
      const abort = () => {
        release();
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", abort, { once: true });
      void current.pending
        .then(resolve, reject)
        .finally(() => signal?.removeEventListener("abort", abort));
    });
    if (closing !== undefined) {
      release();
      return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    }
    const { url, width, height } = image;
    return { url, width, height, release, [Symbol.dispose]: release };
  };
  const drop = async (name: string | symbol) => {
    const origin = sources.get(name);
    if (origin === undefined) return;
    sources.delete(name);
    const prefix = origin.id + "/";
    const owned = Array.from(entries).filter(([key]) => key.startsWith(prefix));
    for (const [key, entry] of owned) {
      if (entry.refs !== 0 || entry.image === undefined) continue;
      entries.delete(key);
      total -= entry.image.size;
      URL.revokeObjectURL(entry.image.url);
    }
    await Promise.allSettled(owned.map(([, entry]) => entry.pending));
    await closeSource(origin);
  };
  const acquire = (pageIndex: number, scale = 0.25) =>
    source === undefined
      ? Promise.reject(new LocalError({ code: "operationUnavailable" }))
      : lease(primary, source, pageIndex, { scale });
  const acquireFor = (
    key: string,
    bytes: Uint8Array | Blob,
    pageIndex: number,
    options: ThumbnailOptions = {},
  ) => lease(key, bytes, pageIndex, options);
  const close = () =>
    (closing ??= (async () => {
      await Promise.allSettled(Array.from(entries.values(), (entry) => entry.pending));
      evict();
      await Promise.all(Array.from(sources.values(), closeSource));
      sources.clear();
    })());
  return {
    acquire,
    acquireFor,
    releaseSource: (key: string) => drop(key),
    close,
    [Symbol.asyncDispose]: close,
  };
};
