import type { View } from '@effect/ui';
import type { Html } from '@effect/ui/html';
import { domMount } from '../dom-mount';
import { Icon } from '../icons';
import { linkDescriptions } from './behaviour';
import * as classes from './classes';

export type Orientation = 'vertical' | 'horizontal' | 'responsive';
export interface FieldParts<Msg, C extends View.Children<Msg> = []> {
  readonly children?: C;
  readonly size?: 'default' | 'compact';
  readonly radius?: 'rounded' | 'pill' | 'sharp';
}
const shape = (props: { readonly size?: string; readonly radius?: string }) => ({
  'data-size': props.size,
  'data-radius': props.radius,
});

/** Points this field's control at its own descriptions and errors. */
export const FieldDescriptions = domMount('FieldDescriptions', linkDescriptions);

/** Each part returns its builder, so callers chain attributes and handlers. */
export function Field<Msg, C extends View.Children<Msg> = []>(
  h: Html.H<Msg>,
  props: FieldParts<Msg, C> & {
    readonly orientation?: Orientation;
    readonly invalid?: boolean;
    readonly label?: string;
  },
) {
  return h.div
    .class(classes.root(props))
    .attrs({
      'data-slot': 'field',
      'data-orientation': props.orientation ?? 'vertical',
      'data-invalid': String(!!props.invalid),
      ...shape(props),
      role: props.label ? 'group' : undefined,
      'aria-label': props.label,
    })
    .onMount(FieldDescriptions({}))
    .children(props.children ?? []);
}

const slot = <Msg, C extends View.Children<Msg>>(
  builder: Html.H<Msg>['div'],
  className: string,
  name: string,
  props: FieldParts<Msg, C>,
) =>
  builder
    .class(className)
    .attrs({ 'data-slot': name, ...shape(props) })
    .children(props.children ?? []);

export const FieldGroup = <Msg, C extends View.Children<Msg> = []>(
  h: Html.H<Msg>,
  props: FieldParts<Msg, C>,
) => slot(h.div, classes.group, 'field-group', props);

export const FieldContent = <Msg, C extends View.Children<Msg> = []>(
  h: Html.H<Msg>,
  props: FieldParts<Msg, C>,
) => slot(h.div, classes.content, 'field-content', props);

export const FieldTitle = <Msg, C extends View.Children<Msg> = []>(
  h: Html.H<Msg>,
  props: FieldParts<Msg, C>,
) =>
  h.div
    .class(classes.title(props))
    .style({ fontVariationSettings: classes.normal })
    .attrs({ 'data-slot': 'field-title', ...shape(props) })
    .children(props.children ?? []);

export function FieldSet<Msg, C extends View.Children<Msg> = []>(
  h: Html.H<Msg>,
  props: FieldParts<Msg, C> & { readonly disabled?: boolean },
) {
  return h.fieldset
    .class(classes.set)
    .attrs({ 'data-slot': 'field-set', ...shape(props) })
    .disabled(!!props.disabled)
    .children(props.children ?? []);
}

export function FieldLegend<Msg, C extends View.Children<Msg> = []>(
  h: Html.H<Msg>,
  props: FieldParts<Msg, C> & { readonly variant?: 'legend' | 'label' },
) {
  return h.legend
    .class(classes.legend(props))
    .style({ fontVariationSettings: props.variant === 'label' ? classes.normal : classes.semibold })
    .attrs({
      'data-slot': 'field-legend',
      'data-variant': props.variant ?? 'legend',
      ...shape(props),
    })
    .children(props.children ?? []);
}

export function FieldLabel<Msg, C extends View.Children<Msg> = []>(
  h: Html.H<Msg>,
  props: FieldParts<Msg, C> & { readonly htmlFor?: string },
) {
  return h.label
    .class(classes.label(props))
    .style({ fontVariationSettings: classes.normal })
    .attrs({
      'data-slot': 'field-label',
      ...shape(props),
      for: props.htmlFor,
      id: props.htmlFor ? `${props.htmlFor}-label` : undefined,
    })
    .children(props.children ?? []);
}

export function FieldDescription<Msg, C extends View.Children<Msg> = []>(
  h: Html.H<Msg>,
  props: FieldParts<Msg, C> & { readonly id: string },
) {
  return h.p
    .id(props.id)
    .class(classes.description(props))
    .style({ fontVariationSettings: classes.normal })
    .attrs({ 'data-slot': 'field-description', ...shape(props) })
    .children(props.children ?? []);
}

export function errorMessages(
  errors: readonly ({ readonly message?: string } | undefined)[],
): readonly string[] {
  return [...new Set(errors.flatMap((error) => (error?.message ? [error.message] : [])))];
}

/** The field's errors, from children or from validation `errors`; nothing
 * when there are none. */
export function FieldError<Msg, C extends View.Children<Msg> = []>(
  h: Html.H<Msg>,
  props: FieldParts<Msg, C> & {
    readonly id: string;
    readonly errors?: readonly ({ readonly message?: string } | undefined)[];
    readonly icons?: string;
  },
) {
  const messages = errorMessages(props.errors ?? []);
  const children = props.children ?? [];
  if (!children.length && !messages.length) return null;
  return h.div
    .id(props.id)
    .class(classes.error(props))
    .style({ fontVariationSettings: classes.normal })
    .attrs({ 'data-slot': 'field-error', role: 'alert', ...shape(props) })
    .children(
      h.span
        .class(classes.errorIcon(props))
        .attr('aria-hidden', 'true')
        .children(Icon<Msg>('circle-alert', props.icons)),
      h.div
        .class('min-w-0')
        .children(
          children.length
            ? children
            : messages.length > 1
              ? [
                  h.ul
                    .class('m-0 flex list-none flex-col gap-1 p-0')
                    .children(messages.map((message) => h.li(message))),
                ]
              : [messages[0]!],
        ),
    );
}

export function FieldSeparator<Msg, C extends View.Children<Msg> = []>(
  h: Html.H<Msg>,
  props: FieldParts<Msg, C>,
) {
  const children = props.children ?? [];
  return h.div
    .class(classes.separator)
    .attrs({ 'data-slot': 'field-separator', ...shape(props) })
    .children(
      h.div.class(classes.line).attr('aria-hidden', 'true'),
      children.length
        ? h.span
            .class(classes.separatorText(props))
            .style({ fontVariationSettings: classes.normal })
            .children(children)
        : null,
    );
}
