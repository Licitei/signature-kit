import { Mount } from "@effect/ui";
import { Effect, Schema, Stream } from "effect";
import { mountHover } from "./fluid/fluid-hover/engine";

export const FluidHover = Mount.makeStream(
  "FluidHover",
  { args: { items: Schema.String } },
  (node: HTMLElement, { items }) =>
    Stream.callback<never>(() =>
      Effect.acquireRelease(
        Effect.sync(() => mountHover(node, { itemSelector: items, axis: "y" })),
        (hover) => Effect.sync(() => hover.dispose()),
      ),
    ),
);
