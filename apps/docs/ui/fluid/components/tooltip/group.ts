import { previous as previousClass } from './classes';
import { Mount, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { TooltipProvider } from 'effect/ui/kit';
import { Effect, Queue, Schema, Stream } from 'effect';
import { animate, type AnimationPlaybackControls } from 'motion';
import { exitFallbackMs, spring } from '../motion';

export const GroupSide = Schema.Literals(['top', 'right', 'bottom', 'left']);
export type GroupSide = typeof GroupSide.Type;

export const FluidTooltipGroupProps = Schema.Struct({
  /** The first hover's delay; neighbours skip it while the group is warm. */
  delayDuration: Schema.optional(Schema.Number),
  /** How long the group stays warm after its last tooltip closes. */
  skipDelayDuration: Schema.optional(Schema.Number),
});
export type FluidTooltipGroupProps = typeof FluidTooltipGroupProps.Type;

export const FluidTooltipGroupMessage = UiSchema.TaggedEnum({
  /** A member's bubble settled on a side, which the next members inherit. */
  PlacedSide: { side: GroupSide },
  /** The group mounted, or the page scrolled or resized: the side is stale. */
  MovedPage: {},
});

interface Entry {
  readonly shape: HTMLElement;
  readonly label: HTMLElement;
  readonly isOpen: () => boolean;
  readonly release: () => void;
  readonly leave: () => void;
}
interface Store {
  shown: Entry | null;
  readonly dispose: Set<() => void>;
}
interface Host extends HTMLElement {
  ffTooltipGroup?: Store;
}
const storeOf = (host: Host): Store =>
  (host.ffTooltipGroup ??= { shown: null, dispose: new Set() });
const sideOf = (element: HTMLElement): GroupSide | undefined =>
  element.closest<HTMLElement>('[data-side]')?.dataset.side as GroupSide | undefined;
/** The kit writes the positioner's inset once it has measured the trigger. */
const placed = (panel: HTMLElement) => panel.style.inset.includes('px');

/** Clears the inherited side on mount, scroll and resize, and owns the
 * group's bubble store for as long as the group's element lives. */
export const GroupScope = Mount.makeStream('GroupScope', { args: {} }, (root: Host) =>
  Stream.callback<'moved'>(
    Effect.fnUntraced(function* (queue) {
      const store = storeOf(root);
      const pending = { queued: false, frame: 0 };
      const moved = () => {
        if (pending.queued) return;
        pending.queued = true;
        Queue.offerUnsafe(queue, 'moved');
        pending.frame = requestAnimationFrame(() => {
          pending.queued = false;
        });
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          // A fresh scope has a fresh positioning room, even if its Model was restored.
          Queue.offerUnsafe(queue, 'moved');
          window.addEventListener('scroll', moved, { capture: true, passive: true });
          window.addEventListener('resize', moved);
        }),
        () =>
          Effect.sync(() => {
            window.removeEventListener('scroll', moved, { capture: true });
            window.removeEventListener('resize', moved);
            cancelAnimationFrame(pending.frame);
            for (const dispose of [...store.dispose]) dispose();
            store.shown = null;
            if (root.ffTooltipGroup === store) delete root.ffTooltipGroup;
          }),
      );
    }),
  ),
);

export type BubbleResult =
  | { readonly _tag: 'Placed'; readonly side: GroupSide }
  | { readonly _tag: 'Exited' };

interface BubbleLife {
  disposed: boolean;
  released: boolean;
  run: number;
  frame: number;
  closing: boolean | undefined;
  hold: ReturnType<typeof setTimeout> | undefined;
  fallback: ReturnType<typeof setTimeout> | undefined;
  previousLabel: HTMLElement | undefined;
}

/** Source f801409 handoff: a same-side neighbour inherits the closing
 * bubble's shape and glides from it; a side flip fades independently. */
function mountBubble(box: HTMLElement, send: (result: BubbleResult) => void) {
  const panel = box.parentElement;
  // A top-layer popover keeps its place in the tree, inside its group.
  const host = box.closest<Host>('[data-slot=tooltip-group]');
  const shape = box.querySelector<HTMLElement>('[data-slot=tooltip-shape]');
  const label = box.querySelector<HTMLElement>('[data-slot=tooltip-label]');
  if (!panel || !host || !shape || !label)
    return { sync: (_closing: boolean) => {}, dispose: () => {} };
  const store = storeOf(host);
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const life: BubbleLife = {
    disposed: false,
    released: false,
    run: 0,
    frame: 0,
    closing: undefined,
    hold: undefined,
    fallback: undefined,
    previousLabel: undefined,
  };
  const motions: AnimationPlaybackControls[] = [];
  const value = {
    opacity: 0,
    slide: 0,
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    rideX: 0,
    rideY: 0,
    label: 1,
    previous: 0,
  };
  const paint = () => {
    const side = sideOf(panel);
    box.style.opacity = String(value.opacity);
    box.style.transform = `translate${side === 'top' || side === 'bottom' ? 'Y' : 'X'}(${value.slide}px)`;
    for (const key of ['left', 'right', 'top', 'bottom'] as const)
      shape.style[key] = `${value[key]}px`;
    label.style.opacity = String(value.label);
    label.style.transform = `translate(${value.rideX}px, ${value.rideY}px)`;
    if (life.previousLabel) {
      life.previousLabel.style.opacity = String(value.previous);
      life.previousLabel.style.transform = `translate(${value.rideX}px, ${value.rideY}px)`;
    }
  };
  const settle = () => {
    life.run++;
    clearTimeout(life.hold);
    clearTimeout(life.fallback);
    life.hold = life.fallback = undefined;
    cancelAnimationFrame(life.frame);
    motions.forEach((motion) => motion.stop());
    motions.length = 0;
  };
  const play = (
    key: keyof typeof value,
    to: number,
    transition: { type?: 'spring'; duration: number; bounce?: number },
    completed?: () => void,
  ) => {
    const generation = life.run;
    const motion = animate(value[key], to, {
      ...transition,
      onUpdate: (next) => {
        if (!life.disposed && generation === life.run) {
          value[key] = next;
          paint();
        }
      },
    });
    motions.push(motion);
    if (completed)
      motion.finished.then(() => {
        if (!life.disposed && generation === life.run) completed();
      });
  };
  const finish = () => {
    if (!life.disposed && life.closing === true) send({ _tag: 'Exited' });
  };
  const exit = () => {
    if (store.shown === entry) store.shown = null;
    play('opacity', 0, spring.fast.exit, finish);
  };
  const enter = () => {
    life.previousLabel?.remove();
    life.previousLabel = undefined;
    const side = sideOf(panel);
    for (const key of ['left', 'right', 'top', 'bottom', 'rideX', 'rideY'] as const) value[key] = 0;
    value.label = 1;
    value.previous = 0;
    value.slide = reduce.matches ? 0 : side === 'top' || side === 'left' ? 4 : -4;
    paint();
    play('slide', 0, spring.fast);
    play('opacity', 1, spring.fast);
  };
  const entry: Entry = {
    shape,
    label,
    isOpen: () => life.closing === false,
    release: () => {
      settle();
      life.released = true;
      value.opacity = 0;
      paint();
      finish();
    },
    leave: () => {
      settle();
      exit();
    },
  };
  const glide = (from: Entry) => {
    const a = from.shape.getBoundingClientRect();
    const clone = from.label.cloneNode(true) as HTMLElement;
    // An aria-hidden, pointerless visual copy, never a second logical tooltip.
    for (const node of [clone, ...clone.querySelectorAll<HTMLElement>('*')])
      node.removeAttribute('id');
    clone.setAttribute('aria-hidden', 'true');
    clone.className = previousClass;
    clone.dataset.slot = 'tooltip-previous';
    from.release();
    const b = box.getBoundingClientRect();
    const scale = b.width / box.offsetWidth || 1;
    life.previousLabel?.remove();
    life.previousLabel = clone;
    box.append(clone);
    const offsets = {
      left: (a.left - b.left) / scale,
      right: (b.right - a.right) / scale,
      top: (a.top - b.top) / scale,
      bottom: (b.bottom - a.bottom) / scale,
      rideX: (a.left + a.right - b.left - b.right) / 2 / scale,
      rideY: (a.top + a.bottom - b.top - b.bottom) / 2 / scale,
    };
    for (const key of ['left', 'right', 'top', 'bottom', 'rideX', 'rideY'] as const) {
      value[key] = reduce.matches ? 0 : offsets[key];
      if (!reduce.matches) play(key, 0, spring.fast);
    }
    value.slide = 0;
    value.opacity = 1;
    value.label = 0;
    value.previous = 1;
    paint();
    play('label', 1, spring.fast);
    play('previous', 0, spring.fast.exit, () => {
      life.previousLabel?.remove();
      life.previousLabel = undefined;
    });
  };
  const sync = (next: boolean) => {
    if (life.closing === next) return;
    life.closing = next;
    settle();
    if (life.closing) {
      if (life.released) return;
      // A neighbour may take the shape within the hold; otherwise fade out.
      if (store.shown !== entry) exit();
      else life.hold = setTimeout(exit, 150);
      life.fallback = setTimeout(finish, 150 + exitFallbackMs(spring.fast));
      return;
    }
    life.released = false;
    if (store.shown === entry) {
      play('slide', 0, spring.fast);
      play('opacity', 1, spring.fast);
      return;
    }
    value.opacity = 0;
    paint();
    const generation = life.run;
    const whenPlaced = () => {
      if (life.disposed || generation !== life.run) return;
      const side = sideOf(panel);
      if (!side || !placed(panel) || !box.offsetWidth) {
        life.frame = requestAnimationFrame(whenPlaced);
        return;
      }
      const from = store.shown;
      store.shown = entry;
      send({ _tag: 'Placed', side });
      if (!from || from === entry || from.isOpen() || !from.shape.isConnected) enter();
      else if (sideOf(from.shape) === side) glide(from);
      else {
        from.leave();
        enter();
      }
    };
    life.frame = requestAnimationFrame(whenPlaced);
  };
  const dispose = () => {
    if (life.disposed) return;
    life.disposed = true;
    settle();
    life.previousLabel?.remove();
    if (store.shown === entry) store.shown = null;
    store.dispose.delete(dispose);
  };
  store.dispose.add(dispose);
  paint();
  return { sync, dispose };
}

/** A grouped tooltip's bubble. `closing` arrives through `changes`. */
export const GroupMotion = Mount.makeStream(
  'GroupMotion',
  { args: { closing: Schema.Boolean } },
  (box: HTMLElement, _args, changes) =>
    Stream.callback<BubbleResult>(
      Effect.fnUntraced(function* (queue) {
        const bubble = yield* Effect.acquireRelease(
          Effect.sync(() => mountBubble(box, (result) => Queue.offerUnsafe(queue, result))),
          (bubble) => Effect.sync(bubble.dispose),
        );
        yield* Stream.runForEach(changes, ({ closing }) =>
          Effect.sync(() => bubble.sync(closing)),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

/** Coordinates its tooltips' side and bubble. The kit TooltipProvider in
 * `TooltipGroup` owns the warm window and one-at-a-time. */
export const FluidTooltipGroup = Html.component({
  name: 'FluidTooltipGroup',
  props: FluidTooltipGroupProps,
  model: Schema.Struct({ side: Schema.NullOr(GroupSide) }),
  message: FluidTooltipGroupMessage,
  shares: {
    value: ({ model, props }) => ({
      side: model.side,
      delay: props.delayDuration ?? 200,
    }),
    receives: ['PlacedSide'],
  },
}).make({
  init: () => ({ side: null }),
  update: ($, message) =>
    FluidTooltipGroupMessage.match(message, {
      PlacedSide: ({ side }) => $.evolve({ side }),
      MovedPage: () => ($.model.side === null ? $.model : $.evolve({ side: null })),
    }),
  parts: (p, model) => ({
    scope: p.part('span', (b) =>
      b
        .attr('data-tooltip-group-side', model.side ?? 'none')
        .onMount(GroupScope({}).pipe(Mount.map(() => FluidTooltipGroupMessage.MovedPage()))),
    ),
  }),
});

export interface TooltipGroupOptions<Msg, C extends View.Children<Msg>> {
  readonly key?: string;
  readonly props?: FluidTooltipGroupProps;
  readonly className?: string;
  readonly children: C;
}

/** Tooltips inside open instantly once one has shown, glide between
 * neighbours on the same side, and inherit the first one's side. */
export function TooltipGroup<Msg, C extends View.Children<Msg>>(
  h: Html.H<Msg>,
  options: TooltipGroupOptions<Msg, C>,
) {
  const props = options.props ?? {};
  return FluidTooltipGroup(h, {
    key: options.key,
    props,
    view: (group) =>
      TooltipProvider(h, {
        props: { timeout: props.skipDelayDuration ?? 300 },
        view: () =>
          group
            .scope(h.span.class('contents', options.className).attr('data-slot', 'tooltip-group'))
            .children(options.children),
      }),
  });
}
