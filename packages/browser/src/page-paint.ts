import { Effect, Exit, Fiber, Scope } from "effect";
import {
  LocalError,
  type PdfPageBitmap,
  type PdfRenderInput,
  type RevisionRef,
} from "@signature-kit/engine/rpc";
import { LocalClient } from "./client.js";

export const claim = <A, E>(
  acquire: Effect.Effect<A, E>,
  release: (value: A) => Effect.Effect<void>,
): Effect.Effect<A, E, Scope.Scope> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const target = yield* Scope.Scope;
      const holder = yield* Scope.make();
      const fiber = yield* Effect.forkDetach(
        Effect.acquireRelease(acquire, release).pipe(Scope.provide(holder)),
      );
      const exit = yield* Effect.exit(restore(Fiber.join(fiber)));
      if (Exit.isFailure(exit)) {
        yield* Scope.close(holder, Exit.void);
        return yield* Effect.failCause(exit.cause);
      }
      yield* Scope.addFinalizer(target, Scope.close(holder, Exit.void));
      return exit.value;
    }),
  );

export const paintWith = (
  client: LocalClient["Service"],
  canvas: HTMLCanvasElement | OffscreenCanvas,
  input: PdfRenderInput,
): Effect.Effect<Omit<PdfPageBitmap, "bitmap">, LocalError> =>
  Effect.scoped(
    Effect.flatMap(
      claim(client.renderPage(input), ({ bitmap }) => Effect.sync(() => bitmap.close())),
      ({ bitmap, ...viewport }) =>
        Effect.try({
          try: () => {
            const context = canvas.getContext("2d", { alpha: false });
            if (context === null) return null;
            canvas.width = viewport.width;
            canvas.height = viewport.height;
            context.drawImage(bitmap, 0, 0);
            return viewport;
          },
          catch: () => new LocalError({ code: "canvasUnavailable" }),
        }).pipe(
          Effect.filterOrFail(
            (viewport) => viewport !== null,
            () => new LocalError({ code: "canvasUnavailable" }),
          ),
        ),
    ),
  );

export const paintPage = (
  canvas: HTMLCanvasElement | OffscreenCanvas,
  input: PdfRenderInput,
): Effect.Effect<Omit<PdfPageBitmap, "bitmap">, LocalError, LocalClient> =>
  LocalClient.use((client) => paintWith(client, canvas, input));

export const releaseQuietly = (client: LocalClient["Service"], { handle }: RevisionRef) =>
  client
    .releaseDocument(handle)
    .pipe(
      Effect.catch((error) =>
        error.code === "staleHandle" || error.code === "runtimeClosed"
          ? Effect.void
          : Effect.logDebug("SignatureKit document release failed", error.code),
      ),
    );
