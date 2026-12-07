import { Command, Component, UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Button as KitButton, type ButtonElement } from '@effect/ui-kit';
import { Effect, Schema } from 'effect';
import { writeClipboard } from '../copy-button/clipboard';
import { Icon } from '../icons';
import { path, svg } from '../svg';
import { Tooltip } from '../tooltip';
import * as classes from './classes';

const Status = Schema.Literals(['idle', 'copied', 'error']);
type Status = typeof Status.Type;

export const InputCopyMessage = UiSchema.TaggedEnum({
  EnteredRow: {},
  LeftRow: {},
  PressedCopy: {},
  ClickedCopy: {},
  SucceededWriteClipboard: {},
  FailedWriteClipboard: {},
  CompletedWaitBeforeSwap: {},
  CompletedWaitBeforeClearing: {},
  OpenedTooltip: {},
  ClosedTooltip: {},
});
export const InputCopyEvents = UiSchema.TaggedEnum({ Copied: {} });

/** Writes the value to the clipboard. Results apply in completion order, as
 * Fluid's do, so concurrent writes each restart the feedback window. */
export class WriteClipboard extends Command.Service<WriteClipboard>()('input-copy/WriteClipboard', {
  args: { text: Schema.String },
  success: InputCopyMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text }: { readonly text: string }) =>
      Effect.tryPromise(() => writeClipboard(text)).pipe(
        Effect.match({
          onSuccess: () => InputCopyMessage.SucceededWriteClipboard(),
          onFailure: () => InputCopyMessage.FailedWriteClipboard(),
        }),
      ),
    ),
  );
}
/** The glyph swaps after the outgoing one has faded. */
export const WaitBeforeSwap = Command.make('WaitBeforeSwap', { args: {}, mode: 'switch' }, () =>
  Effect.sleep('60 millis').pipe(Effect.as(InputCopyMessage.CompletedWaitBeforeSwap())),
);
/** Feedback shows for two seconds after the latest result. */
export const WaitBeforeClearing = Command.make(
  'WaitBeforeClearing',
  { args: {}, mode: 'switch' },
  () => Effect.sleep('2 seconds').pipe(Effect.as(InputCopyMessage.CompletedWaitBeforeClearing())),
);

export const InputCopyProps = Schema.Struct({
  value: Schema.String,
  label: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  variant: Schema.optional(Schema.Literals(['icon', 'button'])),
  align: Schema.optional(Schema.Literals(['left', 'right'])),
  size: Schema.optional(Schema.Literals(['default', 'compact'])),
  radius: Schema.optional(Schema.Literals(['rounded', 'pill', 'sharp'])),
  icons: Schema.optional(Schema.String),
  className: Schema.optional(Schema.String),
});

const InputCopyDef = Html.component({
  name: 'InputCopy',
  props: InputCopyProps,
  model: Schema.Struct({
    status: Status,
    visualStatus: Status,
    /** Counts glyph swaps; keys the glyph so each swap animates in. */
    visualRevision: Schema.Number,
    visualExiting: Schema.Boolean,
    /** `copied` forces the tooltip open, `suppressed` closed, until the
     * pointer returns to the row. */
    tooltipState: Schema.Literals(['idle', 'copied', 'suppressed']),
    tooltipOpen: Schema.Boolean,
    /** Whether the tooltip showed as the press began. */
    tooltipWasVisible: Schema.Boolean,
  }),
  message: InputCopyMessage,
  events: InputCopyEvents,
});

const transition = InputCopyDef.update(($) =>
  $.evolve({ visualExiting: true }).run(WaitBeforeSwap.make({})),
);

const settled = (status: Status) =>
  InputCopyDef.update(($) =>
    $.combine(transition, ($) =>
      $.evolve({
        status,
        tooltipState: $.model.tooltipWasVisible ? 'copied' : 'suppressed',
      }).run(WaitBeforeClearing.make({})),
    ),
  );

export const InputCopyNoDeps = InputCopyDef.make({
  init: () => ({
    status: 'idle' as const,
    visualStatus: 'idle' as const,
    visualRevision: 0,
    visualExiting: false,
    tooltipState: 'idle' as const,
    tooltipOpen: false,
    tooltipWasVisible: false,
  }),
  update: ($, message) =>
    InputCopyMessage.match(message, {
      EnteredRow: () =>
        $.model.tooltipState === 'suppressed' ? $.evolve({ tooltipState: 'idle' }) : $.model,
      LeftRow: () =>
        $.model.tooltipState === 'copied' ? $.evolve({ tooltipState: 'suppressed' }) : $.model,
      PressedCopy: () => $.evolve({ tooltipWasVisible: $.model.tooltipOpen }),
      ClickedCopy: () =>
        $.props.disabled ? $.model : $.run(WriteClipboard.make({ text: $.props.value })),
      SucceededWriteClipboard: () => $.combine(settled('copied')).emit(InputCopyEvents.Copied()),
      FailedWriteClipboard: () => $.combine(settled('error')),
      CompletedWaitBeforeSwap: () =>
        $.evolve({
          visualStatus: $.model.status,
          visualRevision: (n) => n + 1,
          visualExiting: false,
        }),
      CompletedWaitBeforeClearing: () =>
        $.combine(transition, ($) => $.evolve({ status: 'idle', tooltipState: 'suppressed' })),
      OpenedTooltip: () => $.evolve({ tooltipOpen: true }),
      ClosedTooltip: () => $.evolve({ tooltipOpen: false }),
    }),
  view: (h, model) => {
    const props = h.props;
    const statusLabel =
      model.status === 'copied'
        ? 'Copied'
        : model.status === 'error'
          ? 'Copy failed'
          : props.label
            ? 'Copy'
            : 'Copy to clipboard';
    const action = h.span
      .class(classes.action(props, model))
      .attr('data-slot', 'input-copy-action')
      .style({ fontVariationSettings: classes.normal })
      .attr('aria-hidden', 'true')
      .children(
        h.span
          .key(`result-${model.visualRevision}`)
          .class(classes.glyph(props, model))
          .attr('data-slot', 'input-copy-glyph')
          .children(
            model.visualStatus === 'idle'
              ? Icon('copy', props.icons)
              : svg()
                  .attrs({
                    width: '14',
                    height: '14',
                    viewBox: '2 4 20 16',
                    fill: 'none',
                    stroke: 'currentColor',
                    'stroke-linecap': 'round',
                    'stroke-linejoin': 'round',
                  })
                  .children(
                    path().attrs({
                      d:
                        model.visualStatus === 'copied'
                          ? 'M6 12L10 16L18 8'
                          : 'M9 9L15 15M15 9L9 15',
                      pathLength: '1',
                    }),
                  ),
          ),
        props.variant === 'button'
          ? h.span
              .key(`label-${model.visualRevision}`)
              .class(classes.actionLabel(model))
              .attr('data-slot', 'input-copy-action-label')
              .children(
                h.span
                  .class(classes.reserved)
                  .attr('data-slot', 'input-copy-reserved')
                  .children('Copied'),
                h.span(
                  model.visualStatus === 'copied'
                    ? 'Copied'
                    : model.visualStatus === 'error'
                      ? 'Failed'
                      : 'Copy',
                ),
              )
          : null,
      );
    const value = h.span
      .class(classes.value(props))
      .attr('data-slot', 'input-copy-value')
      .style({ fontVariationSettings: classes.normal })
      .children(h.mark.class(classes.mark).children(props.value));
    const button = (element: ButtonElement<typeof InputCopyMessage.Type>) =>
      KitButton(h, {
        element: element
          .class(classes.button(props))
          .attr('data-slot', 'input-copy-button')
          .attr('aria-label', props.label ? `${statusLabel} ${props.label}` : statusLabel)
          .on('pointerdown', InputCopyMessage.PressedCopy()),
        props: { disabled: props.disabled },
        onPress: InputCopyMessage.ClickedCopy(),
      }).children(props.align === 'left' ? [action, value] : [value, action]);
    return h.div
      .class(classes.root(props))
      .attr('data-slot', 'input-copy')
      .attrs({
        'data-size': props.size ?? 'default',
        'data-radius': props.radius ?? 'rounded',
        'data-align': props.align ?? 'right',
        'data-variant': props.variant ?? 'icon',
        'data-status': model.status,
        'data-visual-status': model.visualStatus,
        'data-exiting': String(model.visualExiting),
        'data-animated': String(model.visualRevision > 0),
        'data-disabled': props.disabled ? '' : undefined,
      })
      .on('pointerenter', (event) =>
        event.pointerType !== 'touch' ? InputCopyMessage.EnteredRow() : undefined,
      )
      .on('pointerleave', (event) =>
        event.pointerType !== 'touch' ? InputCopyMessage.LeftRow() : undefined,
      )
      .children(
        props.label
          ? h.span
              .id(h.id('label'))
              .class(classes.label(props))
              .attr('data-slot', 'input-copy-label')
              .style({ fontVariationSettings: classes.normal })
              .children(props.label)
          : null,
        props.variant === 'button'
          ? button(h.button)
          : Tooltip(h, {
              props: {
                content: model.status === 'idle' ? 'Copy to clipboard' : statusLabel,
                sideOffset: 2,
                delay: 500,
                radius: props.radius,
                disabled: props.disabled,
                forceOpen:
                  props.disabled || model.tooltipState === 'suppressed'
                    ? false
                    : model.tooltipState === 'copied'
                      ? true
                      : undefined,
              },
              trigger: button,
              onOpened: () => InputCopyMessage.OpenedTooltip(),
              onClosed: () => InputCopyMessage.ClosedTooltip(),
            }),
      );
  },
});

export const InputCopy = InputCopyNoDeps.pipe(Component.provide(WriteClipboard.layer));
