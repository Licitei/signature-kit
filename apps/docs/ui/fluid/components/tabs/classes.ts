import { cn } from '../../lib/utils';
import { shapeClass, type Radius } from '../shape';
import { weightClass } from '../icons/classes';
type Look = { size?: 'compact' | 'default'; radius?: Radius };
export const root = (className?: string) => cn('w-full min-w-0', className);
export const list =
  'relative flex items-center gap-0.5 select-none overflow-x-auto max-w-[calc(100%_+_8px)] scrollbar-hide -mx-1 px-1 -my-1 py-1 [&>[data-slot=fluid-hover-highlight]]:bg-active [&>[data-selection-layer]]:transition-opacity [&>[data-selection-layer]]:duration-80 data-[tabs-hovering]:[&>[data-selection-layer]]:opacity-80';
export const tab = (p: Look, collapse: boolean, className?: string) =>
  cn(
    'relative z-10 flex items-center cursor-pointer bg-transparent border-none outline-none',
    p.size === 'compact' ? 'h-7' : 'h-9',
    p.size === 'compact' ? 'px-2.5' : 'px-3',
    !collapse && (p.size === 'compact' ? 'gap-1' : 'gap-2'),
    shapeClass(p.radius, 'rounded-lg', 'rounded-[20px]'),
    'group/tab shrink-0 disabled:opacity-50 disabled:pointer-events-none data-[disabled]:opacity-50 data-[disabled]:pointer-events-none',
    className,
  );
export const icon = (p: Look, active: boolean) =>
  cn(
    'shrink-0 transition-[color,stroke-width] duration-80',
    active
      ? 'text-foreground'
      : 'text-muted-foreground group-hover/tab:text-foreground group-data-[fluid-hover-active]/tab:text-foreground',
    p.size === 'compact' ? '[&_svg]:size-3.5' : '[&_svg]:size-4',
    active
      ? '[&_svg]:stroke-2'
      : '[&_svg]:stroke-[1.5] group-hover/tab:[&_svg]:stroke-2 group-data-[fluid-hover-active]/tab:[&_svg]:stroke-2',
    weightClass.tabIcon,
  );
export const clip = 'overflow-hidden shrink-0';
export const label = (p: Look) =>
  cn(
    'inline-grid whitespace-nowrap',
    p.size === 'compact'
      ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
      : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]',
  );
export const reserve = 'col-start-1 row-start-1 invisible [text-box:trim-both_cap_alphabetic]';
export const text = (active: boolean) =>
  cn(
    'col-start-1 row-start-1 transition-[color,font-variation-settings] duration-80 [text-box:trim-both_cap_alphabetic]',
    active
      ? 'text-foreground'
      : 'text-muted-foreground group-hover/tab:text-foreground group-data-[fluid-hover-active]/tab:text-foreground',
  );
export const weight = (active: boolean) =>
  active ? "'wght' 550, 'opsz' 18" : "'wght' 400, 'opsz' 14";
