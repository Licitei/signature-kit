import { Effect } from "effect";
import {
  LocalError,
  type PdfPageBitmap,
  type PdfRenderInput,
  type RevisionRef,
} from "@signature-kit/engine/rpc";
import { LocalClient } from "./client.js";

export const paintWith = (
  client: LocalClient["Service"],
  canvas: HTMLCanvasElement | OffscreenCanvas,
  input: PdfRenderInput,
): Effect.Effect<Omit<PdfPageBitmap, "bitmap">, LocalError> =>
  Effect.scoped(
    Effect.flatMap(
      Effect.acquireRelease(
        client.renderPage(input),
        ({ bitmap }) => Effect.sync(() => bitmap.close()),
        { interruptible: true },
      ),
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
