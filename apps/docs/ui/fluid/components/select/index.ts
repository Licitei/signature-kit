import * as popupStyle from '../popup/classes';
import { Component, UiSchema, type View } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Select as KitSelect } from '@effect/ui-kit';
import { Schema } from 'effect';
import { domMount } from '../dom-mount';
import { PopupVisuals, RowContent } from '../popup';
import * as classes from './classes';
import { mountSelectKeys } from './behaviour';
import { path, svg } from '../svg';

export const SelectItem = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  disabled: Schema.optional(Schema.Boolean),
  group: Schema.optional(Schema.String),
});
export type SelectItem = typeof SelectItem.Type;

export const FluidSelectProps = Schema.Struct({
  /** The trigger's id, for a label's `for`. */
  id: Schema.optional(Schema.String),
  items: Schema.Array(SelectItem),
  value: Schema.optional(Schema.String),
  defaultValue: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
  label: Schema.String,
  placeholder: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  readOnly: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.Literals(['bordered', 'borderless'])),
  size: Schema.optional(Schema.Literals(['default', 'compact'])),
  radius: Schema.optional(Schema.Literals(['rounded', 'pill', 'sharp'])),
  name: Schema.optional(Schema.String),
  form: Schema.optional(Schema.String),
  /** Where the list opens against the trigger, `bottom-start` by default. */
  placement: Schema.optional(Schema.String),
});
export type FluidSelectProps = typeof FluidSelectProps.Type;

const FluidSelectMessage = UiSchema.TaggedEnum({
  RequestedOpenSelect: {},
  RequestedCloseSelect: {},
  PickedSelect: { value: Schema.String },
});
export const FluidSelectEvents = UiSchema.TaggedEnum({
  Picked: { value: Schema.String },
  /** The list opened or closed, by any cause. */
  OpenChanged: { open: Schema.Boolean },
});

/** Arrows that skip disabled rows, as Radix and Foldkit do. */
export const SelectKeys = domMount('SelectKeys', mountSelectKeys);

const placementOf = (placement: string | undefined) => {
  const [side, align] = (placement ?? 'bottom-start').split('-');
  return {
    side: (side ?? 'bottom') as 'top' | 'right' | 'bottom' | 'left',
    align: (align ?? 'center') as 'start' | 'center' | 'end',
  };
};

/** Owns whether the list is open; the caller owns the value and stores
 * `Picked`. `Select` below draws Fluid's markup over the parts. */
export const FluidSelect = Html.component({
  name: 'FluidSelect',
  props: FluidSelectProps,
  model: Schema.Struct({ open: Schema.Boolean, value: Schema.NullOr(Schema.String) }),
  message: FluidSelectMessage,
  events: FluidSelectEvents,
}).make({
  init: ({ props }) => ({ open: false, value: props.defaultValue ?? null }),
  update: ($, message) =>
    FluidSelectMessage.match(message, {
      RequestedOpenSelect: () =>
        $.evolve({ open: true }).emit(FluidSelectEvents.OpenChanged({ open: true })),
      RequestedCloseSelect: () =>
        $.evolve({ open: false }).emit(FluidSelectEvents.OpenChanged({ open: false })),
      PickedSelect: ({ value }) => $.evolve({ value }).emit(FluidSelectEvents.Picked({ value })),
    }),
  parts: (p, model) => {
    const props = p.props;
    const value = props.value ?? (props.defaultValue === undefined ? null : model.value);
    return p.child(KitSelect, {
      props: {
        open: model.open,
        items: props.items.map(({ value, label, disabled }) => ({ value, label, disabled })),
        value,
        required: props.required,
        disabled: props.disabled,
        readOnly: props.readOnly,
        name: props.name,
        form: props.form,
        id: props.id,
        modal: false,
        // The kit also runs its final focus when props change while closed
        // (a shuffle changing the value), pulling focus to the trigger. The
        // key runtime returns focus on a real close instead (popup/keys.ts).
        finalFocus: false,
        alignItemWithTrigger: false,
        sideOffset: 6,
        collisionPadding: 8,
        ...placementOf(props.placement),
      },
      onEmit: {
        RequestedOpen: () => FluidSelectMessage.RequestedOpenSelect(),
        RequestedClose: () => FluidSelectMessage.RequestedCloseSelect(),
        Picked: ({ value }) =>
          typeof value === 'string' ? FluidSelectMessage.PickedSelect({ value }) : undefined,
        Settled: () => undefined,
      },
      parts: (select) => ({ ...select, value, open: model.open, popupId: p.id('popup') }),
    });
  },
});

type SelectParts = Component.Headless.Parts<typeof FluidSelect>;

export interface SelectOptions<Msg> {
  readonly key?: string;
  readonly props: FluidSelectProps;
  readonly onPick: (value: string) => Msg;
  readonly icon?: View.Content<Msg>;
  readonly itemIcon?: (item: SelectItem) => View.Content<Msg> | undefined;
  readonly valueContent?: View.Content<Msg> | string;
  /** Hears the list open and close. */
  readonly onOpenChange?: (open: boolean) => Msg | undefined;
  /** Content between the current value and chevron, such as a shortcut chip. */
  readonly triggerTrailing?: View.Children<Msg, never>;
}

const chevron = <Msg>(props: Parameters<typeof classes.chevron>[0]) =>
  svg<Msg>()
    .class(classes.chevron(props))
    .attr('data-slot', 'select-chevron')
    .attrs({
      'aria-hidden': 'true',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    })
    .children(path<Msg>().attr('d', 'm6 9 6 6 6-6'));

function layout<Msg>(h: Html.H<Msg>, select: SelectParts, options: SelectOptions<Msg>) {
  const { props } = options;
  const selected = props.items.find((item) => item.value === select.value);
  const groups = [...new Set(props.items.map((item) => item.group ?? ''))];
  return h.div
    .class(classes.field)
    .attr('data-slot', 'select-field')
    .onMount(SelectKeys({}))
    .children(
      h.div
        .class(classes.root)
        .attr('data-slot', 'select')
        .attrs({
          'data-size': props.size ?? 'default',
          'data-radius': props.radius ?? 'rounded',
          'data-variant': props.variant ?? 'bordered',
          'data-invalid': props.error ? '' : undefined,
          'data-disabled': props.disabled ? '' : undefined,
        })
        .children(
          select
            .trigger(
              h.button
                .class(classes.trigger(props))
                .attr('data-slot', 'select-trigger')
                .attrs({
                  'data-state': select.open ? 'open' : 'closed',
                  'aria-label': props.label,
                  'data-placeholder': selected ? undefined : '',
                  'data-invalid': props.error ? '' : undefined,
                }),
            )
            .children(
              h.span
                .class(classes.contents(props))
                .attr('data-slot', 'select-trigger-content')
                .children(
                  options.icon
                    ? h.span
                        .class(classes.icon(props))
                        .attr('data-slot', 'select-icon')
                        .attr('aria-hidden', 'true')
                        .children(options.icon)
                    : null,
                  h.span
                    .class(classes.value)
                    .attr('data-slot', 'select-value')
                    .children(
                      options.valueContent ?? selected?.label ?? props.placeholder ?? 'Select…',
                    ),
                  ...(options.triggerTrailing ?? []),
                  chevron<Msg>(props),
                ),
            ),
        ),
      select.backdrop(
        h.div.attr('data-popup-backdrop', '').class(popupStyle.shield).attrs({
          'aria-hidden': 'true',
          'data-slot': 'popup-shield',
          'data-shield-for': select.popupId,
        }),
      ) ?? null,
      select
        .positioner(h.div.attr('data-popup-positioner', '').class(popupStyle.positioner))
        .children(
          select
            .popup(
              h.div
                .id(select.popupId)
                .attr('data-popup', '')
                .class(popupStyle.panel, classes.popup)
                .attrs({
                  'data-shield-key': select.popupId,
                  'aria-label': props.label,
                  'data-size': props.size ?? 'default',
                  'data-radius': props.radius === 'sharp' ? 'sharp' : 'rounded',
                }),
            )
            .children(
              h.div
                .attr('data-popup-viewport', '')
                .class(popupStyle.viewport, 'scroll-fade')
                .onMount(PopupVisuals({}))
                .children(
                  groups.flatMap((group, index) => {
                    const rows = props.items
                      .filter((item) => (item.group ?? '') === group)
                      .map((item) =>
                        select
                          .item({
                            element: h.div.attr('data-popup-row', '').class(popupStyle.row),
                            value: item.value,
                          })
                          .children(
                            RowContent(h, {
                              label: item.label,
                              icon: options.itemIcon?.(item),
                              check: true,
                            }),
                          ),
                      );
                    return [
                      index > 0
                        ? select.separator(
                            h.div
                              .key(`separator-${group}`)
                              .attr('data-popup-separator', '')
                              .class(popupStyle.separator),
                          )
                        : null,
                      select
                        .group({ element: h.div.key(`group-${group}`), group })
                        .children(
                          group
                            ? select
                                .groupLabel({ element: h.div, group })
                                .children(
                                  h.span
                                    .attr('data-popup-heading', '')
                                    .class(popupStyle.heading)
                                    .children(group),
                                )
                            : null,
                          rows,
                        ),
                    ];
                  }),
                ),
            ),
        ),
      props.error
        ? h.span.class(classes.error).attr('data-slot', 'select-error').children(props.error)
        : null,
    );
}

/** A Fluid select: a trigger showing the value and a grouped list. */
export function Select<Msg>(h: Html.H<Msg>, options: SelectOptions<Msg>) {
  return FluidSelect(h, {
    key: options.key,
    props: options.props,
    onEmit: {
      Picked: ({ value }) => options.onPick(value),
      OpenChanged: ({ open }) => options.onOpenChange?.(open),
    },
    view: (select) => layout(h, select, options),
  });
}
