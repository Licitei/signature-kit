import { cn } from '../../lib/utils';
import type { Radius } from '../shape';
type Look = {
  checked: boolean;
  indeterminate?: boolean;
  size?: 'default' | 'compact';
  radius?: Radius;
};
const marked = (p: Look) => !!(p.checked || p.indeterminate);
export const state = (p: Look) =>
  p.indeterminate ? 'indeterminate' : p.checked ? 'checked' : 'unchecked';
const corner = (p: Look) =>
  p.radius === 'sharp' ? 'rounded-none' : p.size === 'compact' ? 'rounded-[4px]' : 'rounded-[5px]';
export function row(p: Look) {
  const compact = p.size === 'compact';
  return cn(
    'relative z-10 flex',
    compact ? 'min-h-7 py-2' : 'min-h-9 py-3',
    'items-center',
    compact ? 'gap-1' : 'gap-2',
    p.radius === 'sharp' ? 'rounded-[1px]' : p.radius === 'pill' ? 'rounded-[20px]' : 'rounded-lg',
    compact ? 'px-2.5' : 'px-3',
    'cursor-pointer outline-none',
    'group/checkbox w-full text-left disabled:opacity-50 disabled:pointer-events-none',
  );
}
export const glyph = (p: Look) =>
  cn(
    'relative shrink-0 appearance-none bg-transparent p-0 border-0 outline-none cursor-pointer',
    p.size === 'compact' ? 'w-[14px] h-[14px]' : 'w-[16px] h-[16px]',
  );
export const border = (p: Look) =>
  cn(
    'absolute inset-0 border-solid transition-[border-color] duration-80',
    corner(p),
    marked(p)
      ? 'border-[1.5px] border-transparent'
      : 'border-[1.5px] border-border group-hover/checkbox:border-neutral-400 dark:group-hover/checkbox:border-neutral-500 group-data-[fluid-hover-active]/checkbox:border-neutral-400 dark:group-data-[fluid-hover-active]/checkbox:border-neutral-500 group-focus-visible/checkbox:border-neutral-400 dark:group-focus-visible/checkbox:border-neutral-500',
  );
export const check = (p: Look, control = false) =>
  cn(
    control && 'pointer-events-none',
    'absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-foreground',
    p.size === 'compact' ? 'size-4' : 'size-[18px]',
    '[&_path]:[stroke-dasharray:1] [&_path]:transition-[stroke-dashoffset]',
    marked(p)
      ? '[&_path]:[stroke-dashoffset:0] [&_path]:duration-80 [&_path]:ease-out'
      : '[&_path]:[stroke-dashoffset:1] [&_path]:duration-40 [&_path]:ease-in',
  );
export const label = (p: Look) =>
  cn(
    'inline-grid min-w-0 [overflow-wrap:anywhere]',
    p.size === 'compact'
      ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
      : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]',
  );
export const sizer = 'col-start-1 row-start-1 invisible [text-box:trim-both_cap_alphabetic]';
export const text = (p: Look) =>
  cn(
    'col-start-1 row-start-1 transition-[color,font-variation-settings] duration-80 [text-box:trim-both_cap_alphabetic]',
    marked(p)
      ? 'text-foreground'
      : 'text-muted-foreground group-hover/checkbox:text-foreground group-focus-visible/checkbox:text-foreground group-data-[fluid-hover-active]/checkbox:text-foreground',
  );
export const semibold = "'wght' 550, 'opsz' 18";
export const weight = (p: Look) => (marked(p) ? semibold : "'wght' 400, 'opsz' 14");
export const control = (p: Look) =>
  cn(
    'relative shrink-0 cursor-pointer border-[1.5px] border-solid border-border bg-transparent p-0 outline-none',
    'transition-[border-color] duration-80',
    'hover:not-data-[state=checked]:border-foreground/40 group-hover/field:not-data-[state=checked]:border-foreground/40',
    'data-[state=checked]:border-transparent data-[state=indeterminate]:border-transparent',
    'hover:data-[state=checked]:border-foreground/40 group-hover/field:enabled:data-[state=checked]:border-foreground/40',
    'aria-invalid:not-data-[state=checked]:border-destructive/50',
    'focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]',
    'disabled:pointer-events-none disabled:opacity-50',
    p.size === 'compact' ? 'size-[14px]' : 'size-4',
    corner(p),
  );

/** The native checkbox owns its dirty checked state. Sibling utilities
 * style the glyph without borrowing a controlled aria attribute. */
export const nativeRow = (p: Look, disabled?: boolean) =>
  cn(
    row(p),
    'focus-within:ring-1 focus-within:ring-[color:var(--focus-ring,#6B97FF)]',
    disabled && 'opacity-50 cursor-default',
  );
export const nativeInput = 'peer sr-only';
export const nativeGlyph =
  'peer-checked:[&_[data-slot=checkbox-border]]:border-transparent peer-checked:[&_path]:[stroke-dashoffset:0]';
export const nativeLabel = 'text-muted-foreground peer-checked:text-foreground';
