import { cn } from '../../lib/utils';
import { shapeClass, type Radius } from '../shape';
import { colors, type Color } from './colors';

const sizes = {
  default:
    'h-6 px-2.5 text-[length:var(--fs-caption,12px)] leading-[var(--lh-caption,16px)] gap-1.5',
  compact:
    'h-5 px-2 text-[length:var(--fs-caption-compact,11px)] leading-[var(--lh-caption-compact,14px)] gap-1',
};
export const dotClass = 'shrink-0 rounded-full';
export const labelClass =
  'min-w-0 overflow-x-clip text-ellipsis [text-box:trim-both_cap_alphabetic]';
export function badgeClass(
  variant: 'solid' | 'dot' | 'ghost',
  size: keyof typeof sizes,
  radius: Radius | undefined,
  className?: string,
) {
  return cn(
    'inline-flex min-w-0 max-w-full items-center whitespace-nowrap',
    variant === 'dot' && 'border border-border text-foreground',
    sizes[size],
    variant === 'ghost' && 'px-0',
    shapeClass(radius),
    className,
  );
}
export function solidStyle(color: Color) {
  return {
    color: 'var(--foreground)',
    'background-color':
      color === 'gray'
        ? 'var(--accent)'
        : `color-mix(in srgb, ${colors[color]} 15%, var(--background))`,
  };
}
export function dotStyle(color: Color, size: keyof typeof sizes) {
  const dimension = size === 'compact' ? '6px' : '7px';
  return {
    width: dimension,
    height: dimension,
    'background-color': color === 'gray' ? 'var(--muted-foreground)' : colors[color],
  };
}
