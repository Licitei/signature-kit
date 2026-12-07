import { KeyCaps } from '../key-cap';
import { ariaKeyShortcuts } from '../key-cap/keys';
import type { View } from '@effect/ui';
import type { Html } from '@effect/ui/html';
import { Button as KitButton, type ButtonElement } from '@effect/ui-kit';
import { circle, g, svg } from '../svg';
import {
  buttonClass,
  buttonSize,
  buttonActive,
  type PopupType,
  surfaceClass,
  contentClass,
  reservedClass,
  spinnerClass,
  turnClass,
  breatheClass,
  renderedIconClass,
  iconOnlyClass,
  labelClass,
  type Variant,
  type Size,
} from './classes';
export { buttonClass, type Variant, type Size } from './classes';
export interface ButtonProps<Msg> {
  readonly children: View.Input<Msg>;
  readonly onPress?: Msg;
  readonly variant?: Variant;
  readonly size?: Size;
  readonly radius?: 'rounded' | 'pill' | 'sharp';
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly active?: boolean;
  readonly 'aria-expanded'?: boolean | 'true' | 'false';
  readonly 'aria-haspopup'?: PopupType;
  readonly type?: 'button' | 'submit' | 'reset';
  readonly label?: string;
  readonly leadingIcon?: View.Content<Msg>;
  readonly trailingIcon?: View.Content<Msg>;
  readonly shortcut?: string | readonly string[];
  readonly className?: string;
}

/** The Fluid button's state attributes, for a native button another part
 * may own. */
export function buttonAttributes<Msg>(props: ButtonProps<Msg>) {
  const size = buttonSize(props.size);
  const iconOnly = size === 'icon' || size === 'icon-compact';
  return {
    'data-variant': props.variant ?? 'primary',
    'data-size': size,
    'data-radius': props.radius ?? 'rounded',
    'data-active': String(
      buttonActive(props.active, props['aria-expanded'], props['aria-haspopup']),
    ),
    ...(props['aria-expanded'] !== undefined
      ? { 'aria-expanded': `${props['aria-expanded']}` as const }
      : {}),
    ...(props['aria-haspopup'] !== undefined
      ? { 'aria-haspopup': `${props['aria-haspopup']}` as const }
      : {}),
    'data-loading': String(!!props.loading),
    'aria-busy': props.loading ? ('true' as const) : undefined,
    ...(!iconOnly && props.shortcut?.length
      ? { 'aria-keyshortcuts': ariaKeyShortcuts(props.shortcut) }
      : {}),
    'aria-label': props.label,
    'data-leading': !iconOnly && props.leadingIcon ? '' : undefined,
    'data-trailing': !iconOnly && props.trailingIcon ? '' : undefined,
    tabindex: '0',
  };
}

/** The Fluid button's background and content, with the spinner while loading. */
export function ButtonContent<Msg>(h: Html.H<Msg>, props: ButtonProps<Msg>) {
  const size = buttonSize(props.size);
  const iconOnly = size === 'icon' || size === 'icon-compact';
  const iconSize = size === 'compact' || size === 'icon-compact' ? '14' : '16';
  const active = buttonActive(props.active, props['aria-expanded'], props['aria-haspopup']);
  const content: View.Input<Msg> = iconOnly
    ? props.children
    : [
        props.leadingIcon
          ? h.span
              .class(renderedIconClass(iconSize === '14', !!props.loading))
              .children(props.leadingIcon)
          : null,
        h.span.class(labelClass).children(props.children),
        props.trailingIcon
          ? h.span
              .class(renderedIconClass(iconSize === '14', !!props.loading))
              .children(props.trailingIcon)
          : null,
        props.shortcut?.length
          ? KeyCaps(h, {
              keys: props.shortcut,
              tone: (props.variant ?? 'primary') === 'primary' ? 'inverted' : 'default',
            }).attr('aria-hidden', 'true')
          : null,
      ];
  return [
    h.span.class(surfaceClass({ ...props, active })).attr('aria-hidden', 'true'),
    h.span.class(contentClass).children(
      props.loading
        ? h.span.class(reservedClass).children(content)
        : iconOnly
          ? h.span.class(iconOnlyClass).children(content)
          : content,
      props.loading
        ? h.span
            .class(spinnerClass)
            .attr('aria-hidden', 'true')
            .children(
              svg<Msg>()
                .attrs({ width: iconSize, height: iconSize, viewBox: '0 0 16 16', fill: 'none' })
                .children(
                  g<Msg>()
                    .class(turnClass)
                    .children(
                      circle<Msg>().class(breatheClass).attrs({
                        cx: '8',
                        cy: '8',
                        r: '6.25',
                        stroke: 'currentColor',
                        'stroke-width': '1.5',
                        'stroke-linecap': 'round',
                        pathLength: '100',
                        transform: 'rotate(-90 8 8)',
                      }),
                    ),
                ),
            )
        : null,
    ),
  ] as const;
}

/** Fluid visuals on a native button whose interaction another part may own,
 * such as a tooltip or menu trigger. The caller passes that part's builder. */
export function ButtonDecoration<Msg, R>(
  h: Html.H<Msg>,
  element: ButtonElement<Msg, R>,
  props: ButtonProps<Msg>,
): ButtonElement<Msg, R> {
  return element.forward((node) => {
    const expanded = props['aria-expanded'] ?? node.elementAttrs['aria-expanded'];
    const popup = props['aria-haspopup'] ?? node.elementAttrs['aria-haspopup'];
    const look = {
      ...props,
      active: buttonActive(
        props.active,
        expanded as ButtonProps<Msg>['aria-expanded'],
        popup as PopupType | undefined,
      ),
    };
    return node
      .class(buttonClass(look))
      .attrs(buttonAttributes(look))
      .children(...ButtonContent(h, look));
  });
}

/** A Fluid button. Pass `element` to stack it on another part's trigger. */
export function Button<Msg, R = never>(
  h: Html.H<Msg>,
  props: ButtonProps<Msg> & { readonly element?: ButtonElement<Msg, R> },
): ButtonElement<Msg, R> {
  const inert = !!props.disabled || !!props.loading;
  return KitButton(h, {
    element: ButtonDecoration(h, props.element ?? (h.button as ButtonElement<Msg, R>), props),
    props: { disabled: inert, type: props.type ?? 'button' },
    onPress: props.onPress,
  });
}
