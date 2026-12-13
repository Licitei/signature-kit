import type { View } from '@effect/ui';
import type { Html } from '@effect/ui/html';
import { colors, type Color } from './colors';
import { badgeClass, dotClass, labelClass, dotStyle, solidStyle } from './classes';
export { colors, type Color };

export type Size = 'default' | 'compact' | 'sm' | 'md' | 'lg';
export interface BadgeProps<Msg, C extends View.Children<Msg>> {
  readonly children: C;
  readonly color?: Color;
  readonly variant?: 'solid' | 'dot' | 'ghost';
  readonly size?: Size;
  readonly radius?: 'rounded' | 'pill' | 'sharp';
  readonly className?: string;
}

export function Badge<Msg, C extends View.Children<Msg>>(
  h: Html.H<Msg>,
  props: BadgeProps<Msg, C>,
) {
  const color = props.color ?? 'gray';
  const variant = props.variant ?? 'solid';
  const size = props.size === 'sm' || props.size === 'compact' ? 'compact' : 'default';
  return h.span
    .class(badgeClass(variant, size, props.radius, props.className))
    .attrs({
      'data-size': size,
      'data-radius': props.radius ?? 'rounded',
      'data-variant': variant,
      'data-color': color,
    })
    .style(variant === 'solid' ? solidStyle(color) : {})
    .children(
      variant === 'dot' || variant === 'ghost'
        ? h.span.class(dotClass).style(dotStyle(color, size)).attr('aria-hidden', 'true')
        : null,
      h.span.class(labelClass).children(props.children),
    );
}
