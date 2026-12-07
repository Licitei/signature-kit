import { Command, Component, UiSchema, type View } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Effect, Schema, type Scope } from 'effect';
import { Button } from '../button';
import { CopyButtonMessage, WriteClipboard } from '../copy-button';
import { Icon } from '../icons';
import { ScrollArea } from '../scroll-area';
import { path, svg } from '../svg';
import { Tooltip } from '../tooltip';
import * as codeStyle from './classes';

export const CodeBlockProps = Schema.Struct({
  /** The exact clipboard payload, whatever the content shows. */
  code: Schema.String,
  language: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  wrap: Schema.optional(Schema.Boolean),
  maxHeight: Schema.optional(Schema.Number),
  hideHeader: Schema.optional(Schema.Boolean),
  size: Schema.optional(Schema.Literals(['default', 'compact'])),
  radius: Schema.optional(Schema.Literals(['rounded', 'pill', 'sharp'])),
  icons: Schema.optional(Schema.String),
  className: Schema.optional(Schema.String),
});
export type CodeBlockProps = typeof CodeBlockProps.Type;

export const CodeBlockMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  SucceededWriteClipboard: {},
  FailedWriteClipboard: {},
  CompletedWaitBeforeClearing: {},
});
type CodeBlockMessage = typeof CodeBlockMessage.Type;
export const CodeBlockEvents = UiSchema.TaggedEnum({ Copied: {} });

/** Keeps the result glyph for two seconds; a new copy restarts it. */
export const WaitBeforeClearing = Command.make(
  'WaitBeforeClearing',
  { args: {}, mode: 'switch' },
  () => Effect.sleep('2 seconds').pipe(Effect.as(CodeBlockMessage.CompletedWaitBeforeClearing())),
);

const copyResult = (message: typeof CopyButtonMessage.Type): CodeBlockMessage =>
  message._tag === 'SucceededWriteClipboard'
    ? CodeBlockMessage.SucceededWriteClipboard()
    : CodeBlockMessage.FailedWriteClipboard();

/** A code panel with a heading and a copy button that shows its result. The
 * parent passes the content, highlighted or plain, in the `content` slot. */
export const CodeBlockNoDeps = Html.component({
  name: 'CodeBlock',
  props: Schema.Struct({ ...CodeBlockProps.fields, hasRichTitle: Schema.optional(Schema.Boolean) }),
  model: Schema.Struct({
    shown: Schema.Boolean,
    result: Schema.Literals(['copied', 'error']),
    /** Restarts the result glyph's draw on every copy. */
    feedbackRevision: Schema.Number,
  }),
  message: CodeBlockMessage,
  events: CodeBlockEvents,
  slots: ['content', 'title'],
}).make({
  init: () => ({ shown: false, result: 'copied' as const, feedbackRevision: 0 }),
  update: ($, message) =>
    CodeBlockMessage.match(message, {
      ClickedCopy: () =>
        $.run(WriteClipboard.make({ text: $.props.code }).pipe(Command.map(copyResult))),
      SucceededWriteClipboard: () =>
        $.evolve({ shown: true, result: 'copied', feedbackRevision: (n) => n + 1 })
          .run(WaitBeforeClearing.make({}))
          .emit(CodeBlockEvents.Copied()),
      FailedWriteClipboard: () =>
        $.evolve({ shown: true, result: 'error', feedbackRevision: (n) => n + 1 }).run(
          WaitBeforeClearing.make({}),
        ),
      CompletedWaitBeforeClearing: () => $.evolve({ shown: false }),
    }),
  view: (h, model) => {
    const props = h.props;
    type Msg = CodeBlockMessage;
    const label = model.shown ? (model.result === 'copied' ? 'Copied' : 'Copy failed') : 'Copy';
    const copy = () =>
      h.span
        .key('copy')
        .attr('data-slot', 'code-copy-slot')
        .class(codeStyle.copySlot)
        .children(
          Tooltip(h, {
            props: { content: label, radius: props.radius },
            trigger: (element) =>
              Button(h, {
                element,
                label: 'Copy code',
                variant: 'ghost',
                size: 'icon-compact',
                radius: props.radius,
                onPress: CodeBlockMessage.ClickedCopy(),
                className: codeStyle.copyButton,
                children: [
                  h.span
                    .attr('data-slot', 'code-glyphs')
                    .class(codeStyle.glyphs)
                    .attrs({
                      'aria-hidden': 'true',
                      'data-shown': String(model.shown),
                      'data-result': model.result,
                    })
                    .children(
                      h.span
                        .attr('data-slot', 'code-copy-glyph')
                        .class(codeStyle.copyGlyph(model.shown))
                        .children(Icon<Msg>('copy', props.icons)),
                      h.span
                        .attr('data-slot', 'code-result-glyph')
                        .class(codeStyle.resultGlyph(model.shown, model.result === 'error'))
                        .children(
                          svg<Msg>()
                            .attrs({
                              width: '14',
                              height: '14',
                              viewBox: '2 4 20 16',
                              fill: 'none',
                              stroke: 'currentColor',
                              'stroke-width': '2',
                              'stroke-linecap': 'round',
                              'stroke-linejoin': 'round',
                            })
                            .children(
                              path<Msg>()
                                .key(String(model.feedbackRevision))
                                .attrs({
                                  d:
                                    model.result === 'error'
                                      ? 'M9 9L15 15M15 9L9 15'
                                      : 'M6 12L10 16L18 8',
                                  pathLength: '1',
                                }),
                            ),
                        ),
                    ),
                ],
              }),
          }),
          h.span
            .class('sr-only')
            .attrs({ role: 'status', 'aria-live': 'polite' })
            .children(model.shown ? label : ''),
        );
    return h.div
      .attr('data-slot', 'code-block')
      .class(codeStyle.block(props))
      .attrs({
        'data-size': props.size ?? 'default',
        'data-radius': props.radius ?? 'rounded',
        'data-wrap': String(!!props.wrap),
        'data-hide-header': String(!!props.hideHeader),
      })
      .children(
        props.hideHeader
          ? h.div
              .key('floating')
              .attr('data-slot', 'code-floating-copy')
              .class(codeStyle.floatingCopy)
              .children(copy())
          : h.div
              .key('header')
              .attr('data-slot', 'code-header')
              .class(codeStyle.header(props))
              .children(
                h.span
                  .attr('data-slot', 'code-heading')
                  .class(codeStyle.heading)
                  .children(
                    props.hasRichTitle ? h.slots.title : (props.title ?? props.language ?? ''),
                  ),
                copy(),
              ),
        ScrollArea(h, {
          orientation: 'both',
          radius: props.radius,
          viewportClassName: codeStyle.viewport(props.maxHeight),
          style: props.maxHeight ? `--code-max-height:${props.maxHeight}px` : undefined,
          children: [
            h.div
              .attr('data-slot', 'code-body')
              .class(codeStyle.body(props))
              .children(h.slots.content),
          ],
        }).key('scroll'),
      );
  },
});

export const CodeBlockView = CodeBlockNoDeps.pipe(Component.provide(WriteClipboard.layer));

/** The plain source, with line numbers when asked. */
export function PlainCode<Msg>(h: Html.H<Msg>, code: string, lineNumbers = false) {
  const lines = code.replace(/\n$/, '').split('\n');
  return h.pre.children(
    h.code.children(
      lineNumbers
        ? lines.map((line, i) =>
            h.span
              .key(String(i))
              .attr('data-slot', 'code-line')
              .class(codeStyle.line)
              .children(
                h.span
                  .attr('data-slot', 'code-line-number')
                  .class(codeStyle.lineNumber)
                  .attr('aria-hidden', 'true')
                  .style({ width: `${String(lines.length).length}ch` })
                  .children(String(i + 1)),
                h.span
                  .attr('data-slot', 'code-line-text')
                  .class(codeStyle.lineText)
                  .children(line || '\n'),
              ),
          )
        : code,
    ),
  );
}

export interface CodeBlockOptions<Msg> extends Omit<CodeBlockProps, 'title'> {
  readonly title?: View.Input<Msg, Scope.Scope>;
  readonly key?: string;
  /** Highlighted content; the plain source when left out. */
  readonly children?: View.Children<Msg, Scope.Scope>;
  readonly lineNumbers?: boolean;
  readonly onCopied?: () => Msg;
}

export function CodeBlock<Msg>(h: Html.H<Msg>, options: CodeBlockOptions<Msg>) {
  const { key, children, title, lineNumbers, onCopied, ...props } = options;
  const rich = typeof title !== 'string' && title !== undefined;
  return CodeBlockView(h, {
    key,
    props: { ...props, title: typeof title === 'string' ? title : undefined, hasRichTitle: rich },
    onEmit: { Copied: () => onCopied?.() },
    slots: {
      content: children ?? [PlainCode(h, props.code, lineNumbers)],
      title: rich ? title : undefined,
    },
  });
}
