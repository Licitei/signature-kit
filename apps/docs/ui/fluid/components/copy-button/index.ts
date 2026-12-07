import { Command, Component, UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Effect, Schema } from 'effect';
import { Button, type Variant } from '../button';
import { Icon } from '../icons';
import { writeClipboard } from './clipboard';
import {
  announcementClass,
  copyButtonClass,
  copyIconClass,
  glyphClass,
  iconStyle,
} from './classes';

export const CopyButtonMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  SucceededWriteClipboard: {},
  FailedWriteClipboard: {},
  CompletedWaitBeforeClearing: {},
});
export const CopyButtonEvents = UiSchema.TaggedEnum({ Copied: {} });

/** Writes text to the clipboard, falling back to a hidden textarea. */
export class WriteClipboard extends Command.Service<WriteClipboard>()('copy/WriteClipboard', {
  args: { text: Schema.String },
  success: CopyButtonMessage,
  mode: 'concurrent',
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text }: { readonly text: string }) =>
      Effect.tryPromise(() => writeClipboard(text)).pipe(
        Effect.match({
          onSuccess: () => CopyButtonMessage.SucceededWriteClipboard(),
          onFailure: () => CopyButtonMessage.FailedWriteClipboard(),
        }),
      ),
    ),
  );
}

/** Keeps the check visible for two seconds; a new copy restarts it. */
export const WaitBeforeClearing = Command.make(
  'WaitBeforeClearing',
  { args: {}, mode: 'switch' },
  () => Effect.sleep('2 seconds').pipe(Effect.as(CopyButtonMessage.CompletedWaitBeforeClearing())),
);

export const CopyButtonProps = Schema.Struct({
  text: Schema.String,
  label: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Literals(['default', 'compact'])),
  radius: Schema.optional(Schema.Literals(['rounded', 'pill', 'sharp'])),
  variant: Schema.optional(
    Schema.Literals(['primary', 'secondary', 'tertiary', 'ghost', 'destructive']),
  ),
  icons: Schema.optional(Schema.String),
  className: Schema.optional(Schema.String),
});

/** A button that copies `text`, swaps its icon for a check and announces it. */
export const CopyButtonNoDeps = Html.component({
  name: 'CopyButton',
  props: CopyButtonProps,
  model: Schema.Struct({ copied: Schema.Boolean }),
  message: CopyButtonMessage,
  events: CopyButtonEvents,
}).make({
  init: () => ({ copied: false }),
  update: ($, message) =>
    CopyButtonMessage.match(message, {
      ClickedCopy: () => $.run(WriteClipboard.make({ text: $.props.text })),
      SucceededWriteClipboard: () =>
        $.evolve({ copied: true }).run(WaitBeforeClearing.make({})).emit(CopyButtonEvents.Copied()),
      FailedWriteClipboard: () => $.model,
      CompletedWaitBeforeClearing: () => $.evolve({ copied: false }),
    }),
  view: (h, model) =>
    Button(h, {
      children: [
        h.props.label ?? 'Copy prompt',
        model.copied ? h.span.class(announcementClass).children('Copied') : null,
      ],
      onPress: CopyButtonMessage.ClickedCopy(),
      size: h.props.size,
      radius: h.props.radius,
      variant: h.props.variant as Variant | undefined,
      className: copyButtonClass(h.props.className),
      leadingIcon: h.span
        .class(copyIconClass)
        .style(iconStyle(h.props.size))
        .attrs({ 'data-copied': String(model.copied), 'aria-hidden': 'true' })
        .children(
          h.span.class(glyphClass(!model.copied)).children(Icon('copy', h.props.icons)),
          h.span.class(glyphClass(model.copied)).children(Icon('check', h.props.icons)),
        ),
    }).attr('aria-live', 'polite'),
});

export const CopyButton = CopyButtonNoDeps.pipe(Component.provide(WriteClipboard.layer));
