import { Component, Mount } from '@effect/ui';
import type { Html } from '@effect/ui/html';
import { Input as KitInput, type InputElement } from '@effect/ui-kit';
import { Effect, Schema } from 'effect';
import { Icon } from '../icons';
import { mountInputEnhancements } from './behaviour';
import * as classes from './classes';

export interface InputProps<Msg> {
  readonly id: string;
  readonly value?: string;
  readonly defaultValue?: string;
  readonly onInput?: (value: string) => Msg;
  readonly onFiles?: (files: readonly File[]) => Msg;
  readonly type?: string;
  readonly placeholder?: string;
  readonly name?: string;
  readonly ariaLabel?: string;
  readonly describedBy?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly invalid?: boolean;
  readonly required?: boolean;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number | 'any';
  readonly maxLength?: number;
  readonly autoComplete?: string;
  readonly accept?: string;
  readonly multiple?: boolean;
  readonly size?: 'default' | 'compact';
  readonly radius?: 'rounded' | 'pill' | 'sharp';
  readonly icons?: string;
  /** Another part's builder, such as `field.control(h.input)`. */
  readonly element?: InputElement<Msg>;
}

/** Number steppers or the file-chosen flag, on the wrapper of that kind. */
export const InputEnhancements = Mount.make(
  'InputEnhancements',
  { args: { kind: Schema.Literals(['number', 'file']) } },
  (wrapper: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => mountInputEnhancements(wrapper)),
      (cleanup) => Effect.sync(cleanup),
    ).pipe(Effect.andThen(Effect.never), Effect.as(Component.noop)),
);

/** The bare control: the native input with Fluid's surface. A number gets
 * steppers and a file input an icon, inside a wrapper. */
export function Input<Msg>(h: Html.H<Msg>, props: InputProps<Msg>) {
  const type = props.type ?? 'text';
  const attributes = (element: InputElement<Msg>) =>
    element
      .id(props.id)
      .class(classes.field(props))
      .style({ fontVariationSettings: classes.weight })
      .attrs({
        type,
        'data-slot': 'input',
        'data-size': props.size ?? 'default',
        'data-radius': props.radius ?? 'rounded',
        placeholder: props.placeholder,
        name: props.name,
        'aria-label': props.ariaLabel,
        'aria-describedby': props.describedBy,
        'aria-invalid': props.invalid ? 'true' : undefined,
        'data-invalid': props.invalid ? '' : undefined,
        readonly: props.readOnly ? '' : undefined,
        'data-readonly': props.readOnly ? '' : undefined,
        required: props.required ? '' : undefined,
        min: props.min === undefined ? undefined : String(props.min),
        max: props.max === undefined ? undefined : String(props.max),
        step: props.step === undefined ? undefined : String(props.step),
        maxlength: props.maxLength === undefined ? undefined : String(props.maxLength),
        autocomplete: props.autoComplete,
        accept: props.accept,
        multiple: props.multiple ? '' : undefined,
      });
  const base = attributes(props.element ?? h.input);
  // A file input has no controlled value: the browser keeps the choice.
  const control =
    type === 'file'
      ? base
          .disabled(!!props.disabled)
          .attr('data-disabled', props.disabled ? '' : undefined)
          .on('change', ({ files }) => (props.onFiles ? props.onFiles(files) : undefined))
      : props.value === undefined
        ? base
            .attr('value', props.defaultValue)
            .disabled(!!props.disabled)
            .attr('data-disabled', props.disabled ? '' : undefined)
            .on('input', ({ value }) =>
              !props.disabled && !props.readOnly ? props.onInput?.(value) : undefined,
            )
        : KitInput(h, {
            element: base,
            props: { value: props.value, disabled: props.disabled },
            onUpdate:
              props.onInput && !props.readOnly ? ({ value }) => props.onInput!(value) : undefined,
          });
  if (type !== 'file' && type !== 'number') return control;
  return h.span
    .class(classes.wrapper)
    .attr('data-slot', `input-${type}`)
    .attrs({
      'data-kind': type,
      'data-size': props.size ?? 'default',
      'data-radius': props.radius ?? 'rounded',
    })
    .onMount(InputEnhancements({ kind: type }))
    .children(
      type === 'file'
        ? h.span
            .class(classes.fileIcon(props))
            .attr('data-slot', 'input-file-icon')
            .attr('aria-hidden', 'true')
            .children(Icon<Msg>('file', props.icons))
        : null,
      control,
      type === 'number'
        ? h.span
            .class(classes.steps)
            .attr('data-slot', 'input-steps')
            .style({ right: classes.inset(props) + 'px' })
            .children(
              ([-1, 1] as const).map((direction) =>
                h.button
                  .key(String(direction))
                  .class(classes.step(props))
                  .attr('data-slot', 'input-step')
                  .style({ borderRadius: classes.stepRadius(props) })
                  .attrs({
                    type: 'button',
                    tabindex: '-1',
                    'data-input-step': String(direction),
                    'aria-label': direction === 1 ? 'Increase' : 'Decrease',
                  })
                  .disabled(!!props.disabled || !!props.readOnly)
                  .children(Icon<Msg>(direction === 1 ? 'plus' : 'minus', props.icons)),
              ),
            )
        : null,
    );
}
