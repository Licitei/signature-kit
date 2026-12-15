import { Effect } from "effect";
import { LocalError, type PdfPageBitmap, type PdfRenderInput } from "@signature-kit/engine/rpc";
import { LocalClient } from "./client.js";

const paintings = new WeakMap<HTMLCanvasElement | OffscreenCanvas, symbol>();

export const paintPage = (
  canvas: HTMLCanvasElement | OffscreenCanvas,
  input: PdfRenderInput,
): Effect.Effect<Omit<PdfPageBitmap, "bitmap">, LocalError, LocalClient> =>
  LocalClient.use((client) =>
    Effect.suspend(() => {
      const id = Symbol();
      paintings.set(canvas, id);
      return Effect.acquireUseRelease(
        client.renderPage(input),
        ({ bitmap, ...viewport }) =>
          paintings.get(canvas) !== id
            ? Effect.interrupt
            : Effect.try({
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
        ({ bitmap }) => Effect.sync(() => bitmap.close()),
      );
    }),
  );
