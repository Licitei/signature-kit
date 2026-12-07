import type { Html } from '@effect/ui/html';
import { textareaClass, normalWeight } from './classes';

export interface TextareaProps<Msg> {
  readonly id?: string;
  readonly value?: string;
  readonly defaultValue?: string;
  readonly rows?: number;
  readonly cols?: number;
  readonly onInput?: (value: string) => Msg;
  readonly placeholder?: string;
  readonly name?: string;
  readonly className?: string;
  readonly ariaLabel?: string;
  readonly describedBy?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly invalid?: boolean;
  readonly required?: boolean;
  readonly maxLength?: number;
  readonly size?: 'default' | 'compact';
  readonly radius?: 'rounded' | 'pill' | 'sharp';
}

export function Textarea<Msg>(h: Html.H<Msg>, props: TextareaProps<Msg>) {
  const textarea = h.textarea
    .class(textareaClass(props.size, props.radius, props.className))
    .style({ fontVariationSettings: normalWeight })
    .attrs({
      id: props.id,
      rows: props.rows === undefined ? undefined : String(props.rows),
      cols: props.cols === undefined ? undefined : String(props.cols),
      'data-slot': 'textarea',
      'data-size': props.size ?? 'default',
      'data-radius': props.radius ?? 'rounded',
      readonly: props.readOnly ? '' : undefined,
      'aria-invalid': props.invalid ? 'true' : undefined,
      name: props.name,
      'aria-label': props.ariaLabel,
      'aria-describedby': props.describedBy,
      placeholder: props.placeholder,
      required: props.required ? '' : undefined,
      maxlength: props.maxLength === undefined ? undefined : String(props.maxLength),
    })
    .disabled(!!props.disabled);
  const { onInput } = props;
  const control =
    props.value !== undefined
      ? textarea.value(props.value)
      : props.defaultValue === undefined
        ? textarea
        : textarea.prop('defaultValue', props.defaultValue);
  return onInput && !props.disabled && !props.readOnly
    ? control.on('input', ({ value }) => onInput(value))
    : control;
}
