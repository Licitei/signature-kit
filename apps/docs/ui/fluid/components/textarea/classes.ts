import { cn } from '../../lib/utils';
import { shapeClass, type Radius } from '../shape';
export const normalWeight = "'wght' 400, 'opsz' 14";
export function textareaClass(
  size: 'default' | 'compact' | undefined,
  radius: Radius | undefined,
  className?: string,
) {
  const compact = size === 'compact';
  return cn(
    'w-full min-w-0 border border-border bg-transparent text-foreground outline-none',
    'field-sizing-content resize-none',
    'transition-[background-color,border-color] duration-80',
    'placeholder:text-muted-foreground',
    'hover:bg-hover',
    'aria-invalid:border-destructive/50',
    'focus:border-foreground/40 aria-invalid:focus:border-foreground/40 focus:hover:bg-transparent',
    'disabled:opacity-50 disabled:pointer-events-none',
    compact ? 'min-h-[64px] py-1' : 'min-h-[76px] py-[7px]',
    compact ? 'max-h-[190px]' : 'max-h-[216px]',
    shapeClass(radius, 'rounded-lg', 'rounded-2xl'),
    compact ? 'px-2.5' : 'px-3',
    compact
      ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
      : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]',
    'pointer-coarse:text-[16px]',
    className,
  );
}
