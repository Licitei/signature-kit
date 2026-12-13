import { cn } from '../../lib/utils';
import { shapeClass, type Radius } from '../shape';
import { weightClass } from '../icons/classes';
type Look = {
  size?: 'default' | 'compact';
  radius?: Radius;
  grouped?: boolean;
  highlight?: 'item' | 'trigger';
  className?: string;
};
const text = (p: Look) =>
  p.size === 'compact'
    ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
    : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]';
const px = (p: Look) => (p.size === 'compact' ? 'px-2.5' : 'px-3');
export const root = (p: Look) =>
  cn(
    p.grouped
      ? 'relative flex flex-col gap-0.5 w-72 max-w-full'
      : 'w-72 max-w-full flex flex-col gap-0.5',
    weightClass.accordion,
    p.className,
  );
export const item = (p: Look) => cn('relative', shapeClass(p.radius));
export const overlay = (p: Look, open: boolean) =>
  cn(
    'absolute inset-0',
    shapeClass(p.radius),
    'bg-accent/20 dark:bg-accent/12 pointer-events-none',
    !open && 'hidden',
  );
export const heading = 'relative';
export const trigger = (p: Look) =>
  cn(
    'relative z-10 flex items-center',
    p.size === 'compact' ? 'gap-1' : 'gap-2',
    shapeClass(p.radius),
    px(p),
    p.size === 'compact' ? 'py-1' : 'py-2',
    'w-full cursor-pointer outline-none select-none',
    'focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)] focus-visible:ring-offset-0',
    'group/accordion-trigger disabled:opacity-50 disabled:cursor-default',
  );
export const labelGrid = (p: Look) => cn('inline-grid flex-1 text-left', text(p));
export const ghost = 'col-start-1 row-start-1 invisible';
export const normal = "'wght' 400, 'opsz' 14";
export const semibold = "'wght' 550, 'opsz' 18";
export const label = (open: boolean) =>
  cn(
    'col-start-1 row-start-1 transition-[color,font-variation-settings] duration-80',
    open
      ? 'text-foreground'
      : 'text-muted-foreground group-data-[fluid-hover-active]/accordion-trigger:text-foreground',
  );
export const chevron = (p: Look, open: boolean) =>
  cn(
    'shrink-0 inline-flex items-center justify-center motion-safe:transition-transform motion-safe:duration-80',
    open && 'rotate-90',
    p.size === 'compact' ? '[&_svg]:size-3.5' : '[&_svg]:size-4',
    '[&_svg]:transition-[color,stroke-width] [&_svg]:duration-80',
    open
      ? 'text-foreground'
      : 'text-muted-foreground group-data-[fluid-hover-active]/accordion-trigger:text-foreground group-data-[fluid-hover-active]/accordion-trigger:[&_svg]:stroke-2',
  );
export const panel =
  'overflow-hidden h-[var(--accordion-height,auto)] opacity-[var(--accordion-opacity,1)]';
export const body = (p: Look) =>
  cn('pt-1 text-muted-foreground', px(p), text(p), p.size === 'compact' ? 'pb-2.5' : 'pb-3');
