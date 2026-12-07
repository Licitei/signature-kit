import { Component, Mount } from '@effect/ui';
import { Effect } from 'effect';

/** A mount that attaches DOM behaviour for as long as its element lives and
 * reports nothing: `setup` returns its cleanup. */
export const domMount = <const Name extends string, Node extends Element = HTMLElement>(
  name: Name,
  setup: (node: Node) => () => void,
) =>
  Mount.make(name, { args: {} }, (node: Node) =>
    Effect.acquireRelease(
      Effect.sync(() => setup(node)),
      (cleanup) => Effect.sync(cleanup),
    ).pipe(Effect.andThen(Effect.never), Effect.as(Component.noop)),
  );
