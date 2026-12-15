import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import { paintPage } from "@signature-kit/browser/viewer";
import { LocalError } from "@signature-kit/engine/rpc";
import type { PageView } from "./state.js";
import type { Handle } from "@signature-kit/engine/rpc";
import { Context, Effect, Layer, Option, Ref } from "effect";

const createSignerWorker = () =>
  new Worker(new URL("../signing-worker.ts", import.meta.url), { type: "module" });
const createToolsWorker = () =>
  new Worker(new URL("../compose-worker.ts", import.meta.url), { type: "module" });

const renderScale = 1.5;

type ObjectUrl = { readonly url: string; readonly blob: Blob };

export class SignerEngine extends Context.Service<
  SignerEngine,
  {
    readonly use: <A, E>(
      effect: Effect.Effect<A, E, LocalClient>,
    ) => Effect.Effect<A, E | LocalError>;
    readonly pageImage: (
      group: string,
      handle: Handle,
      pageIndex: number,
    ) => Effect.Effect<PageView, LocalError>;
    readonly stageCertificate: (file: File) => Effect.Effect<void>;
    readonly certificate: Effect.Effect<Option.Option<File>>;
    readonly stageLogo: (logo: Option.Option<Uint8Array>) => Effect.Effect<void>;
    readonly logo: Effect.Effect<Option.Option<Uint8Array>>;
    readonly objectUrl: (group: string, blob: Blob) => Effect.Effect<string>;
    readonly file: (url: string, name: string) => Effect.Effect<Option.Option<File>>;
    readonly revoke: (group: string) => Effect.Effect<void>;
    readonly release: (urls: ReadonlyArray<string>) => Effect.Effect<void>;
  }
>()("docs/SignerEngine") {
  static readonly layer = Layer.effect(
    SignerEngine,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const client = yield* Effect.cached(
        Layer.buildWithScope(
          localClientLayer({ createSignerWorker, createToolsWorker }),
          scope,
        ).pipe(Effect.map((context) => Context.get(context, LocalClient))),
      );
      const certificate = yield* Ref.make(Option.none<File>());
      const logo = yield* Ref.make(Option.none<Uint8Array>());
      const urls = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<ObjectUrl>>>(new Map());
      const revokeAll = (entries: ReadonlyArray<ObjectUrl>) =>
        Effect.sync(() => {
          for (const entry of entries) URL.revokeObjectURL(entry.url);
        });
      yield* Effect.addFinalizer(() =>
        Ref.get(urls).pipe(Effect.flatMap((groups) => revokeAll([...groups.values()].flat()))),
      );
      const use = <A, E>(effect: Effect.Effect<A, E, LocalClient>) =>
        client.pipe(
          // effect-boundary: the signer runtime owns the lazily started worker client [allow-provide: signer engine boundary]
          Effect.flatMap((service) => Effect.provideService(effect, LocalClient, service)),
        );
      const objectUrl = (group: string, blob: Blob) =>
        Effect.sync(() => URL.createObjectURL(blob)).pipe(
          Effect.tap((url) =>
            Ref.update(urls, (groups) =>
              new Map(groups).set(group, [...(groups.get(group) ?? []), { url, blob }]),
            ),
          ),
        );
      return SignerEngine.of({
        use,
        pageImage: (group, handle, pageIndex) =>
          use(
            Effect.gen(function* () {
              const canvas = new OffscreenCanvas(1, 1);
              const viewport = yield* paintPage(canvas, { handle, pageIndex, scale: renderScale });
              const blob = yield* Effect.tryPromise({
                try: () => canvas.convertToBlob({ type: "image/png" }),
                catch: () => new LocalError({ code: "canvasUnavailable" }),
              });
              const { truncated, substitutedImages, unsupportedFeatures } = viewport.diagnostics;
              return {
                image: yield* objectUrl(group, blob),
                viewport,
                incomplete: truncated || substitutedImages > 0 || unsupportedFeatures.length > 0,
              };
            }),
          ),
        stageCertificate: (file) => Ref.set(certificate, Option.some(file)),
        certificate: Ref.get(certificate),
        stageLogo: (bytes) => Ref.set(logo, bytes),
        logo: Ref.get(logo),
        objectUrl,
        file: (url, name) =>
          Ref.get(urls).pipe(
            Effect.map((groups) =>
              Option.fromNullishOr(
                [...groups.values()].flat().find((entry) => entry.url === url),
              ).pipe(
                Option.map((entry) => new File([entry.blob], name, { type: entry.blob.type })),
              ),
            ),
          ),
        revoke: (group) =>
          Ref.modify(urls, (groups) => {
            const next = new Map(groups);
            next.delete(group);
            return [groups.get(group) ?? [], next];
          }).pipe(Effect.flatMap(revokeAll)),
        release: (released) =>
          Ref.modify(urls, (groups) => {
            const next = new Map<string, ReadonlyArray<ObjectUrl>>();
            for (const [group, entries] of groups)
              next.set(
                group,
                entries.filter((entry) => !released.includes(entry.url)),
              );
            return [
              [...groups.values()].flat().filter((entry) => released.includes(entry.url)),
              next,
            ];
          }).pipe(Effect.flatMap(revokeAll)),
      });
    }),
  );
}
