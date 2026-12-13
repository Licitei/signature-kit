import * as style from './classes';
import { Command, Component, Mount, UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Slider as KitSlider } from '@effect/ui-kit';
import { Effect, Queue, Schema, Stream } from 'effect';
import { mountSliderVisuals, pressedFraction } from './behaviour';
import {
  fractionOfValue,
  keyStepFrom,
  nearestIndex,
  normalizedSteps,
  snapAndClamp,
  stepAtFraction,
} from './values';

const Format = Schema.declare(
  (u: unknown): u is (value: number) => string => typeof u === 'function',
);
const Radius = Schema.Literals(['rounded', 'pill', 'sharp']);
export const ValuePosition = Schema.Literals(['left', 'right', 'top', 'bottom', 'tooltip']);
export type ValuePosition = typeof ValuePosition.Type;

type VisualReport =
  | { readonly _tag: 'Hovered'; readonly value: number | null }
  | { readonly _tag: 'Measured'; readonly width: number }
  | { readonly _tag: 'Cancelled'; readonly values: readonly number[] }
  | { readonly _tag: 'Pressed' }
  | { readonly _tag: 'Edge'; readonly edge: 'min' | 'max' };

/** Fluid's handle springs and hover preview on the slider's root. Reports
 * the hovered value, `null` once the hover ends, and the track's width. */
export const RunSliderVisuals = Mount.makeStream(
  'RunSliderVisuals',
  { args: {} },
  (root: HTMLElement) =>
    Stream.callback<VisualReport>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          mountSliderVisuals(root, {
            hovered: (value) => Queue.offerUnsafe(queue, { _tag: 'Hovered', value }),
            left: () => Queue.offerUnsafe(queue, { _tag: 'Hovered', value: null }),
            measured: (width) => Queue.offerUnsafe(queue, { _tag: 'Measured', width }),
            cancelled: (values) => Queue.offerUnsafe(queue, { _tag: 'Cancelled', values }),
            tracksPress: true,
            pressed: () => Queue.offerUnsafe(queue, { _tag: 'Pressed' }),
            edgeKey: (edge) => Queue.offerUnsafe(queue, { _tag: 'Edge', edge }),
          }),
        ),
        (dispose) => Effect.sync(dispose),
      ),
    ),
);

/** Focuses the value's edit field and selects its text. */
export const SelectDraft = Mount.make('SelectDraft', { args: {} }, (input: HTMLInputElement) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      requestAnimationFrame(() => {
        input.focus();
        input.select();
      }),
    ),
    (frame) => Effect.sync(() => cancelAnimationFrame(frame)),
  ).pipe(Effect.andThen(Effect.never), Effect.as(Component.noop)),
);

const limitsOf = (props: {
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly step?: number | undefined;
  readonly steps?: readonly number[] | undefined;
}) => {
  const steps = normalizedSteps(props.steps);
  return {
    steps,
    min: steps[0] ?? props.min ?? 0,
    max: steps.at(-1) ?? props.max ?? 100,
    step: steps.length ? 1 : (props.step ?? 1),
  };
};
type Limits = ReturnType<typeof limitsOf>;

/** The kit slider's value: the index into `steps` when there is a list. */
const kitValue = (limits: Limits, value: number) =>
  limits.steps.length ? nearestIndex(value, limits.steps) : value;
const fromKit = (limits: Limits, value: number) =>
  limits.steps.length ? (limits.steps[value] ?? limits.min) : value;
const kitRange = (limits: Limits) =>
  limits.steps.length
    ? { min: 0, max: limits.steps.length - 1, step: 1, largeStep: 10 }
    : { min: limits.min, max: limits.max, step: limits.step, largeStep: limits.step * 10 };
/** With uneven `steps`, the kit maps a press onto indices spread evenly
 * along the track. Fluid (upstream and Foldkit) places the steps by value
 * and snaps a press to the nearest one by value, so a press or drag under
 * way takes its value from the pointer; keys still step by index. */
const sliderRoot = (id: string): Element | null | undefined =>
  typeof document === 'undefined'
    ? undefined
    : // A slider's root names its id; a range slider's is found from its thumb.
      (document.querySelector(`[data-slider-id="${CSS.escape(id)}"]`) ??
      document.getElementById(`${id}-low-thumb`)?.closest('[data-slot=slider]'));
/** Whether a press or drag is under way, so a move is not a key step. */
const pointerDown = (id: string): boolean => {
  const root = sliderRoot(id);
  return !!root && pressedFraction(root) !== undefined;
};
/** A key step from a value off the grid, as Radix takes it (keyStepFrom). */
const keyed = (id: string, limits: Limits, given: number, moved: number) =>
  limits.steps.length || pointerDown(id)
    ? moved
    : keyStepFrom(given, moved, limits.min, limits.max, limits.step);
const pressedStep = (id: string, limits: Limits): number | undefined => {
  if (!limits.steps.length) return undefined;
  const root = sliderRoot(id);
  const fraction = root ? pressedFraction(root) : undefined;
  return fraction === undefined ? undefined : stepAtFraction(fraction, limits.steps);
};
/** A range slider's values with the step under the pointer given to the
 * nearer thumb, each kept on its side of the other. */
const pressedRange = (
  id: string,
  limits: Limits,
  [low, high]: readonly [number, number],
): readonly [number, number] => {
  const step = pressedStep(id, limits);
  if (step === undefined) return [low, high];
  return Math.abs(step - low) <= Math.abs(step - high)
    ? [Math.min(step, high), high]
    : [low, Math.max(step, low)];
};
const stepValues = (limits: Limits) =>
  limits.steps.length
    ? limits.steps
    : Array.from(
        { length: Math.round((limits.max - limits.min) / limits.step) + 1 },
        (_, i) => limits.min + i * limits.step,
      );

// -- the value and its edit field --------------------------------------------

export const SliderValueProps = Schema.Struct({
  value: Schema.Number,
  min: Schema.optional(Schema.Number),
  max: Schema.optional(Schema.Number),
  step: Schema.optional(Schema.Number),
  steps: Schema.optional(Schema.Array(Schema.Number)),
  label: Schema.optional(Schema.String),
  formatValue: Schema.optional(Format),
  ariaLabel: Schema.optional(Schema.String),
});
const SliderValueMessage = UiSchema.TaggedEnum({
  ClickedValue: {},
  UpdatedDraft: { value: Schema.String },
  BlurredDraft: {},
  PressedDraftKey: { key: Schema.String },
});
export const SliderValueEvents = UiSchema.TaggedEnum({ RequestedValue: { value: Schema.Number } });

/** The slider's value, which a click turns into a number field: Enter or
 * leaving it commits, Escape cancels. */
export const SliderValue = Html.component({
  name: 'SliderValue',
  props: SliderValueProps,
  model: Schema.Struct({ editing: Schema.Boolean, draft: Schema.String }),
  message: SliderValueMessage,
  events: SliderValueEvents,
}).make({
  init: () => ({ editing: false, draft: '' }),
  update: ($, message) => {
    const commit = () => {
      if (!$.model.editing) return $.model;
      const parsed = Number.parseFloat($.model.draft);
      const next = $.evolve({ editing: false, draft: '' });
      if (Number.isNaN(parsed)) return next;
      const limits = limitsOf($.props);
      return next.emit(
        SliderValueEvents.RequestedValue({
          value: limits.steps.length
            ? limits.steps[nearestIndex(parsed, limits.steps)]!
            : snapAndClamp(parsed, limits.min, limits.max, limits.step),
        }),
      );
    };
    return SliderValueMessage.match(message, {
      ClickedValue: () =>
        $.model.editing ? $.model : $.evolve({ editing: true, draft: String($.props.value) }),
      UpdatedDraft: ({ value }) => ($.model.editing ? $.evolve({ draft: value }) : $.model),
      BlurredDraft: commit,
      PressedDraftKey: ({ key }) =>
        key === 'Enter'
          ? commit()
          : key === 'Escape'
            ? $.evolve({ editing: false, draft: '' })
            : $.model,
    });
  },
  view: (h, model) => {
    const props = h.props;
    const M = SliderValueMessage;
    const limits = limitsOf(props);
    const format = (value: number) => props.formatValue?.(value) ?? String(value);
    return h.span
      .attr('data-slot', 'slider-value')
      .class(style.value)
      .children(
        // Ghosts for both ends, as upstream stacks them: either can print the
        // wider string (a negative min carries a minus sign).
        ...[limits.min, limits.max].map((end) =>
          h.span
            .attr('data-slot', 'slider-value-sizer')
            .class(style.valueSizer)
            .attr('aria-hidden', 'true')
            .children(props.label ? h.span.children(`${props.label}: `) : null, format(end)),
        ),
        h.span.children(
          h.span
            .attr('data-slot', 'slider-value-label')
            .class(style.valueLabel)
            .children(...(props.label ? [h.span.children(props.label), ': '] : [''])),
          model.editing
            ? h.span
                .key('edit')
                .attr('data-slot', 'slider-edit-slot')
                .class(style.editSlot)
                .children(
                  h.input
                    .attr('data-slot', 'slider-edit')
                    .class(style.edit)
                    .attrs({
                      type: 'number',
                      'aria-label': props.ariaLabel ?? 'Edit slider value',
                      min: String(limits.min),
                      max: String(limits.max),
                      step: limits.steps.length ? 'any' : String(limits.step),
                    })
                    .value(model.draft)
                    .on('input', ({ value }) => M.UpdatedDraft({ value }))
                    .on('blur', M.BlurredDraft())
                    .on(
                      'keydown',
                      ({ key }) =>
                        key === 'Enter' || key === 'Escape'
                          ? M.PressedDraftKey({ key })
                          : undefined,
                      { preventDefault: true },
                    )
                    .onMount(SelectDraft({})),
                )
            : h.span
                .key('trigger')
                .attr('data-slot', 'slider-edit-trigger')
                .class(style.editTrigger)
                .on('click', M.ClickedValue())
                .children(format(props.value)),
        ),
      );
  },
});

// -- the hover preview -------------------------------------------------------

const HoverModel = Schema.Struct({
  hover: Schema.NullOr(Schema.Number),
  lastHover: Schema.Number,
  hoverTooltip: Schema.Boolean,
});
const hoverInit = { hover: null, lastHover: 0, hoverTooltip: false };

const SliderMessage = UiSchema.TaggedEnum({
  MovedSlider: { value: Schema.Number },
  RequestedValueEdit: { value: Schema.Number },
  HoveredTrack: { value: Schema.NullOr(Schema.Number) },
  MeasuredTrack: { width: Schema.Number },
  CancelledDrag: { value: Schema.Number },
  CompletedWaitBeforeHoverTip: {},
});
type SliderMessage = typeof SliderMessage.Type;

/** The hover tooltip waits a beat after the pointer first enters. */
const WaitBeforeHoverTip = Command.make('WaitBeforeHoverTip', { args: {}, mode: 'switch' }, () =>
  Effect.sleep('100 millis').pipe(Effect.as(SliderMessage.CompletedWaitBeforeHoverTip())),
);

// -- the scalar slider -------------------------------------------------------

export const SliderProps = Schema.Struct({
  id: Schema.String,
  value: Schema.Number,
  label: Schema.String,
  min: Schema.optional(Schema.Number),
  max: Schema.optional(Schema.Number),
  step: Schema.optional(Schema.Number),
  /** A list of values to snap to, in place of `min`, `max` and `step`. */
  steps: Schema.optional(Schema.Array(Schema.Number)),
  size: Schema.optional(Schema.Literals(['default', 'compact'])),
  variant: Schema.optional(Schema.Literals(['pips', 'scrubber'])),
  radius: Schema.optional(Radius),
  disabled: Schema.optional(Schema.Boolean),
  showSteps: Schema.optional(Schema.Boolean),
  showValue: Schema.optional(Schema.Boolean),
  valuePosition: Schema.optional(ValuePosition),
  formatValue: Schema.optional(Format),
  /** Upstream's color-rail props, compact engine only: inline styles on the
   * pill (a gradient track), no filled range, and the knob's fill and 1px
   * border colors. */
  trackStyle: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  hideFill: Schema.optional(Schema.Boolean),
  thumbColor: Schema.optional(Schema.String),
  thumbBorderColor: Schema.optional(Schema.String),
});
export type SliderProps = typeof SliderProps.Type;
export const SliderEvents = UiSchema.TaggedEnum({ RequestedValue: { value: Schema.Number } });
export const RangeSliderEvents = UiSchema.TaggedEnum({
  RequestedValue: { value: Schema.Tuple([Schema.Number, Schema.Number]) },
});

type HoverModel = typeof HoverModel.Type;

const hoverTooltipShown = (model: HoverModel, dragging: boolean, position: ValuePosition) =>
  String(model.hoverTooltip && model.hover !== null && !dragging && position !== 'tooltip');

/** Fluid's slider: a compact pill with a knob, or a full-height row with
 * pips or a scrubber, on the kit's headless slider. */
export const Slider = Html.component({
  name: 'FluidSlider',
  props: SliderProps,
  model: HoverModel,
  message: SliderMessage,
  events: SliderEvents,
}).make({
  init: () => hoverInit,
  update: ($, message) =>
    SliderMessage.match(message, {
      MovedSlider: ({ value }) =>
        value === $.props.value ? $.model : $.emit(SliderEvents.RequestedValue({ value })),
      RequestedValueEdit: ({ value }) => $.emit(SliderEvents.RequestedValue({ value })),
      HoveredTrack: ({ value }) =>
        value === null
          ? $.evolve({ hover: null, hoverTooltip: false })
          : $.model.hover !== null
            ? $.model.hover === value
              ? $.model
              : $.evolve({ hover: value, lastHover: value })
            : $.evolve({ hover: value, lastHover: value }).run(WaitBeforeHoverTip.make({})),
      // Only the range slider spaces its thumbs by the track's width.
      MeasuredTrack: () => $.model,
      CancelledDrag: ({ value }) =>
        value === $.props.value ? $.model : $.emit(SliderEvents.RequestedValue({ value })),
      CompletedWaitBeforeHoverTip: () =>
        $.model.hover !== null ? $.evolve({ hoverTooltip: true }) : $.model,
    }),
  view: (h, model) => {
    const props = h.props;
    type Msg = SliderMessage;
    const M = SliderMessage;
    const limits = limitsOf(props);
    // These feature props route to Fluid's compact engine even at default size.
    const compact =
      props.size === 'compact' ||
      props.showSteps !== undefined ||
      props.showValue !== undefined ||
      props.valuePosition !== undefined ||
      props.trackStyle !== undefined ||
      props.hideFill !== undefined ||
      props.thumbColor !== undefined ||
      props.thumbBorderColor !== undefined ||
      limits.steps.length > 0;
    const engine = compact ? 'compact' : (props.variant ?? 'pips');
    const format = (value: number) => props.formatValue?.(value) ?? String(value);
    const formatted = format(props.value);
    const position = props.valuePosition ?? 'left';
    const fraction = fractionOfValue(props.value, limits.min, limits.max);
    const valueWidth = `${format(limits.max).length}ch`;
    const display = () =>
      SliderValue(h, {
        key: 'value',
        props: {
          value: props.value,
          min: props.min,
          max: props.max,
          step: props.step,
          steps: props.steps,
          label: props.label,
          formatValue: props.formatValue,
        },
        onEmit: { RequestedValue: ({ value }) => M.RequestedValueEdit({ value }) },
      });
    return KitSlider(h, {
      props: {
        value: kitValue(limits, props.value),
        ...kitRange(limits),
        disabled: props.disabled,
      },
      onEmit: {
        Moved: ({ value }) =>
          M.MovedSlider({
            value:
              pressedStep(props.id, limits) ??
              keyed(props.id, limits, props.value, fromKit(limits, value as number)),
          }),
        Committed: () => undefined,
      },
      view: (slider) =>
        h.div
          .key(`${props.id}-${engine}`)
          .attr('data-slot', 'slider')
          .class(style.root(compact, position))
          .attrs({
            'data-slider-id': props.id,
            'data-engine': engine,
            'data-radius': props.radius ?? 'rounded',
            'data-value-position': position,
            'data-hovering': String(model.hover !== null),
            'data-hover-tooltip': hoverTooltipShown(model, slider.dragging, position),
            'data-value': String(props.value),
            'data-min': String(limits.min),
            'data-max': String(limits.max),
            'data-step': String(limits.step),
            'data-steps': limits.steps.join(','),
            'data-at-min': String(props.value === limits.min),
            'data-dragging': slider.dragging ? '' : undefined,
            'data-disabled': slider.disabled ? '' : undefined,
          })
          .onMount(
            RunSliderVisuals({}).pipe(
              Mount.map((report) =>
                report._tag === 'Hovered'
                  ? M.HoveredTrack({ value: report.value })
                  : report._tag === 'Measured'
                    ? M.MeasuredTrack({ width: report.width })
                    : report._tag === 'Pressed'
                      ? M.MovedSlider({ value: pressedStep(props.id, limits) ?? props.value })
                      : report._tag === 'Edge'
                        ? M.MovedSlider({ value: props.value })
                        : M.CancelledDrag({ value: report.values[0] ?? props.value }),
              ),
            ),
          )
          .children(
            h.div
              .key('hover-tooltip')
              .attr('data-slot', 'slider-hover-tooltip')
              .class(style.hoverTooltip)
              .attr('aria-hidden', 'true')
              .children(
                h.span
                  .attr('data-slot', 'slider-tooltip-bubble')
                  .class(style.tooltipBubble)
                  .children(format(model.lastHover)),
              ),
            compact && props.showValue !== false && (position === 'left' || position === 'top')
              ? display()
              : null,
            slider
              .control(
                h.div
                  .key('track')
                  .attr('data-slot', 'slider-track')
                  .class(style.track + ' ' + style.control)
                  .style({ '--slider-fraction': String(fraction) }),
              )
              .children(
                slider.thumb({
                  element: h.span.attr('data-slot', 'slider-input').class(style.input),
                  input: h.input.id(`${props.id}-thumb`).attrs({
                    'aria-label': props.label,
                    'aria-valuetext':
                      limits.steps.length || props.formatValue ? formatted : undefined,
                  }),
                }),
                !compact
                  ? h.div
                      .attr('data-slot', 'slider-hover-bar')
                      .class(style.hoverBar)
                      .attr('aria-hidden', 'true')
                  : null,
                compact
                  ? h.div
                      .attr('data-slot', 'slider-pill')
                      .class(style.pill)
                      .attr('aria-hidden', 'true')
                      .style(props.trackStyle ?? {})
                      .children(
                        props.hideFill
                          ? null
                          : h.div.attr('data-slot', 'slider-fill').class(style.fill),
                        h.div.attr('data-slot', 'slider-hover-bar').class(style.hoverBar),
                      )
                  : null,
                compact && props.showSteps ? StepDots(h, limits) : null,
                !compact && props.variant !== 'scrubber'
                  ? h.div
                      .attr('data-slot', 'slider-pips')
                      .class(style.pips)
                      .attr('aria-hidden', 'true')
                      .children(
                        stepValues({ ...limits, steps: [] }).map((value) =>
                          h.span.attr('data-current', String(value === props.value)),
                        ),
                      )
                  : null,
                !compact && props.variant !== 'scrubber'
                  ? h.div
                      .attr('data-slot', 'slider-row-mask')
                      .class(style.rowMask)
                      .attr('aria-hidden', 'true')
                      .children(
                        h.span.children(props.label),
                        h.span.style({ minWidth: valueWidth }).children(formatted),
                      )
                  : null,
                !compact
                  ? h.div
                      .attr('data-slot', 'slider-row-fill')
                      .class(style.rowFill)
                      .attr('aria-hidden', 'true')
                  : null,
                h.div
                  .key('handle')
                  .attr('data-slot', 'slider-handle')
                  .class(style.handle)
                  .attr('aria-hidden', 'true')
                  .children(
                    compact
                      ? h.span
                          .attr('data-slot', 'slider-knob')
                          .class(style.knob)
                          .style({
                            ...(props.thumbColor ? { backgroundColor: props.thumbColor } : {}),
                            ...(props.thumbBorderColor
                              ? { border: `1px solid ${props.thumbBorderColor}` }
                              : {}),
                          })
                      : null,
                    compact && position === 'tooltip' && props.showValue !== false
                      ? h.span
                          .attr('data-slot', 'slider-thumb-tooltip')
                          .class(style.thumbTooltip)
                          .children(
                            h.span
                              .attr('data-slot', 'slider-tooltip-bubble')
                              .class(style.tooltipBubble)
                              .children(formatted),
                          )
                      : null,
                  ),
                !compact
                  ? h.div
                      .attr('data-slot', 'slider-row-labels')
                      .class(style.rowLabels)
                      .attr('aria-hidden', 'true')
                      .children(
                        h.span.children(props.label),
                        h.span.attr('style', `min-width:${valueWidth}`).children(formatted),
                      )
                  : null,
              ),
            compact && props.showValue !== false && (position === 'right' || position === 'bottom')
              ? display()
              : null,
          ),
    });
  },
});

function StepDots<Msg>(h: Html.H<Msg>, limits: Limits) {
  return h.div
    .attr('data-slot', 'slider-step-dots')
    .class(style.stepDots)
    .attr('aria-hidden', 'true')
    .children(
      stepValues(limits).map((value) =>
        h.span.style({ '--dot-fraction': String(fractionOfValue(value, limits.min, limits.max)) }),
      ),
    );
}

// -- the range slider --------------------------------------------------------

export const RangeSliderProps = Schema.Struct({
  ...SliderProps.fields,
  value: Schema.Tuple([Schema.Number, Schema.Number]),
});
export type RangeSliderProps = typeof RangeSliderProps.Type;
const RangeSliderMessage = UiSchema.TaggedEnum({
  MovedSlider: { value: Schema.Tuple([Schema.Number, Schema.Number]) },
  RequestedLowEdit: { value: Schema.Number },
  RequestedHighEdit: { value: Schema.Number },
  HoveredTrack: { value: Schema.NullOr(Schema.Number) },
  MeasuredTrack: { width: Schema.Number },
  CancelledDrag: { value: Schema.Tuple([Schema.Number, Schema.Number]) },
  CompletedWaitBeforeHoverTip: {},
});

/** Fluid keeps a dragged thumb half a knob (10px) short of the other one,
 * so the two never stack and the track can always pull them apart. In
 * steps, rounded as Foldkit's snap rounds it. */
const thumbGap = (limits: Limits, width: number) => {
  if (width <= 0) return 0;
  const span = limits.steps.length ? limits.steps.length - 1 : limits.max - limits.min;
  return Math.max(0, Math.round((span * 10) / Math.max(1, width - 20) / limits.step));
};

/** Fluid's two-thumb slider, always on the compact engine. */
export const RangeSlider = Html.component({
  name: 'FluidRangeSlider',
  props: RangeSliderProps,
  model: Schema.Struct({ ...HoverModel.fields, width: Schema.Number }),
  message: RangeSliderMessage,
  events: RangeSliderEvents,
}).make({
  init: () => ({ ...hoverInit, width: 0 }),
  update: ($, message) => {
    const [low, high] = $.props.value;
    const request = (value: readonly [number, number]) =>
      value[0] === low && value[1] === high
        ? $.model
        : $.emit(RangeSliderEvents.RequestedValue({ value: [value[0], value[1]] }));
    // The kit snaps and clamps both thumbs, so a value off the step grid
    // (upstream's Freq Band starts at 200 on a 20 + 100n grid) comes back
    // changed when only the other thumb moved. Radix leaves an untouched
    // thumb's value as given; so does this.
    const limits = limitsOf($.props);
    const sanitized = (value: number) =>
      limits.steps.length
        ? limits.steps[nearestIndex(value, limits.steps)]!
        : snapAndClamp(value, limits.min, limits.max, limits.step);
    const untouched = ([a, b]: readonly [number, number]): readonly [number, number] => [
      a === sanitized(low) ? low : a,
      b === sanitized(high) ? high : b,
    ];
    return RangeSliderMessage.match(message, {
      MovedSlider: ({ value }) => request(untouched(value)),
      RequestedLowEdit: ({ value }) => request([Math.min(value, high), high]),
      RequestedHighEdit: ({ value }) => request([low, Math.max(value, low)]),
      HoveredTrack: ({ value }) =>
        value === null
          ? $.evolve({ hover: null, hoverTooltip: false })
          : $.model.hover !== null
            ? $.model.hover === value
              ? $.model
              : $.evolve({ hover: value, lastHover: value })
            : $.evolve({ hover: value, lastHover: value }).run(
                WaitBeforeHoverTip.make({}).pipe(
                  Command.map(() => RangeSliderMessage.CompletedWaitBeforeHoverTip()),
                ),
              ),
      MeasuredTrack: ({ width }) => ($.model.width === width ? $.model : $.evolve({ width })),
      CancelledDrag: ({ value }) => request(value),
      CompletedWaitBeforeHoverTip: () =>
        $.model.hover !== null ? $.evolve({ hoverTooltip: true }) : $.model,
    });
  },
  view: (h, model) => {
    const props = h.props;
    const M = RangeSliderMessage;
    const limits = limitsOf(props);
    const position = props.valuePosition ?? 'left';
    const format = (value: number) => props.formatValue?.(value) ?? String(value);
    const valueOf = (
      value: number,
      onEmit: (value: number) => typeof M.Type,
      key: string,
      ariaLabel: string,
    ) =>
      SliderValue(h, {
        key,
        props: {
          value,
          min: props.min,
          max: props.max,
          step: props.step,
          steps: props.steps,
          formatValue: props.formatValue,
          ariaLabel,
        },
        onEmit: { RequestedValue: ({ value }) => onEmit(value) },
      });
    const display = () =>
      h.span
        .key('values')
        .attr('data-slot', 'range-values')
        .class(style.value)
        .children(
          // Ghosts for both ends, each "a – a" with the visible separator's
          // markup, so the cell takes the wider one (a negative min is wider).
          ...[limits.min, limits.max].map((end) =>
            h.span
              .attr('data-slot', 'range-values-sizer')
              .class(style.valueSizer)
              .attr('aria-hidden', 'true')
              .children(
                props.label ? h.span.children(`${props.label}: `) : null,
                format(end),
                h.span
                  .attr('data-slot', 'range-separator')
                  .class(style.rangeSeparator)
                  .children('–'),
                format(end),
              ),
          ),
          h.span
            .attr('data-slot', 'range-values-content')
            .class(style.rangeValuesContent)
            .children(
              props.label
                ? h.span
                    .attr('data-slot', 'slider-value-label')
                    .class(style.valueLabel)
                    .children(h.span.children(props.label), ': ')
                : null,
              valueOf(
                props.value[0],
                (value) => M.RequestedLowEdit({ value }),
                'low',
                'Edit slider value (start)',
              ),
              h.span.attr('data-slot', 'range-separator').class(style.rangeSeparator).children('–'),
              valueOf(
                props.value[1],
                (value) => M.RequestedHighEdit({ value }),
                'high',
                'Edit slider value (end)',
              ),
            ),
        );
    return KitSlider(h, {
      props: {
        value: props.value.map((value) => kitValue(limits, value)),
        ...kitRange(limits),
        thumbCollisionBehavior: 'none',
        minStepsBetweenValues: thumbGap(limits, model.width),
        disabled: props.disabled,
      },
      onEmit: {
        Moved: ({ value }) => {
          const [a = 0, b = 0] = (value as readonly number[]).map((v, index) =>
            keyed(props.id, limits, props.value[index] ?? 0, fromKit(limits, v)),
          );
          const step = pressedStep(props.id, limits);
          if (step === undefined) return M.MovedSlider({ value: [a, b] });
          // The thumb the kit moved takes the step under the pointer, kept on
          // its side of the other thumb.
          const [low, high] = props.value;
          return M.MovedSlider({
            value:
              a !== low ? [Math.min(step, b), b] : high !== b ? [a, Math.max(step, a)] : [a, b],
          });
        },
        Committed: () => undefined,
      },
      view: (slider) =>
        h.div
          .attr('data-range', 'true')
          .attr('data-slot', 'slider')
          .class(style.root(true, position))
          .attrs({
            'data-engine': 'compact',
            'data-radius': props.radius ?? 'rounded',
            'data-value-position': position,
            'data-value': String(props.value[0]),
            'data-high-value': String(props.value[1]),
            'data-min': String(limits.min),
            'data-max': String(limits.max),
            'data-step': String(limits.step),
            'data-steps': limits.steps.join(','),
            'data-hovering': String(model.hover !== null),
            'data-hover-tooltip': hoverTooltipShown(model, slider.dragging, position),
            'data-dragging': slider.dragging ? '' : undefined,
            'data-disabled': slider.disabled ? '' : undefined,
          })
          .onMount(
            RunSliderVisuals({}).pipe(
              Mount.map((report) =>
                report._tag === 'Hovered'
                  ? M.HoveredTrack({ value: report.value })
                  : report._tag === 'Measured'
                    ? M.MeasuredTrack({ width: report.width })
                    : report._tag === 'Pressed'
                      ? M.MovedSlider({ value: pressedRange(props.id, limits, props.value) })
                      : report._tag === 'Edge'
                        ? // Home sends the first thumb to min, End the last to max.
                          M.MovedSlider({
                            value:
                              report.edge === 'min'
                                ? [limits.min, props.value[1]]
                                : [props.value[0], limits.max],
                          })
                        : M.CancelledDrag({
                            value: [
                              report.values[0] ?? props.value[0],
                              report.values[1] ?? props.value[1],
                            ],
                          }),
              ),
            ),
          )
          .children(
            h.div
              .key('hover-tooltip')
              .attr('data-slot', 'slider-hover-tooltip')
              .class(style.hoverTooltip)
              .attr('aria-hidden', 'true')
              .children(
                h.span
                  .attr('data-slot', 'slider-tooltip-bubble')
                  .class(style.tooltipBubble)
                  .children(format(model.lastHover)),
              ),
            props.showValue !== false && (position === 'left' || position === 'top')
              ? display()
              : null,
            slider
              .control(
                h.div
                  .key('track')
                  .attr('data-slot', 'slider-track')
                  .class(style.track + ' ' + style.control),
              )
              .children(
                ...([0, 1] as const).map((index) =>
                  h.div
                    .attr('data-slot', 'range-semantic-track')
                    .class(style.semanticTrack)
                    .children(
                      slider.thumb({
                        index,
                        element: h.span.attr('data-slot', 'slider-input').class(style.input),
                        input: h.input.id(`${props.id}-${index ? 'high' : 'low'}-thumb`).attrs({
                          'aria-label': props.label
                            ? `${props.label} ${index ? 'maximum' : 'minimum'}`
                            : index
                              ? 'Maximum'
                              : 'Minimum',
                          'aria-valuetext':
                            limits.steps.length || props.formatValue
                              ? format(props.value[index])
                              : undefined,
                        }),
                      }),
                    ),
                ),
                h.div
                  .attr('data-slot', 'slider-pill')
                  .class(style.pill)
                  .attr('aria-hidden', 'true')
                  .children(
                    h.div.attr('data-slot', 'slider-fill').class(style.fill),
                    h.div.attr('data-slot', 'slider-hover-bar').class(style.hoverBar),
                  ),
                props.showSteps ? StepDots(h, limits) : null,
                ...props.value.map((value, index) =>
                  h.div
                    .key(`handle-${index}`)
                    .attr('data-slot', 'slider-handle')
                    .class(style.handle)
                    .attrs({ 'data-thumb': String(index), 'aria-hidden': 'true' })
                    .children(
                      h.span.attr('data-slot', 'slider-knob').class(style.knob),
                      position === 'tooltip' && props.showValue !== false
                        ? h.span
                            .attr('data-slot', 'slider-thumb-tooltip')
                            .class(style.thumbTooltip)
                            .children(
                              h.span
                                .attr('data-slot', 'slider-tooltip-bubble')
                                .class(style.tooltipBubble)
                                .children(format(value)),
                            )
                        : null,
                    ),
                ),
              ),
            props.showValue !== false && (position === 'right' || position === 'bottom')
              ? display()
              : null,
          ),
    });
  },
});
