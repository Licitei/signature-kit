import { cn } from '../../lib/utils';
import { shapeClass, type Radius } from '../shape';
type Look = {
  size?: 'compact' | 'default';
  radius?: Radius;
  variant?: 'bordered' | 'borderless';
  error?: string;
};
export const field = 'flex flex-col gap-1';
export const root = 'relative';
const text = (p: Look) =>
  p.size === 'compact'
    ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
    : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]';
const gap = (p: Look) => (p.size === 'compact' ? 'gap-1' : 'gap-2');
export const trigger = (p: Look) =>
  cn(
    'group inline-flex items-center justify-between outline-none cursor-pointer',
    'transition-[color,background-color,border-radius,box-shadow,opacity] duration-80',
    'disabled:opacity-50 disabled:pointer-events-none',
    'focus-visible:not-data-[pointer-focus]:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]',
    p.variant === 'borderless'
      ? 'border border-transparent bg-transparent text-foreground hover:bg-hover data-[state=open]:bg-active'
      : 'border border-border bg-transparent text-foreground hover:bg-hover data-[state=open]:bg-active',
    p.size === 'compact' ? 'h-7' : 'h-9',
    text(p),
    p.size === 'compact' ? 'px-2.5' : 'px-3',
    gap(p),
    p.size === 'compact' ? 'min-w-[128px]' : 'min-w-[160px]',
    shapeClass(p.radius),
    p.error && 'border-destructive/50 hover:border-destructive/50',
    'w-full',
  );
export const contents = (p: Look) => cn('flex items-center min-w-0 flex-1', gap(p));
export const value =
  'min-w-0 flex-1 text-left truncate [text-box:trim-both_cap_alphabetic] py-1 -my-1 group-data-[placeholder]:text-muted-foreground';
export const icon = (p: Look) =>
  cn(
    'shrink-0 text-muted-foreground transition-[color,stroke-width] duration-80 group-hover:text-foreground group-hover:stroke-[2]',
    p.size === 'compact' ? '[&_svg]:size-3.5' : '[&_svg]:size-4',
    '[&_svg]:stroke-[1.5] group-hover:[&_svg]:stroke-2',
  );
export const chevron = (p: Look) =>
  cn(
    'shrink-0 text-muted-foreground transition-colors duration-80 group-hover:text-foreground',
    p.size === 'compact' ? 'size-3.5' : 'size-4',
  );
export const error =
  'text-[length:var(--fs-caption,12px)] leading-[var(--lh-caption,16px)] text-destructive pl-3';
export const popup =
  'min-w-[var(--button-width,var(--anchor-width,160px))] max-h-[min(300px,var(--available-height,calc(100vh_-_16px)))]';
