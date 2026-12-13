import { cn } from '../../lib/utils';
import { shapeClass } from '../shape';

type Look = {
  width?: 'sm' | 'lg' | 'xl';
  size?: 'compact' | 'default';
  radius?: string;
  surfaceLevel?: number;
  position?: 'center' | 'top';
  className?: string;
};
const surfaces = [
  'bg-surface-1 [--surface:var(--surface-1)] shadow-surface-1',
  'bg-surface-2 [--surface:var(--surface-2)] shadow-surface-2',
  'bg-surface-3 [--surface:var(--surface-3)] shadow-surface-3',
  'bg-surface-4 [--surface:var(--surface-4)] shadow-surface-4',
  'bg-surface-5 [--surface:var(--surface-5)] shadow-surface-5',
  'bg-surface-6 [--surface:var(--surface-6)] shadow-surface-6',
  'bg-surface-7 [--surface:var(--surface-7)] shadow-surface-7',
  'bg-surface-8 [--surface:var(--surface-8)] shadow-surface-8',
];
const motion =
  'transition-[opacity,scale] duration-250 ease-[linear(0,0.3878,0.7777,0.9458,0.9946,1.0029,1.0021,1)] data-[leave]:duration-160 data-[leave]:ease-out data-[ending-style]:duration-160 data-[ending-style]:ease-out data-[closed]:opacity-0 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 motion-reduce:transition-none';
export const portal = 'm-0 overflow-visible text-foreground';
export const dialog = portal + ' [&:not([open]):not(:popover-open)]:hidden [&:popover-open]:block';
export const backdrop = (fixed: boolean) =>
  cn(
    fixed ? 'fixed' : 'absolute',
    'inset-0 z-[var(--z-overlay,40)] bg-black/40 dark:bg-black/80',
    motion,
  );
export const panel = (p: Look, fixed: boolean) => {
  const compact = p.size === 'compact';
  return cn(
    fixed ? 'fixed' : 'absolute',
    'left-1/2 z-[var(--z-modal,50)] w-[calc(100%-2rem)]',
    p.position === 'top' ? 'top-[12dvh]' : 'top-1/2',
    surfaces[Math.round(Math.max(1, Math.min(8, p.surfaceLevel ?? 5))) - 1],
    'p-6 focus:outline-none',
    p.width === 'xl'
      ? compact
        ? 'max-w-[800px]'
        : 'max-w-[880px]'
      : p.width === 'lg'
        ? compact
          ? 'max-w-[480px]'
          : 'max-w-[540px]'
        : compact
          ? 'max-w-[360px]'
          : 'max-w-[400px]',
    shapeClass(p.radius, 'rounded-xl', 'rounded-3xl'),
    '-translate-x-1/2',
    p.position !== 'top' && '-translate-y-1/2',
    motion,
    'data-[closed]:scale-[.97] data-[starting-style]:scale-[.97] data-[ending-style]:scale-[.97]',
    p.className,
  );
};
export const header = (hidden?: boolean) => (hidden ? 'sr-only' : 'flex flex-col gap-1.5 mb-4');
export const title = (p: Look) =>
  cn(
    p.size === 'compact'
      ? 'text-[length:var(--fs-title-compact,15px)] leading-[var(--lh-title-compact,20px)]'
      : 'text-[length:var(--fs-title,16px)] leading-[var(--lh-title,22px)]',
    'text-foreground [font-variation-settings:"wght"_550,"opsz"_18]',
  );
export const description = (p: Look) =>
  cn(
    p.size === 'compact'
      ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
      : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]',
    'text-muted-foreground',
  );
export const footer = 'flex justify-end gap-2 mt-6';
export const close = 'absolute right-3 top-3';
