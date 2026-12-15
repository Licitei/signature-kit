import * as classes from './classes';
import { Component, Mount, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Tooltip as KitTooltip, type ButtonElement } from 'effect/ui/kit';
import { Effect, Queue, Schema, Stream } from 'effect';
import { animate, type AnimationPlaybackControls } from 'motion';
import { KeyCaps } from '../key-cap';
import { exitFallbackMs, spring } from '../motion';
import { domMount } from '../dom-mount';
import { trackCursor } from './cursor';
import { FluidTooltipGroup, FluidTooltipGroupMessage, GroupMotion, GroupSide } from './group';

const Side = Schema.Literals(['top', 'right', 'bottom', 'left']);

export const FluidTooltipProps = Schema.Struct({
  /** The accessible text, and the label unless the caller passes `rich`. */
  content: Schema.String,
  /** A combo or explicit key names; caps do not increase the bubble's height. */
  shortcut: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  side: Schema.optional(Side),
  sideOffset: Schema.optional(Schema.Number),
  /** Hover delay before opening, 200 ms by default; a group's warm window skips it. */
  delay: Schema.optional(Schema.Number),
  /** Keep the panel in the trigger's layout when it already escapes clipping. */
  portal: Schema.optional(Schema.Boolean),
  hoverable: Schema.optional(Schema.Boolean),
  contentClassName: Schema.optional(Schema.String),
  radius: Schema.optional(Schema.Literals(['rounded', 'pill', 'sharp'])),
  disabled: Schema.optional(Schema.Boolean),
  /** true forces open, false forces closed, undefined uses hover and focus. */
  forceOpen: Schema.optional(Schema.Boolean),
  /** Tracks the pointer along one axis while the other stays anchored by
   * `side`, upstream's followCursor, for tall or wide triggers. */
  followCursor: Schema.optional(Schema.Literals(['x', 'y'])),
  /** The id of an element to place the panel against instead of the trigger,
   * for an `anchored` tooltip the caller opens with `forceOpen`. */
  anchor: Schema.optional(Schema.String),
});
export type FluidTooltipProps = typeof FluidTooltipProps.Type;

export const FluidTooltipMessage = UiSchema.TaggedEnum({
  RequestedOpenTooltip: {},
  RequestedCloseTooltip: {},
  /** The label is on screen, whoever opened it, so its exit should play. */
  Appeared: {},
  /** The exit animation, or its fallback, finished while still closed. */
  FinishedExit: {},
  /** A grouped bubble settled on a side, for its neighbours to inherit. */
  PlacedBubble: { side: GroupSide },
});

/** The tooltip opened or closed on its own, from hover, focus or a dismissal. */
export const FluidTooltipEvents = UiSchema.TaggedEnum({ Opened: {}, Closed: {} });

/** Fluid's enter slide and exit fade. `closing` arrives through `changes`, so
 * a `forceOpen` change animates without a message of its own. */
export const Motion = Mount.makeStream(
  'Motion',
  { args: { closing: Schema.Boolean, side: Schema.String } },
  (label: HTMLElement, _args, changes) =>
    Stream.callback<'appeared' | 'exited'>(
      Effect.fnUntraced(function* (queue) {
        const reduce = matchMedia('(prefers-reduced-motion: reduce)');
        const motion: {
          animation: AnimationPlaybackControls | undefined;
          fallback: ReturnType<typeof setTimeout> | undefined;
          previous: boolean | undefined;
        } = { animation: undefined, fallback: undefined, previous: undefined };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            motion.animation?.stop();
            clearTimeout(motion.fallback);
          }),
        );
        yield* Stream.runForEach(changes, ({ closing, side }) =>
          Effect.sync(() => {
            if (motion.previous === closing) return;
            const fresh = motion.previous === undefined;
            motion.previous = closing;
            motion.animation?.stop();
            clearTimeout(motion.fallback);
            if (fresh && closing) {
              label.style.opacity = '0';
              return;
            }
            if (!closing) Queue.offerUnsafe(queue, 'appeared');
            const x = reduce.matches
              ? 0
              : side === 'left' || side === 'inline-start'
                ? 4
                : side === 'right' || side === 'inline-end'
                  ? -4
                  : 0;
            const y = reduce.matches ? 0 : side === 'bottom' ? -4 : side !== 'top' ? 0 : 4;
            const exited = () => {
              clearTimeout(motion.fallback);
              if (motion.previous === true) Queue.offerUnsafe(queue, 'exited');
            };
            // The site's registry/radix/tooltip returns to (0,0) on entrance,
            // then fades in place. Only the unused Base flavor slides back.
            motion.animation = animate(
              label,
              {
                opacity: fresh ? [0, 1] : closing ? 0 : 1,
                x: fresh ? [x, 0] : 0,
                y: fresh ? [y, 0] : 0,
              },
              {
                ...(closing ? spring.fast.exit : spring.fast),
                onComplete: closing ? exited : undefined,
              },
            );
            if (closing) motion.fallback = setTimeout(exited, exitFallbackMs(spring.fast));
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

/** Preserves Fluid's offset across visits and axis changes; see `trackCursor`. */
const CursorFollow = domMount('CursorFollow', trackCursor);

/** Owns the tooltip's open state and keeps the label mounted through its
 * exit, then draws nothing itself: `Tooltip` below lays out the parts. */
export const FluidTooltip = Html.component({
  name: 'FluidTooltip',
  props: FluidTooltipProps,
  model: Schema.Struct({ open: Schema.Boolean, present: Schema.Boolean }),
  message: FluidTooltipMessage,
  events: FluidTooltipEvents,
  reads: { group: { provider: FluidTooltipGroup, optional: true } },
}).make({
  init: () => ({ open: false, present: false }),
  update: ($, message) =>
    FluidTooltipMessage.match(message, {
      RequestedOpenTooltip: () =>
        $.model.open
          ? $.model
          : $.evolve({ open: true, present: true }).emit(FluidTooltipEvents.Opened()),
      RequestedCloseTooltip: () =>
        $.model.open ? $.evolve({ open: false }).emit(FluidTooltipEvents.Closed()) : $.model,
      Appeared: () => $.evolve({ present: true }),
      FinishedExit: () =>
        ($.props.forceOpen ?? $.model.open) ? $.model : $.evolve({ present: false }),
      PlacedBubble: ({ side }) =>
        $.send(FluidTooltipGroup, FluidTooltipGroupMessage.PlacedSide({ side })),
    }),
  parts: (p, model) => {
    const props = p.props;
    const shown = props.forceOpen ?? model.open;
    const group = p.reads.group;
    return p.child(KitTooltip, {
      props: {
        open: shown || model.present,
        delay: group?.delay ?? props.delay ?? 200,
        side: group?.side ?? props.side ?? 'top',
        sideOffset: props.sideOffset ?? 8,
        topLayer: props.portal ?? true,
        disabled: props.disabled,
        disableHoverablePopup: props.hoverable === false,
        describesTrigger: true,
        ...(props.anchor === undefined ? {} : { anchor: props.anchor }),
      },
      onEmit: {
        RequestedOpen: () => FluidTooltipMessage.RequestedOpenTooltip(),
        RequestedClose: () => FluidTooltipMessage.RequestedCloseTooltip(),
      },
      parts: (tooltip) => ({
        ...tooltip,
        present: shown || model.present,
        closing: !shown,
        followArea: p.part('span', (b) => {
          const area = b.class('contents').attrs({
            'data-tooltip-follow-axis': props.followCursor ?? 'none',
            'data-tooltip-follow-forced': String(props.forceOpen === true),
            'data-tooltip-follow-panel': p.id('panel'),
          });
          return props.followCursor ? area.onMount(CursorFollow({})) : area;
        }),
        panelId: p.id('panel'),
        grouped: group !== undefined,
        motion: p.part('div', (b) =>
          group
            ? b.onMount(
                GroupMotion({ closing: !shown }).pipe(
                  Mount.map((result) =>
                    result._tag === 'Placed'
                      ? FluidTooltipMessage.PlacedBubble({ side: result.side })
                      : FluidTooltipMessage.FinishedExit(),
                  ),
                ),
              )
            : b.onMount(
                Motion({ closing: !shown, side: tooltip.side }).pipe(
                  Mount.map((result) =>
                    result === 'appeared'
                      ? FluidTooltipMessage.Appeared()
                      : FluidTooltipMessage.FinishedExit(),
                  ),
                ),
              ),
        ),
      }),
    });
  },
});

export interface TooltipOptions<Msg, R> {
  readonly key?: string;
  readonly props: FluidTooltipProps;
  /** Draws the trigger on the builder the tooltip gives it, for example
   * `(element) => Button(h, { element, children: 'Save' })`. */
  readonly trigger?: (element: ButtonElement<Msg>) => View.Content<Msg, R>;
  /** Content shown in place of a trigger, for a tooltip on an element the
   * kit trigger can't take, such as a link. The caller opens it with
   * `forceOpen` and places it with `anchor`. */
  readonly anchored?: View.Content<Msg, R>;
  /** The button the trigger part goes on, when another component already
   * owns it, such as a menu's trigger; a fresh button by default. */
  readonly element?: ButtonElement<Msg>;
  /** Rich content (bold verbs, key chips) in place of the plain string;
   * `content` stays the accessible text. */
  readonly rich?: View.Children<Msg, never>;
  /** Hears the tooltip open and close by hover, focus or dismissal. */
  readonly onOpened?: () => Msg;
  readonly onClosed?: () => Msg;
}

type FluidTooltipParts = Component.Headless.Parts<typeof FluidTooltip>;

/** The Fluid markup around the parts: the anchor, the trigger the caller
 * draws, and while present the panel, label and shortcut caps. */
export function TooltipLayout<Msg, R = never>(
  h: Html.H<Msg>,
  tooltip: FluidTooltipParts,
  options: Omit<TooltipOptions<Msg, R>, 'key'>,
) {
  const { props } = options;
  const text: View.Input<Msg> = options.rich ?? props.content;
  const content: View.Input<Msg> = props.shortcut?.length
    ? h.span
        .class(classes.shortcutRow)
        .attr('data-slot', 'tooltip-shortcut-row')
        .children(
          h.span
            .class(classes.shortcutText)
            .attr('data-slot', 'tooltip-shortcut-text')
            .children(text),
          KeyCaps(h, { keys: props.shortcut, tone: 'inverted', className: classes.shortcut }),
        )
    : text;
  // A grouped label sits in a bubble whose shape glides between neighbours.
  const label = tooltip.grouped
    ? tooltip
        .motion(
          tooltip.popup(
            h.div.class('relative').attr('data-slot', 'tooltip-group-box').style({ opacity: '0' }),
          ),
        )
        .children(
          h.div
            .class(classes.shape(props.radius))
            .attr('data-slot', 'tooltip-shape')
            .attr('aria-hidden', 'true'),
          h.div
            .class(classes.groupLabel)
            .attr('data-slot', 'tooltip-label')
            .style({ fontVariationSettings: classes.normal })
            .children(content),
        )
    : tooltip
        .motion(
          tooltip.popup(
            h.div
              .class(classes.label(props.radius))
              .attr('data-slot', 'tooltip-label')
              .style({ fontVariationSettings: classes.normal }),
          ),
        )
        .children(content);
  return h.span
    .class('contents')
    .attr('data-slot', 'tooltip-anchor')
    .attr(
      'data-tooltip-force-open',
      props.forceOpen === undefined ? 'auto' : String(props.forceOpen),
    )
    .children(
      h.span.class('contents').children(
        tooltip
          .followArea(h.span)
          .children(
            options.anchored ?? options.trigger!(tooltip.trigger(options.element ?? h.button)),
          ),
        tooltip.present
          ? h.span.class('contents').children(
              tooltip
                .positioner(
                  h.div
                    .class(classes.panel(props.contentClassName))
                    .attr('data-slot', 'tooltip')
                    .id(tooltip.panelId),
                )
                .attrs({
                  'data-closing': String(tooltip.closing),
                  'data-radius': props.radius ?? 'rounded',
                })
                .children(label),
            )
          : null,
      ),
    );
}

/** A Fluid tooltip around the trigger the caller draws. */
export function Tooltip<Msg, R = never>(h: Html.H<Msg>, options: TooltipOptions<Msg, R>) {
  return FluidTooltip(h, {
    key: options.key,
    props: options.props,
    onEmit: { Opened: () => options.onOpened?.(), Closed: () => options.onClosed?.() },
    view: (tooltip) => TooltipLayout(h, tooltip, options),
  });
}
