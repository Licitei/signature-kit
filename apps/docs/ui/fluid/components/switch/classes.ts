import { cn } from '../../lib/utils';
import type { Radius } from '../shape';
type Look = {
  size?: 'compact' | 'default';
  radius?: Radius;
  checked: boolean;
  disabled?: boolean;
  className?: string;
};
export function rowClass(props: Look) {
  const compact = props.size === 'compact';
  return cn(
    'relative z-10 flex items-center cursor-pointer select-none touch-none',
    compact ? 'gap-1' : 'gap-2',
    compact ? 'px-2.5' : 'px-3',
    compact ? 'py-1' : 'py-2',
    props.disabled && 'opacity-50 pointer-events-none',
    'group/switch outline-none',
    props.className,
  );
}
export function trackClass(props: Look) {
  return cn(
    'relative shrink-0 outline-none cursor-pointer',
    props.radius === 'sharp' ? 'rounded-none' : 'rounded-full',
    'transition-colors duration-80',
    'group-focus-visible/switch:ring-1 group-focus-visible/switch:ring-[color:var(--focus-ring,#6B97FF)] group-focus-visible/switch:ring-offset-2 group-focus-visible/switch:ring-offset-background',
  );
}
export function thumbClass(props: Look) {
  return cn(
    'absolute top-0 left-0 block bg-white shadow-sm',
    props.radius === 'sharp' ? 'rounded-none' : 'rounded-full',
  );
}
export function labelClass(props: Look) {
  return cn(
    '[text-box:trim-both_cap_alphabetic] transition-[color] duration-80',
    props.size === 'compact'
      ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
      : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]',
    props.checked ? 'text-foreground' : 'text-muted-foreground',
  );
}
export function trackColor(checked: boolean, hovered: boolean) {
  return checked
    ? hovered
      ? 'color-mix(in oklab, var(--fluid-accent, #6B97FF), black 8%)'
      : 'var(--fluid-accent, #6B97FF)'
    : hovered
      ? 'color-mix(in oklab, var(--accent), rgb(var(--overlay)) 10%)'
      : 'var(--accent)';
}
export function trackStyle(props: Look) {
  const compact = props.size === 'compact';
  return {
    width: compact ? '28px' : '34px',
    height: compact ? '16px' : '20px',
    'background-color': trackColor(props.checked, false),
  };
}
