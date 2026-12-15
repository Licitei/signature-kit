import { LocalError, type RevisionRef } from "@signature-kit/engine/rpc";
import { Duration, Effect, Option, RcMap, Ref, Schema, Scope } from "effect";
import { LocalClient } from "./client.js";
import { paintWith, releaseQuietly } from "./page-paint.js";

export type Thumbnail = {
  readonly url: string;
  readonly width: number;
  readonly height: number;
};
type Resident = { readonly key: string; readonly token: symbol; readonly size: number };
type Source = { readonly id: number; readonly bytes: Uint8Array | Blob };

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

const renderWith = (
  client: LocalClient["Service"],
  canvas: HTMLCanvasElement,
  revision: RevisionRef,
  pageIndex: number,
  scale: number,
) =>
  Effect.gen(function* () {
    const { width, height } = yield* paintWith(client, canvas, {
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

export const renderThumbnail = (
  canvas: HTMLCanvasElement,
  revision: RevisionRef,
  pageIndex: number,
  scale: number,
) => LocalClient.use((client) => renderWith(client, canvas, revision, pageIndex, scale));

const ThumbnailSettingsSchema = Schema.Struct({
  maxBytes: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type ThumbnailSettings = {
  readonly source?: Uint8Array | Blob;
  readonly maxBytes?: number;
};
const ThumbnailOptionsSchema = Schema.Struct({
  scale: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
});
export type ThumbnailOptions = typeof ThumbnailOptionsSchema.Type;
export type ThumbnailCache = {
  readonly acquire: (
    pageIndex: number,
    options?: ThumbnailOptions,
  ) => Effect.Effect<Thumbnail, LocalError, Scope.Scope>;
  readonly acquireFor: (
    key: string,
    source: Uint8Array | Blob,
    pageIndex: number,
    options?: ThumbnailOptions,
  ) => Effect.Effect<Thumbnail, LocalError, Scope.Scope>;
  readonly releaseSource: (key: string) => Effect.Effect<void>;
};

const isStale = (error: LocalError) => error.code === "staleHandle";
const thumbnailKey = (id: number, pageIndex: number, scale: number) =>
  id + ":" + pageIndex + ":" + scale;

export const createThumbnailCache = Effect.fnUntraced(function* (settings: ThumbnailSettings = {}) {
  const client = yield* LocalClient;
  const { maxBytes = 16 * 1024 * 1024 } = yield* Schema.decodeUnknownEffect(
    ThumbnailSettingsSchema,
  )({ maxBytes: settings.maxBytes }).pipe(Effect.orDie);
  const primary = Symbol();
  const sources = yield* Ref.make<ReadonlyMap<string | symbol, Source>>(new Map());
  const generation = yield* Ref.make(0);
  const resident = yield* Ref.make<ReadonlyArray<Resident>>([]);
  const closed = yield* Ref.make(false);
  const store = yield* Scope.make();
  const sourceBytes = (id: number) =>
    Effect.map(Ref.get(sources), (current) =>
      Option.fromNullishOr(Array.from(current.values()).find((source) => source.id === id)),
    );
  const documents = yield* RcMap.make({
    lookup: (id: number) =>
      Effect.gen(function* () {
        const source = yield* sourceBytes(id);
        if (Option.isNone(source)) return yield* new LocalError({ code: "staleHandle" });
        return yield* Effect.acquireRelease(
          client.openDocument(source.value.bytes, { transfer: false }),
          (revision) => releaseQuietly(client, revision),
        );
      }),
    idleTimeToLive: Duration.infinity,
  }).pipe(Scope.provide(store));
  const document = (id: number) =>
    RcMap.get(documents, id).pipe(Effect.tapError(() => RcMap.invalidate(documents, id)));
  const renderOnce = (id: number, pageIndex: number, scale: number) =>
    Effect.scoped(
      Effect.flatMap(document(id), (revision) =>
        renderWith(client, globalThis.document.createElement("canvas"), revision, pageIndex, scale),
      ),
    );
  const thumbnails = yield* RcMap.make({
    lookup: (key: string) =>
      Effect.gen(function* () {
        const [id = 0, pageIndex = 0, scale = 0] = key.split(":").map(Number);
        const image = yield* Effect.acquireRelease(
          renderOnce(id, pageIndex, scale).pipe(
            Effect.catchIf(isStale, () =>
              Effect.andThen(RcMap.invalidate(documents, id), renderOnce(id, pageIndex, scale)),
            ),
          ),
          ({ url }) => Effect.sync(() => URL.revokeObjectURL(url)),
        );
        const token = Symbol();
        yield* Effect.acquireRelease(
          Ref.update(resident, (entries) => [...entries, { key, token, size: image.size }]),
          () => Ref.update(resident, (entries) => entries.filter((entry) => entry.token !== token)),
        );
        yield* Effect.forkIn(evict, store);
        return { url: image.url, width: image.width, height: image.height } satisfies Thumbnail;
      }),
    idleTimeToLive: Duration.infinity,
  }).pipe(Scope.provide(store));
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Ref.set(closed, true);
      yield* Ref.set(sources, new Map());
      yield* Ref.set(resident, []);
      yield* Effect.forEach(
        yield* RcMap.keys(thumbnails),
        (key) => RcMap.invalidate(thumbnails, key),
        {
          discard: true,
        },
      );
      yield* Effect.forEach(yield* RcMap.keys(documents), (id) => RcMap.invalidate(documents, id), {
        discard: true,
      });
    }),
  );
  const evict: Effect.Effect<void> = Effect.gen(function* () {
    const entries = yield* Ref.get(resident);
    const [oldest] = entries;
    if (oldest === undefined || entries.reduce((total, { size }) => total + size, 0) <= maxBytes)
      return;
    yield* Ref.update(resident, (current) => current.filter(({ token }) => token !== oldest.token));
    yield* RcMap.invalidate(thumbnails, oldest.key);
    return yield* evict;
  });
  const touch = (key: string) =>
    Ref.update(resident, (entries) => [
      ...entries.filter((entry) => entry.key !== key),
      ...entries.filter((entry) => entry.key === key),
    ]);
  const releaseSource = (name: string | symbol) =>
    Effect.gen(function* () {
      const source = (yield* Ref.get(sources)).get(name);
      if (source === undefined) return;
      yield* Ref.update(sources, (current) => {
        const next = new Map(current);
        next.delete(name);
        return next;
      });
      const prefix = source.id + ":";
      const keys = Array.from(yield* RcMap.keys(thumbnails)).filter((key) =>
        key.startsWith(prefix),
      );
      yield* Ref.update(resident, (entries) =>
        entries.filter(({ key }) => !key.startsWith(prefix)),
      );
      yield* Effect.forEach(keys, (key) => RcMap.invalidate(thumbnails, key), { discard: true });
      yield* RcMap.invalidate(documents, source.id);
    });
  const lease = (
    name: string | symbol,
    bytes: Uint8Array | Blob,
    pageIndex: number,
    options: ThumbnailOptions,
  ) =>
    Effect.gen(function* () {
      if (yield* Ref.get(closed)) return yield* new LocalError({ code: "runtimeClosed" });
      const { scale = 0.25 } = yield* Schema.decodeUnknownEffect(ThumbnailOptionsSchema)(
        options,
      ).pipe(Effect.orDie);
      const existing = (yield* Ref.get(sources)).get(name);
      if (existing !== undefined && existing.bytes !== bytes) yield* releaseSource(name);
      const source =
        existing?.bytes === bytes
          ? existing
          : { id: yield* Ref.getAndUpdate(generation, (id) => id + 1), bytes };
      yield* Ref.update(sources, (current) => new Map(current).set(name, source));
      const key = thumbnailKey(source.id, pageIndex, scale);
      const thumbnail = yield* RcMap.get(thumbnails, key).pipe(
        Effect.tapError(() => RcMap.invalidate(thumbnails, key)),
      );
      if (yield* Ref.get(closed)) {
        yield* RcMap.invalidate(thumbnails, key);
        return thumbnail;
      }
      yield* touch(key);
      yield* evict;
      return thumbnail;
    });
  return {
    acquire: (pageIndex, options = {}) =>
      settings.source === undefined
        ? Effect.fail(new LocalError({ code: "operationUnavailable" }))
        : lease(primary, settings.source, pageIndex, options),
    acquireFor: (key, bytes, pageIndex, options = {}) => lease(key, bytes, pageIndex, options),
    releaseSource,
  } satisfies ThumbnailCache;
});
