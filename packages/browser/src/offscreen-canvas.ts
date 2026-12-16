import { Context, Effect, Exit } from "effect";
import type { Scope } from "effect";

export type Offscreen = {
  readonly canvas: OffscreenCanvas;
  readonly context: OffscreenCanvasRenderingContext2D;
};
export type OffscreenCanvasStep = "create" | "context";

export const OffscreenCanvasAllocator = Context.Reference<
  (width: number, height: number) => OffscreenCanvas
>("@signature-kit/browser/OffscreenCanvasAllocator", {
  defaultValue: () => (width, height) => new OffscreenCanvas(width, height),
});

const createCanvas = <E>(
  width: number,
  height: number,
  failure: (step: OffscreenCanvasStep) => E,
): Effect.Effect<OffscreenCanvas, E> =>
  Effect.gen(function* () {
    const allocate = yield* OffscreenCanvasAllocator;
    return yield* Effect.try({
      try: () => allocate(width, height),
      catch: () => failure("create"),
    });
  });

const releaseCanvas = (canvas: OffscreenCanvas): Effect.Effect<void> =>
  Effect.sync(() => {
    canvas.width = 0;
    canvas.height = 0;
  });

const context2d = <E>(
  canvas: OffscreenCanvas,
  failure: (step: OffscreenCanvasStep) => E,
): Effect.Effect<Offscreen, E> => {
  const context = canvas.getContext("2d");
  return context === null ? Effect.fail(failure("context")) : Effect.succeed({ canvas, context });
};

export const scopedOffscreenCanvas = <E>(
  width: number,
  height: number,
  failure: (step: OffscreenCanvasStep) => E,
): Effect.Effect<Offscreen, E, Scope.Scope> =>
  Effect.acquireRelease(createCanvas(width, height, failure), releaseCanvas).pipe(
    Effect.flatMap((canvas) => context2d(canvas, failure)),
  );

export const buildOffscreenCanvas = <E, R>(
  width: number,
  height: number,
  failure: (step: OffscreenCanvasStep) => E,
  build: (offscreen: Offscreen) => Effect.Effect<void, E, R>,
): Effect.Effect<OffscreenCanvas, E, R> =>
  Effect.acquireUseRelease(
    createCanvas(width, height, failure),
    (canvas) => context2d(canvas, failure).pipe(Effect.flatMap(build), Effect.as(canvas)),
    (canvas, exit) => (Exit.isFailure(exit) ? releaseCanvas(canvas) : Effect.void),
  );
