import { cn } from '../../lib/utils';
import { shapeClass, type Radius } from '../shape';
export type Look = {
  size?: 'default' | 'compact';
  radius?: Radius;
  className?: string;
  current?: boolean;
};
export const root = (p: Look) => cn('relative', p.className);
export const list = (p: Look) =>
  cn(
    'flex min-w-0 flex-nowrap items-center text-muted-foreground',
    p.size === 'compact'
      ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
      : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]',
  );
export const item =
  'inline-flex min-w-0 shrink-0 items-center has-[[data-slot=breadcrumb-page]]:shrink';
export const target = (p: Look) =>
  cn(
    'relative inline-flex min-w-0 shrink-0 items-center whitespace-nowrap',
    p.size === 'compact' ? 'h-6' : 'h-7',
    p.size === 'compact' ? 'px-1.5' : 'px-2',
    p.size === 'compact' ? 'gap-1' : 'gap-1.5',
    p.size === 'compact'
      ? '[li:not(:last-child)_&]:has-[>[data-slot=breadcrumb-separator]]:pr-1'
      : '[li:not(:last-child)_&]:has-[>[data-slot=breadcrumb-separator]]:pr-1.5',
    p.size === 'compact'
      ? "[&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5"
      : "[&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
    // Foldkit Dropdown wraps a custom trigger's children in one display-contents span.
    p.size === 'compact'
      ? '[li:not(:last-child)_&]:has-[>span>[data-slot=breadcrumb-separator]]:pr-1'
      : '[li:not(:last-child)_&]:has-[>span>[data-slot=breadcrumb-separator]]:pr-1.5',
    shapeClass(p.radius),
    p.current
      ? 'shrink cursor-default text-foreground'
      : [
          p.size === 'compact' ? 'max-w-40' : 'max-w-48',
          'cursor-pointer text-muted-foreground outline-none transition-colors duration-80',
          'data-[fluid-hover-active]:text-foreground',
          '[&[aria-haspopup][data-state=open]]:text-foreground [&[aria-haspopup][data-popup-open]]:text-foreground',
          'focus-visible:text-foreground focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]',
          'disabled:pointer-events-none disabled:opacity-50',
        ],
    p.className,
  );
export const normal = "'wght' 400, 'opsz' 14";
export const label = 'min-w-0 truncate';
export const separator = (p: Look, isDefault: boolean) =>
  cn(
    'inline-flex select-none items-center justify-center text-muted-foreground',
    '[li:last-child_&]:hidden',
    p.size === 'compact' ? '[&>svg]:!size-3' : '[&>svg]:!size-3.5',
    isDefault &&
      'transition-transform duration-150 ease-out motion-reduce:transition-none [[aria-haspopup][data-state=open]>&]:rotate-90 [[aria-haspopup][data-popup-open]>&]:rotate-90',
    isDefault &&
      '[[aria-haspopup][data-fluid-hover-active]>&]:rotate-90 [[aria-haspopup]:focus-visible>&]:rotate-90',
  );

// Breadcrumb's unweighted source glyphs use each icon library's default stroke.
export { iconStroke } from '../icons/catalog';
export const ellipsis = 'inline-flex items-center justify-center';
