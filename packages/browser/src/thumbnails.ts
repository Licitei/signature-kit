import { LocalError, type RevisionRef } from "@signature-kit/engine/rpc";
import { Effect, Exit, Schema, Scope, type ManagedRuntime } from "effect";
import { LocalClient } from "./client.js";
import { paintPage } from "./page-paint.js";

type Thumbnail = {
  readonly url: string;
  readonly width: number;
  readonly height: number;
  readonly size: number;
};
type Entry = { readonly pending: Promise<Thumbnail>; refs: number; image?: Thumbnail };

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
  readonly source: Uint8Array | Blob;
  readonly maxBytes?: number;
};
export const createThumbnailCache = ({
  runtime,
  source,
  maxBytes = 16 * 1024 * 1024,
}: ThumbnailSettings & {
  readonly runtime: Pick<ManagedRuntime.ManagedRuntime<LocalClient, LocalError>, "runPromise">;
}) => {
  Schema.asserts(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), maxBytes);
  const scope = Scope.makeUnsafe();
  const entries = new Map<string, Entry>();
  let total = 0;
  let documentRef: Promise<RevisionRef> | undefined;
  let closing: Promise<void> | undefined;
  const open = () =>
    (documentRef ??= runtime.runPromise(
      LocalClient.use((client) =>
        Effect.acquireRelease(client.openDocument(source, { transfer: false }), ({ handle }) =>
          client.releaseDocument(handle).pipe(Effect.orDie),
        ),
      ).pipe(Scope.provide(scope)),
    ));
  const evict = () => {
    for (const [key, entry] of entries) {
      if (closing === undefined && total <= maxBytes) break;
      if (entry.refs !== 0 || entry.image === undefined) continue;
      entries.delete(key);
      total -= entry.image.size;
      URL.revokeObjectURL(entry.image.url);
    }
  };
  const acquire = async (pageIndex: number, scale = 0.25) => {
    if (closing !== undefined) return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    const key = pageIndex + "/" + scale;
    let entry = entries.get(key);
    if (entry === undefined) {
      entry = {
        refs: 0,
        pending: open().then((revision) =>
          runtime.runPromise(
            renderThumbnail(document.createElement("canvas"), revision, pageIndex, scale),
          ),
        ),
      };
    } else entries.delete(key);
    entries.set(key, entry);
    entry.refs++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.refs--;
      evict();
    };
    const image = await entry.pending.catch((error: unknown) => {
      if (entries.get(key) === entry) entries.delete(key);
      return Promise.reject(error);
    });
    if (entry.image === undefined) {
      entry.image = image;
      total += image.size;
      evict();
    }
    if (closing !== undefined) {
      release();
      return Promise.reject(new LocalError({ code: "runtimeClosed" }));
    }
    const { url, width, height } = image;
    return { url, width, height, release, [Symbol.dispose]: release };
  };
  const close = () =>
    (closing ??= (async () => {
      await Promise.allSettled(Array.from(entries.values(), (entry) => entry.pending));
      evict();
      if (documentRef !== undefined) await runtime.runPromise(Scope.close(scope, Exit.void));
    })());
  return { acquire, close, [Symbol.asyncDispose]: close };
};
