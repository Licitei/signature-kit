import * as classes from './classes';
import type { Html } from '@effect/ui/html';
import { Checkbox as KitCheckbox, type ButtonElement } from '@effect/ui-kit';
import { domMount } from '../dom-mount';
import { path, svg } from '../svg';
import { mountControlKeys } from './keys';

export interface CheckboxProps<Msg> {
  readonly id: string;
  readonly label: string;
  readonly checked?: boolean;
  readonly defaultChecked?: boolean;
  readonly required?: boolean;
  readonly indeterminate?: boolean;
  readonly onToggle: (checked: boolean) => Msg;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly name?: string;
  readonly value?: string;
  readonly size?: 'default' | 'compact';
  readonly radius?: 'rounded' | 'pill' | 'sharp';
}

const check = <Msg>(indeterminate: boolean | undefined, className: string) =>
  svg<Msg>()
    .class(className)
    .attrs({
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    })
    .children(
      path<Msg>().attrs({ d: indeterminate ? 'M7 12H17' : 'M6 12L10 16L18 8', pathLength: '1' }),
    );

function nativeCheckbox<Msg>(h: Html.H<Msg>, props: CheckboxProps<Msg>) {
  const look = { ...props, checked: false };
  return h.label
    .class(classes.nativeRow(look, props.disabled))
    .attr('data-slot', 'checkbox-row')
    .children(
      h.input
        .id(props.id)
        .class(classes.nativeInput)
        .attrs({
          type: 'checkbox',
          checked: props.defaultChecked ? '' : undefined,
          name: props.name,
          value: props.value ?? 'on',
          required: props.required ? '' : undefined,
          'aria-readonly': props.readOnly ? 'true' : undefined,
        })
        .disabled(!!props.disabled)
        .on('click', () => undefined, { preventDefault: !!props.readOnly })
        .on('change', ({ checked }) => props.onToggle(checked)),
      h.span
        .class(classes.glyph(look), classes.nativeGlyph)
        .attr('aria-hidden', 'true')
        .children(
          h.span.class(classes.border(look)).attr('data-slot', 'checkbox-border'),
          check<Msg>(false, classes.check(look)),
        ),
      h.span
        .class(classes.label(look), classes.nativeLabel, 'text-site-body')
        .children(props.label),
    );
}

/** A labelled checkbox row, as CheckboxGroup lists them. */
export function Checkbox<Msg>(h: Html.H<Msg>, options: CheckboxProps<Msg>) {
  if (options.checked === undefined) return nativeCheckbox(h, options);
  const props = { ...options, checked: options.checked };
  return KitCheckbox(h, {
    key: props.id,
    props: {
      checked: props.checked,
      indeterminate: props.indeterminate,
      disabled: props.disabled,
      readOnly: props.readOnly,
      name: props.required ? undefined : props.name,
      value: props.required ? undefined : props.name ? props.value : undefined,
      required: props.required,
    },
    onEmit: { Toggled: ({ checked }) => props.onToggle(checked) },
    view: (checkbox) =>
      h.div.attr('data-slot', 'checkbox-item').children(
        checkbox
          .root(
            h.button
              .id(props.id)
              .class(classes.row(props))
              .attr('data-slot', 'checkbox-row')
              .attrs({
                'data-size': props.size,
                'data-radius': props.radius,
                'aria-labelledby': `${props.id}-label`,
                tabindex: '0',
              }),
          )
          .children(
            h.span
              .class(classes.glyph(props))
              .attr('data-slot', 'checkbox-glyph')
              .attr('aria-hidden', 'true')
              .children(
                h.span.class(classes.border(props)).attr('data-slot', 'checkbox-border'),
                check<Msg>(props.indeterminate, classes.check(props)).attr(
                  'data-slot',
                  'checkbox-check',
                ),
              ),
            h.span
              .id(`${props.id}-label`)
              .class(classes.label(props))
              .attr('data-slot', 'checkbox-label')
              .children(
                h.span
                  .class(classes.sizer)
                  .attr('data-slot', 'checkbox-sizer')
                  .style({ fontVariationSettings: classes.semibold })
                  .attr('aria-hidden', 'true')
                  .children(props.label),
                h.span
                  .class(classes.text(props))
                  .attr('data-slot', 'checkbox-text')
                  .style({ fontVariationSettings: classes.weight(props) })
                  .children(props.label),
              ),
          ),
        props.required
          ? h.input
              .class('sr-only')
              .attrs({
                type: 'checkbox',
                'aria-hidden': 'true',
                tabindex: '-1',
                required: '',
                name: props.name,
                value: props.value ?? 'on',
              })
              .checked(props.checked)
              .disabled(!!props.disabled)
          : null,
      ),
  });
}

/** Enter clicks a checkbox inside a choice card; elsewhere it does nothing. */
export const ControlKeys = domMount('ControlKeys', mountControlKeys);

export interface CheckboxControlProps<Msg> extends Omit<
  CheckboxProps<Msg>,
  'label' | 'defaultChecked'
> {
  readonly checked: boolean;
  readonly invalid?: boolean;
  readonly required?: boolean;
  readonly ariaLabel?: string;
  /** Another part's builder, such as `field.control(h.button)`. */
  readonly element?: ButtonElement<Msg>;
}

/** A standalone control, composed with Field's label; `Checkbox` is the full
 * labelled row. */
export function CheckboxControl<Msg>(h: Html.H<Msg>, props: CheckboxControlProps<Msg>) {
  return KitCheckbox(h, {
    key: props.id,
    props: {
      checked: props.checked,
      indeterminate: props.indeterminate,
      disabled: props.disabled,
      readOnly: props.readOnly,
    },
    onEmit: { Toggled: ({ checked }) => props.onToggle(checked) },
    view: (checkbox) => {
      const control = checkbox
        .root(
          (props.element ?? h.button)
            .id(props.id)
            .class(classes.control(props))
            .attr('data-state', classes.state(props))
            .attrs({
              'data-slot': 'checkbox',
              'data-size': props.size ?? 'default',
              'data-radius': props.radius ?? 'rounded',
              tabindex: props.disabled ? '-1' : '0',
              'aria-invalid': props.invalid ? 'true' : undefined,
              'aria-label': props.ariaLabel,
              // Field's label takes `${id}-label`, as Foldkit's primitive pointed at.
              'aria-labelledby': `${props.id}-label`,
            })
            .onMount(ControlKeys({})),
        )
        .children(
          check<Msg>(props.indeterminate, classes.check(props, true))
            .attr('data-slot', 'checkbox-control-check')
            .attr('aria-hidden', 'true'),
        );
      if (!props.name && !props.required) return control;
      return h.span
        .class('contents')
        .attr('data-slot', 'checkbox-control-root')
        .children(
          control,
          h.input
            .class('sr-only')
            .attr('data-slot', 'checkbox-form-mirror')
            .attrs({
              type: 'checkbox',
              'aria-hidden': 'true',
              tabindex: '-1',
              value: props.value ?? 'on',
              name: props.name,
            })
            .checked(props.checked)
            .disabled(!!props.disabled)
            .attr('required', props.required ? '' : undefined),
        );
    },
  });
}
