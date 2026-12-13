import { cn } from '../../lib/utils';
import { shapeClass } from '../shape';
type Size = 'default' | 'compact' | undefined;
type Status = 'default' | 'info' | 'success' | 'warning' | 'error';
type Look = { variant?: 'fixed' | 'inline'; size?: Size; radius?: string; className?: string };
const typeClass = (size: Size) =>
  size === 'compact'
    ? 'text-[length:var(--fs-subtitle-compact,13px)] leading-[var(--lh-subtitle-compact,18px)]'
    : 'text-[length:var(--fs-subtitle,14px)] leading-[var(--lh-subtitle,20px)]';
export const row = (fixed: boolean) =>
  cn('grid w-full', fixed && 'sticky top-0 z-[var(--z-sticky,30)]');
export const root = (props: Look) =>
  cn(
    'group/banner @container/banner relative grid w-full grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center text-foreground',
    'data-described:items-start',
    props.size === 'compact' ? 'p-3' : 'p-4',
    props.variant !== 'fixed' && shapeClass(props.radius, 'rounded-xl', 'rounded-3xl'),
    props.className,
  );
export const icon = (size: Size) =>
  cn(
    'col-start-1 row-start-1 flex items-center justify-center text-[color:var(--banner-tone)]',
    size === 'compact' ? 'mr-2.5 h-[18px]' : 'mr-3 h-5',
  );
export const dismiss = (props: Look) =>
  cn(
    'col-start-4 row-start-1 flex size-7 cursor-pointer items-center justify-center text-muted-foreground outline-none transition-colors duration-80 hover:bg-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]',
    props.size === 'compact' ? '-my-[5px] -mr-1.5 ml-1.5' : '-my-1 -mr-1.5 ml-2',
    shapeClass(props.radius),
  );
export const title = (size: Size) =>
  cn('col-start-2 row-start-1 min-w-0 text-foreground', typeClass(size));
export const description = (size: Size) =>
  cn('col-start-2 row-start-2 mt-0.5 min-w-0 text-foreground', typeClass(size));
export const actions = (size: Size) =>
  cn(
    'col-start-3 row-start-1 flex flex-wrap items-center gap-2',
    size === 'compact' ? '-my-[5px] ml-2.5' : '-my-1 ml-3',
    'group-data-described/banner:col-start-2 group-data-described/banner:row-start-3 group-data-described/banner:my-0 group-data-described/banner:ml-0',
    size === 'compact' ? 'group-data-described/banner:mt-1.5' : 'group-data-described/banner:mt-2',
    '@max-sm/banner:col-start-2 @max-sm/banner:row-start-3 @max-sm/banner:my-0 @max-sm/banner:ml-0',
    size === 'compact' ? '@max-sm/banner:mt-1.5' : '@max-sm/banner:mt-2',
  );

const orders = {
  primary: 'order-3 group-data-described/banner:order-1 @max-sm/banner:order-1',
  secondary: 'order-2',
  ghost: 'order-1 group-data-described/banner:order-3 @max-sm/banner:order-3',
};
export const action = (variant: keyof typeof orders, className?: string) =>
  cn(orders[variant], variant === 'ghost' && 'text-foreground', className);
const tones = {
  default: 'var(--foreground)',
  info: 'var(--info)',
  success: 'var(--success)',
  warning: 'var(--warning)',
  error: 'var(--destructive)',
};
export function fill(status: Status, contrast: string | undefined, fixed: boolean) {
  return {
    '--banner-tone': tones[status],
    '--banner-fill':
      contrast === 'high'
        ? `color-mix(in oklab, var(--banner-tone) ${status === 'default' ? 8 : 12}%, transparent)`
        : 'var(--hover)',
    ...(fixed ? { backgroundColor: 'var(--background)' } : {}),
    backgroundImage: 'linear-gradient(var(--banner-fill), var(--banner-fill))',
  };
}
