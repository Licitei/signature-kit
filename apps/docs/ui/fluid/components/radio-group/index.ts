import type { Html } from '@effect/ui/html';
import { RadioGroup as KitRadioGroup } from '@effect/ui-kit';
import { domMount } from '../dom-mount';
import { mountRadioGroup } from './behaviour';
import * as classes from './classes';

export interface RadioItem {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly attributes?: Readonly<Record<string, string>>;
}
export interface RadioGroupProps<Msg> {
  readonly items: readonly RadioItem[];
  readonly value?: string;
  readonly label: string;
  readonly onPick: (value: string) => Msg;
  readonly size?: 'default' | 'compact';
  readonly radius?: 'rounded' | 'pill' | 'sharp';
  readonly disabled?: boolean;
  readonly name?: string;
  readonly key?: string;
}

/** The kit moves focus and picks on both arrow axes, so no extra keys. */
export const RadioBehaviour = domMount('RadioBehaviour', (root: HTMLElement) =>
  mountRadioGroup(root, { horizontalKeys: false }),
);

/** A labelled vertical list of radios with Fluid's sliding selection. */
export function RadioGroup<Msg>(h: Html.H<Msg>, props: RadioGroupProps<Msg>) {
  return KitRadioGroup(h, {
    key: props.key,
    props: {
      value: props.value ?? null,
      items: props.items.map(({ value, disabled }) => ({ value, disabled })),
      disabled: props.disabled,
      name: props.name,
    },
    onEmit: { Picked: ({ value }) => props.onPick(value) },
    view: (radioGroup) =>
      radioGroup
        .root(
          h.div
            .class(classes.groupClass)
            .attrs({
              'aria-label': props.label,
              'aria-orientation': 'vertical',
              'data-size': props.size ?? 'default',
              'data-radius': props.radius ?? 'rounded',
            })
            .onMount(RadioBehaviour({})),
        )
        .children(
          props.items.map((item) =>
            radioGroup
              .radio({
                element: h.button
                  .key(item.value)
                  .attrs(item.attributes ?? {})
                  .class(classes.row(props, item.className)),
                value: item.value,
              })
              .children(
                h.span
                  .class(classes.glyph(props))
                  .attr('aria-hidden', 'true')
                  .children(
                    h.span.class(classes.border(item.value === props.value)),
                    h.span
                      .class(classes.dot)
                      .attr('data-slot', 'radio-dot')
                      .children(h.span.class(classes.dotFill(props))),
                  ),
                h.span.class(classes.label(props)).children(
                  h.span
                    .class(classes.sizer)
                    .style({ fontVariationSettings: classes.semibold })
                    .attr('aria-hidden', 'true')
                    .children(item.label),
                  h.span
                    .class(classes.text(item.value === props.value))
                    .style({ fontVariationSettings: classes.weight(item.value === props.value) })
                    .children(item.label),
                ),
              ),
          ),
        ),
  });
}
