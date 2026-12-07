import { cn } from '../../lib/utils';
import type { Radius } from '../shape';
type Look = { size?: 'compact' | 'default'; radius?: Radius };
export const groupClass = 'relative flex flex-col gap-0.5 w-72 max-w-full select-none';
export function row(p: Look, className?: string) {
  const compact = p.size === 'compact';
  return cn(
    'relative z-10 flex',
    compact ? 'min-h-7 py-2' : 'min-h-9 py-3',
    'items-center',
    compact ? 'gap-1' : 'gap-2',
    p.radius === 'sharp' ? 'rounded-[1px]' : p.radius === 'pill' ? 'rounded-[20px]' : 'rounded-lg',
    compact ? 'px-2.5' : 'px-3',
    'cursor-pointer outline-none',
    'group/radio w-full text-left disabled:opacity-50 disabled:pointer-events-none',
    className,
  );
}
export const glyph = (p: Look) =>
  cn('relative shrink-0', p.size === 'compact' ? 'w-[14px] h-[14px]' : 'w-[16px] h-[16px]');
export const border = (checked: boolean) =>
  cn(
    'absolute inset-0 rounded-full border-solid transition-[border-color] duration-80',
    checked
      ? 'border-[1.5px] border-transparent'
      : 'border-[1.5px] border-border group-hover/radio:border-neutral-400 dark:group-hover/radio:border-neutral-500 group-data-[fluid-hover-active]/radio:border-neutral-400 dark:group-data-[fluid-hover-active]/radio:border-neutral-500 group-focus-visible/radio:border-neutral-400 dark:group-focus-visible/radio:border-neutral-500',
  );
export const dot = 'absolute inset-0 flex items-center justify-center';
export const dotFill = (p: Look) =>
  cn('rounded-full bg-foreground', p.size === 'compact' ? 'w-[7px] h-[7px]' : 'w-[8px] h-[8px]');
export const selection = (radius: string | undefined) =>
  cn(
    'absolute',
    radius === 'pill' ? 'rounded-[20px]' : radius === 'sharp' ? 'rounded-[1px]' : 'rounded-lg',
    'bg-active pointer-events-none',
  );
export const label = (p: Look) =>
  cn(
    'inline-grid min-w-0 [overflow-wrap:anywhere]',
    p.size === 'compact'
      ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
      : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]',
  );
export const sizer = 'col-start-1 row-start-1 invisible [text-box:trim-both_cap_alphabetic]';
export const text = (checked: boolean) =>
  cn(
    'col-start-1 row-start-1 transition-[color,font-variation-settings] duration-80 [text-box:trim-both_cap_alphabetic]',
    checked
      ? 'text-foreground'
      : 'text-muted-foreground group-hover/checkbox:text-foreground group-focus-visible/checkbox:text-foreground group-data-[fluid-hover-active]/checkbox:text-foreground',
  );
export const semibold = "'wght' 550, 'opsz' 18";
export const weight = (checked: boolean) => (checked ? semibold : "'wght' 400, 'opsz' 14");
