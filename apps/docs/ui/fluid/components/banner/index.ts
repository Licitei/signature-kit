import { Command, Mount, Subscription, UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Effect, Queue, Schema, Stream } from 'effect';
import { Button, type ButtonProps } from '../button';
import { Icon } from '../icons';
import type { IconName } from '../icons/data';
import { path, circle, svg } from '../svg';
import { MotionConfig, defaultMotion, mountBanner } from './behaviour';
import * as classes from './classes';
export { defaultMotion, MotionConfig };

const Status = Schema.Literals(['default', 'info', 'success', 'warning', 'error']);
export type Status = typeof Status.Type;
const Phase = Schema.Literals([
  'Idle',
  'EnterStart',
  'EnterAnimating',
  'LeaveStart',
  'LeaveAnimating',
]);

export const BannerProps = Schema.Struct({
  id: Schema.String,
  /** Whether the banner shows. Opening and closing animate. */
  open: Schema.optional(Schema.Boolean),
  /** Play the entrance when it mounts open. Re-key the banner to replay it. */
  appear: Schema.optional(Schema.Boolean),
  title: Schema.String,
  description: Schema.optional(Schema.String),
  role: Schema.optional(Schema.Literals(['group', 'status', 'alert'])),
  titleId: Schema.optional(Schema.String),
  descriptionId: Schema.optional(Schema.String),
  className: Schema.optional(Schema.String),
  status: Schema.optional(Status),
  contrast: Schema.optional(Schema.Literals(['low', 'high'])),
  variant: Schema.optional(Schema.Literals(['inline', 'fixed'])),
  size: Schema.optional(Schema.Literals(['default', 'compact'])),
  radius: Schema.optional(Schema.Literals(['rounded', 'pill', 'sharp'])),
  icons: Schema.optional(Schema.String),
  /** An icon in place of the status glyph. */
  icon: Schema.optional(Schema.String),
  dismissible: Schema.optional(Schema.Boolean),
  /** Whether the `actions` slot has any; false leaves out the actions row,
   * as Foldkit's banner did without actions. Defaults to true. */
  actions: Schema.optional(Schema.Boolean),
  dismissLabel: Schema.optional(Schema.String),
  motion: Schema.optional(MotionConfig),
});
export type BannerProps = typeof BannerProps.Type;

export const BannerMessage = UiSchema.TaggedEnum({
  SyncedOpen: { open: Schema.Boolean },
  ClickedDismiss: {},
  CompletedWaitForPaint: { generation: Schema.Number },
  EndedAnimation: { generation: Schema.Number },
});
export const BannerEvents = UiSchema.TaggedEnum({
  /** The dismiss button or an action asked the banner to close. */
  RequestedClose: {},
  /** The banner finished leaving. */
  Hidden: {},
});

/** Lets the start phase paint before the animating phase replaces it. */
export const WaitForPaint = Command.make(
  'WaitForPaint',
  { args: { generation: Schema.Number } },
  ({ generation }) =>
    Effect.callback<typeof BannerMessage.Type>((resume) => {
      const id = requestAnimationFrame(() =>
        requestAnimationFrame(() =>
          resume(Effect.succeed(BannerMessage.CompletedWaitForPaint({ generation }))),
        ),
      );
      return Effect.sync(() => cancelAnimationFrame(id));
    }),
);

/** Runs the phase's motion and reports the generation it settled. */
export const BannerMotion = Mount.makeStream(
  'BannerMotion',
  { args: { config: MotionConfig, fixed: Schema.Boolean } },
  (row: HTMLElement, { config, fixed }) =>
    Stream.callback<number>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          mountBanner(row, { config, fixed }, (generation) => Queue.offerUnsafe(queue, generation)),
        ),
        (cleanup) => Effect.sync(cleanup),
      ),
    ),
);

function glyph<Msg>(status: Status, icons: string | undefined) {
  if (status === 'default') return Icon<Msg>('info', icons);
  return svg<Msg>()
    .attrs({ viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' })
    .children(
      status === 'warning'
        ? path<Msg>().attrs({
            d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z',
            fill: 'currentColor',
            stroke: 'currentColor',
            'stroke-width': '1.5',
            'stroke-linejoin': 'round',
          })
        : circle<Msg>().attrs({ cx: '12', cy: '12', r: '10.5', fill: 'currentColor' }),
      path<Msg>().attrs({
        d:
          status === 'success'
            ? 'm8.5 12.25 2.5 2.5 4.5-5'
            : status === 'warning'
              ? 'M12 9.5v3.5M12 17h.01'
              : status === 'error'
                ? 'M12 7.5v5M12 16.5h.01'
                : 'M12 16.5v-5M12 7.5h.01',
        stroke: 'var(--background)',
        'stroke-width': '2.25',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }),
    );
}

const BannerDef = Html.component({
  name: 'Banner',
  props: BannerProps,
  model: Schema.Struct({ isShowing: Schema.Boolean, phase: Phase, generation: Schema.Number }),
  message: BannerMessage,
  events: BannerEvents,
  slots: ['actions'],
});

/** A status row that grows in and shrinks out. The caller owns `open`:
 * it stores `RequestedClose` and hears `Hidden` once the banner has left. */
export const Banner = BannerDef.make({
  init: ($) =>
    ($.props.open ?? true) && $.props.appear
      ? $.set({ isShowing: true, phase: 'EnterStart', generation: 1 }).run(
          WaitForPaint.make({ generation: 1 }),
        )
      : $.set({ isShowing: $.props.open ?? true, phase: 'Idle', generation: 0 }),
  update: ($, message) => {
    const sync = (open: boolean) => {
      const leaving = $.model.phase === 'LeaveStart' || $.model.phase === 'LeaveAnimating';
      if (open === $.model.isShowing || (!open && leaving)) return $.evolve({});
      const generation = $.model.generation + 1;
      return $.evolve({
        isShowing: open,
        phase: open ? 'EnterStart' : 'LeaveStart',
        generation,
      }).run(WaitForPaint.make({ generation }));
    };
    return BannerMessage.match(message, {
      SyncedOpen: ({ open }) => sync(open),
      ClickedDismiss: () =>
        ($.props.open === undefined ? sync(false) : $.evolve({})).emit(
          BannerEvents.RequestedClose(),
        ),
      CompletedWaitForPaint: ({ generation }) =>
        generation !== $.model.generation
          ? $.model
          : $.model.phase === 'EnterStart'
            ? $.evolve({ phase: 'EnterAnimating' })
            : $.model.phase === 'LeaveStart'
              ? $.evolve({ phase: 'LeaveAnimating' })
              : $.model,
      EndedAnimation: ({ generation }) =>
        generation !== $.model.generation
          ? $.model
          : $.model.phase === 'EnterAnimating'
            ? $.evolve({ phase: 'Idle' })
            : $.model.phase === 'LeaveAnimating'
              ? $.evolve({ phase: 'Idle' }).emit(BannerEvents.Hidden())
              : $.model,
    });
  },
  subscriptions: ({ props }) =>
    props.open === undefined
      ? []
      : [
          Subscription.make('synced', props.open, (open) =>
            Stream.make(BannerMessage.SyncedOpen({ open })),
          ),
        ],
  view: (h, model) => {
    const props = h.props;
    if (!model.isShowing && model.phase === 'Idle')
      return h.div.id(props.id).style({ display: 'none' });
    const status = props.status ?? 'default';
    const described = props.description !== undefined;
    return h.div
      .id(props.id)
      .class(classes.row(props.variant === 'fixed'))
      .attrs({
        'data-variant': props.variant ?? 'inline',
        'data-banner-phase': model.phase,
        'data-banner-generation': String(model.generation),
      })
      .onMount(
        BannerMotion({
          config: props.motion ?? defaultMotion,
          fixed: props.variant === 'fixed',
        }).pipe(Mount.map((generation) => BannerMessage.EndedAnimation({ generation }))),
      )
      .children(
        h.div.class('min-h-0').children(
          h.div
            .style({ transformOrigin: 'top' })
            .attr('data-slot', 'banner-motion')
            .children(
              h.div
                .class(classes.root(props))
                .attrs({
                  role:
                    props.role ?? (status === 'error' || status === 'warning' ? 'alert' : 'status'),
                  'aria-labelledby': props.titleId,
                  'aria-describedby': described ? props.descriptionId : undefined,
                  'data-described': described ? '' : undefined,
                  'data-slot': 'banner',
                  'data-status': status,
                  'data-contrast': props.contrast ?? 'low',
                  'data-variant': props.variant ?? 'inline',
                  'data-size': props.size ?? 'default',
                  'data-radius': props.radius ?? 'rounded',
                })
                .style(classes.fill(status, props.contrast, props.variant === 'fixed'))
                .children(
                  h.span
                    .attr('data-slot', 'banner-icon')
                    .class(
                      classes.icon(props.size),
                      props.size === 'compact' ? '[&_svg]:size-4' : '[&_svg]:size-5',
                    )
                    .attr('aria-hidden', 'true')
                    .children(
                      props.icon
                        ? Icon<typeof BannerMessage.Type>(props.icon as IconName, props.icons)
                        : glyph<typeof BannerMessage.Type>(status, props.icons),
                    ),
                  h.p
                    .class(classes.title(props.size))
                    .style({ fontVariationSettings: "'wght' 550,'opsz' 18" })
                    .attrs({ 'data-slot': 'banner-title', id: props.titleId })
                    .children(props.title),
                  described
                    ? h.p
                        .class(classes.description(props.size))
                        .attrs({ 'data-slot': 'banner-description', id: props.descriptionId })
                        .children(props.description)
                    : null,
                  props.actions === false
                    ? null
                    : h.div.class(classes.actions(props.size)).children(h.slots.actions),
                  props.dismissible
                    ? h.button
                        .attrs({
                          type: 'button',
                          'aria-label': props.dismissLabel ?? 'Dismiss',
                          'data-slot': 'banner-dismiss',
                        })
                        .class(
                          classes.dismiss(props),
                          props.size === 'compact' ? '[&_svg]:size-[13px]' : '[&_svg]:size-[15px]',
                        )
                        .on('click', BannerMessage.ClickedDismiss())
                        .children(Icon<typeof BannerMessage.Type>('x', props.icons))
                    : null,
                ),
            ),
        ),
      );
  },
});

/** A compact banner action, for the `actions` slot. */
export function BannerAction<Msg>(
  h: Html.H<Msg>,
  props: Omit<ButtonProps<Msg>, 'variant' | 'size'> & {
    readonly variant?: 'primary' | 'secondary' | 'ghost';
  },
) {
  const variant = props.variant ?? 'secondary';
  return Button(h, {
    ...props,
    variant,
    size: 'compact',
    className: classes.action(props.variant ?? 'secondary', props.className),
  }).attr('data-banner-action', variant);
}
