import { LocalError, type RevisionRef } from "@signature-kit/engine/rpc";
import { Data, Duration, Effect, Equal, Exit, Option, RcMap, Ref, Schema, Scope } from "effect";
import { LocalClient } from "./client.js";
import { paintWith, releaseQuietly } from "./page-paint.js";

export type Thumbnail = {
  readonly url: string;
  readonly width: number;
  readonly height: number;
};
class ThumbnailKey extends Data.Class<{
  readonly id: number;
  readonly pageIndex: number;
  readonly scale: number;
}> {}
type Resident = { readonly key: ThumbnailKey; readonly token: symbol; readonly size: number };
type Source = { readonly id: number; readonly bytes: Uint8Array | Blob };
type Sources = { readonly next: number; readonly entries: ReadonlyMap<string | symbol, Source> };
type Admission = {
  readonly closed: boolean;
  readonly drained: boolean;
  readonly leases: number;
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

const renderWith = Effect.fnUntraced(
  function* (
    client: LocalClient["Service"],
    canvas: HTMLCanvasElement,
    revision: RevisionRef,
    pageIndex: number,
    scale: number,
  ) {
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
  },
  (effect, _client, canvas) =>
    Effect.ensuring(
      effect,
      Effect.sync(() => {
        canvas.width = canvas.height = 0;
      }),
    ),
);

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

export const createThumbnailCache = Effect.fnUntraced(function* (settings: ThumbnailSettings = {}) {
  const client = yield* LocalClient;
  const { maxBytes = 16 * 1024 * 1024 } = yield* Schema.decodeUnknownEffect(
    ThumbnailSettingsSchema,
  )({ maxBytes: settings.maxBytes }).pipe(Effect.orDie);
  const primary = Symbol();
  const sources = yield* Ref.make<Sources>({ next: 0, entries: new Map() });
  const resident = yield* Ref.make<ReadonlyArray<Resident>>([]);
  const admission = yield* Ref.make<Admission>({ closed: false, drained: false, leases: 0 });
  const store = yield* Scope.make();
  const closeStore = (idle: boolean) =>
    idle
      ? Effect.andThen(
          Effect.andThen(
            Ref.update(sources, ({ next }) => ({ next, entries: new Map() })),
            Ref.set(resident, []),
          ),
          Scope.close(store, Exit.void),
        )
      : Effect.void;
  const admit = Effect.acquireRelease(
    Ref.modify(admission, (current): [boolean, Admission] =>
      current.closed ? [false, current] : [true, { ...current, leases: current.leases + 1 }],
    ),
    (admitted) =>
      admitted
        ? Effect.flatMap(
            Ref.modify(admission, (current): [boolean, Admission] => {
              const next = { ...current, leases: current.leases - 1 };
              return [next.drained && next.leases === 0, next];
            }),
            closeStore,
          )
        : Effect.void,
  );
  const sourceBytes = (id: number) =>
    Effect.map(Ref.get(sources), ({ entries }) =>
      Option.fromNullishOr(Array.from(entries.values()).find((source) => source.id === id)),
    );
  const documents = yield* RcMap.make({
    lookup: Effect.fnUntraced(function* (id: number) {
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
  const renderOnce = ({ id, pageIndex, scale }: ThumbnailKey) =>
    Effect.scoped(
      Effect.flatMap(document(id), (revision) =>
        renderWith(client, globalThis.document.createElement("canvas"), revision, pageIndex, scale),
      ),
    );
  const thumbnails = yield* RcMap.make({
    lookup: Effect.fnUntraced(function* (key: ThumbnailKey) {
      const image = yield* Effect.acquireRelease(
        renderOnce(key).pipe(
          Effect.catchIf(isStale, () =>
            Effect.andThen(RcMap.invalidate(documents, key.id), renderOnce(key)),
          ),
        ),
        ({ url }) => Effect.sync(() => URL.revokeObjectURL(url)),
      );
      const token = Symbol();
      yield* Effect.acquireRelease(
        Ref.update(resident, (entries) => [...entries, { key, token, size: image.size }]),
        () => Ref.update(resident, (entries) => entries.filter((entry) => entry.token !== token)),
      );
      yield* Effect.forkScoped(evict);
      return { url: image.url, width: image.width, height: image.height } satisfies Thumbnail;
    }),
    idleTimeToLive: Duration.infinity,
  }).pipe(Scope.provide(store));
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Ref.update(admission, (current) => ({ ...current, closed: true }));
      yield* Effect.forEach(
        yield* RcMap.keys(thumbnails),
        (key) => RcMap.invalidate(thumbnails, key),
        { discard: true },
      );
      yield* Effect.forEach(yield* RcMap.keys(documents), (id) => RcMap.invalidate(documents, id), {
        discard: true,
      });
      yield* Effect.flatMap(
        Ref.modify(admission, (current): [boolean, Admission] => [
          current.leases === 0,
          { ...current, drained: true },
        ]),
        closeStore,
      );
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
  const touch = (key: ThumbnailKey) =>
    Ref.update(resident, (entries) => [
      ...entries.filter((entry) => !Equal.equals(entry.key, key)),
      ...entries.filter((entry) => Equal.equals(entry.key, key)),
    ]);
  const drop = Effect.fnUntraced(function* (source: Source | undefined) {
    if (source === undefined || (yield* Ref.get(admission)).drained) return;
    const keys = Array.from(yield* RcMap.keys(thumbnails)).filter(({ id }) => id === source.id);
    yield* Ref.update(resident, (entries) => entries.filter(({ key }) => key.id !== source.id));
    yield* Effect.forEach(keys, (key) => RcMap.invalidate(thumbnails, key), { discard: true });
    yield* RcMap.invalidate(documents, source.id);
  });
  const releaseSource = (name: string | symbol) =>
    Ref.modify(sources, ({ next, entries }): [Source | undefined, Sources] => {
      const kept = new Map(entries);
      kept.delete(name);
      return [entries.get(name), { next, entries: kept }];
    }).pipe(Effect.flatMap(drop), Effect.uninterruptible);
  const claimSource = (name: string | symbol, bytes: Uint8Array | Blob) =>
    Ref.modify(
      sources,
      (current): [{ readonly source: Source; readonly replaced?: Source }, Sources] => {
        const existing = current.entries.get(name);
        if (existing?.bytes === bytes) return [{ source: existing }, current];
        const source = { id: current.next, bytes };
        return [
          { source, ...(existing === undefined ? {} : { replaced: existing }) },
          { next: current.next + 1, entries: new Map(current.entries).set(name, source) },
        ];
      },
    ).pipe(
      Effect.tap(({ replaced }) => drop(replaced)),
      Effect.map(({ source }) => source),
      Effect.uninterruptible,
    );
  const lease = Effect.fn(function* (
    name: string | symbol,
    bytes: Uint8Array | Blob,
    pageIndex: number,
    options: ThumbnailOptions,
  ) {
    if (!(yield* admit)) return yield* new LocalError({ code: "runtimeClosed" });
    const { scale = 0.25 } = yield* Schema.decodeUnknownEffect(ThumbnailOptionsSchema)(
      options,
    ).pipe(Effect.orDie);
    const source = yield* claimSource(name, bytes);
    const key = new ThumbnailKey({ id: source.id, pageIndex, scale });
    const thumbnail = yield* RcMap.get(thumbnails, key).pipe(
      Effect.onError(() => RcMap.invalidate(thumbnails, key)),
    );
    if ((yield* Ref.get(admission)).closed) {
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
