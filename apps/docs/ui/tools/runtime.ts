import { localClientLayer } from "@signature-kit/browser/client";
import type { LocalClient } from "@signature-kit/browser/client";
import { LocalError } from "@signature-kit/engine/rpc";
import type { RevisionRef } from "@signature-kit/engine/rpc";
import { Context, Effect, HashMap, Layer, Option, Ref, Schema } from "effect";
import { fileBytes } from "../tool-client";

export const EngineState = Schema.Literals(["starting", "ready", "failed"]);
export type EngineState = typeof EngineState.Type;

export const ToolState = Schema.Literals(["idle", "working", "done", "failed"]);
export type ToolState = typeof ToolState.Type;

export const toolClientLayer = localClientLayer(
  () => new Worker(new URL("../compose-worker.ts", import.meta.url), { type: "module" }),
);

export class ObjectUrls extends Context.Service<
  ObjectUrls,
  {
    readonly make: (blob: Blob) => Effect.Effect<string>;
    readonly revoke: (urls: ReadonlyArray<string>) => Effect.Effect<void>;
  }
>()("docs/ObjectUrls") {
  static readonly layer = Layer.effect(
    ObjectUrls,
    Effect.gen(function* () {
      const live = yield* Ref.make<ReadonlySet<string>>(new Set());
      yield* Effect.addFinalizer(() =>
        Ref.get(live).pipe(
          Effect.flatMap((urls) =>
            Effect.sync(() => urls.forEach((url) => URL.revokeObjectURL(url))),
          ),
        ),
      );
      return {
        make: (blob) =>
          Effect.sync(() => URL.createObjectURL(blob)).pipe(
            Effect.tap((url) => Ref.update(live, (urls) => new Set([...urls, url]))),
          ),
        revoke: (urls) =>
          Effect.sync(() => urls.forEach((url) => URL.revokeObjectURL(url))).pipe(
            Effect.andThen(
              Ref.update(
                live,
                (current) => new Set([...current].filter((url) => !urls.includes(url))),
              ),
            ),
          ),
      };
    }),
  );
}

export class ChosenFiles extends Context.Service<
  ChosenFiles,
  {
    readonly put: (slot: string, file: File) => Effect.Effect<void>;
    readonly get: (slot: string) => Effect.Effect<Option.Option<File>>;
    readonly drop: (slot: string) => Effect.Effect<void>;
  }
>()("docs/ChosenFiles") {
  static readonly layer = Layer.effect(
    ChosenFiles,
    Effect.gen(function* () {
      const files = yield* Ref.make(HashMap.empty<string, File>());
      return {
        put: (slot, file) => Ref.update(files, HashMap.set(slot, file)),
        get: (slot) => Ref.get(files).pipe(Effect.map(HashMap.get(slot))),
        drop: (slot) => Ref.update(files, HashMap.remove(slot)),
      };
    }),
  );
}

export const toolLayers = [toolClientLayer, ObjectUrls.layer, ChosenFiles.layer];

export const withDocument = <A, E, R>(
  client: LocalClient["Service"],
  file: File,
  use: (revision: RevisionRef) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    fileBytes(file).pipe(Effect.flatMap((bytes) => client.openDocument(bytes))),
    use,
    (revision) => client.releaseDocument(revision.handle).pipe(Effect.ignore),
  );

export const takeRevision = (client: LocalClient["Service"], revision: RevisionRef) =>
  Effect.acquireUseRelease(
    Effect.succeed(revision),
    (owned) => client.exportDocument(owned.handle),
    (owned) => client.releaseDocument(owned.handle).pipe(Effect.ignore),
  );

export const chosenFile = (files: ChosenFiles["Service"], slot: string) =>
  files.get(slot).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new LocalError({ code: "unknownHandle" })),
        onSome: Effect.succeed,
      }),
    ),
  );

export const isPdf = (file: File) =>
  file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");

export const baseName = (name: string) => name.replace(/\.[^.]+$/, "");

export const formatBytes = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} KB`
      : `${(bytes / (1024 * 1024)).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} MB`;

export const pdfBlob = (bytes: Uint8Array) =>
  new Blob([new Uint8Array(bytes)], { type: "application/pdf" });

export const ImageFormat = Schema.Literals(["image/jpeg", "image/png"]);
export type ImageFormat = typeof ImageFormat.Type;

export const bitmapBlob = (
  page: { readonly width: number; readonly height: number; readonly bitmap: ImageBitmap },
  type: ImageFormat,
  quality?: number,
) =>
  Effect.acquireUseRelease(
    Effect.succeed(page.bitmap),
    (bitmap) =>
      Effect.tryPromise({
        try: () => {
          const canvas = new OffscreenCanvas(page.width, page.height);
          const context = canvas.getContext("2d");
          if (context === null)
            return Promise.reject(new LocalError({ code: "canvasUnavailable" }));
          if (type === "image/jpeg") {
            context.fillStyle = "#ffffff";
            context.fillRect(0, 0, page.width, page.height);
          }
          context.drawImage(bitmap, 0, 0);
          return canvas.convertToBlob({ type, quality });
        },
        catch: () => new LocalError({ code: "canvasUnavailable" }),
      }),
    (bitmap) => Effect.sync(() => bitmap.close()),
  );
