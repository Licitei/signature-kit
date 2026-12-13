import { cn } from '../../lib/utils';
import { shapeClass, type Radius } from '../shape';
import { weightClass } from '../icons/classes';
type Look = {
  size?: 'compact' | 'default';
  radius?: Radius;
  disabled?: boolean;
  error?: string;
  className?: string;
  labelHidden?: boolean;
};
const text = (p: Look) =>
  p.size === 'compact'
    ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
    : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]';
const inheritText = (p: Look) =>
  !p.size &&
  'group-data-[size=compact]/input-stack:text-[length:var(--fs-body-compact,12px)] group-data-[size=compact]/input-stack:leading-[var(--lh-body-compact,18px)]';
export const group = (className?: string) =>
  cn('group/input-stack relative flex flex-col gap-3 w-72 max-w-full', className);
export const root = (p: Look) =>
  cn(
    'flex flex-col gap-1 cursor-text group/input-field',
    p.disabled && 'opacity-50 pointer-events-none',
    p.className,
  );
export const label = (p: Look) =>
  cn(p.labelHidden ? 'sr-only' : 'inline-grid', text(p), inheritText(p));
export const reserve = 'col-start-1 row-start-1 invisible';
export const caption = (p: Look) =>
  cn('col-start-1 row-start-1', p.error ? 'text-destructive' : 'text-muted-foreground');
export const normal = "'wght' 400, 'opsz' 14";
export const semibold = "'wght' 550, 'opsz' 18";
export const surface = (p: Look) =>
  cn(
    'flex items-center',
    p.size === 'compact' ? 'gap-1' : 'gap-2',
    shapeClass(p.radius, 'rounded-lg', 'rounded-[20px]'),
    !p.radius &&
      'group-data-[radius=sharp]/input-stack:rounded-[1px] group-data-[radius=pill]/input-stack:rounded-[20px]',
    !p.size &&
      'group-data-[size=compact]/input-stack:gap-1 group-data-[size=compact]/input-stack:px-2.5 group-data-[size=compact]/input-stack:h-7',
    p.size === 'compact' ? 'px-2.5' : 'px-3',
    p.size === 'compact' ? 'h-7' : 'h-9',
    'ring-1 ring-inset transition-[color,background-color,border-radius,box-shadow] duration-80',
    'bg-transparent group-hover/input-field:bg-hover group-data-[fluid-hover-active]/input-field:bg-hover group-focus-within/input-field:bg-transparent',
    p.error ? 'ring-destructive/50' : 'ring-border',
    'group-focus-within/input-field:ring-foreground/40',
  );
export const icon = (p: Look) =>
  cn(
    'shrink-0 transition-[color,stroke-width] duration-80 text-muted-foreground group-hover/input-field:text-foreground group-focus-within/input-field:text-foreground group-data-[fluid-hover-active]/input-field:text-foreground',
    p.size === 'compact' ? '[&_svg]:size-3.5' : '[&_svg]:size-4',
    '[&_svg]:stroke-[1.5] group-hover/input-field:[&_svg]:stroke-2 group-focus-within/input-field:[&_svg]:stroke-2 group-data-[fluid-hover-active]/input-field:[&_svg]:stroke-2',
    !p.size && 'group-data-[size=compact]/input-stack:[&_svg]:size-3.5',
    weightClass.inputIcon,
  );
export const control = (p: Look) =>
  cn(
    'w-full rounded-none bg-transparent text-foreground placeholder:text-muted-foreground outline-none font-[inherit]',
    text(p),
    inheritText(p),
    'pointer-coarse:text-[16px]',
  );
export const error = (p: Look) =>
  cn(
    'flex items-center text-destructive',
    p.size === 'compact' ? 'gap-1' : 'gap-2',
    p.size === 'compact'
      ? 'text-[length:var(--fs-caption-compact,11px)] leading-[var(--lh-caption-compact,16px)]'
      : 'text-[length:var(--fs-caption,12px)] leading-[var(--lh-caption,16px)]',
    p.size === 'compact' ? '[&_svg]:size-3' : '[&_svg]:size-3.5',
    '[&_svg]:shrink-0 [&_svg]:stroke-[1.75]',
    !p.size &&
      'group-data-[size=compact]/input-stack:gap-1 group-data-[size=compact]/input-stack:text-[length:var(--fs-caption-compact,11px)] group-data-[size=compact]/input-stack:leading-[var(--lh-caption-compact,16px)] group-data-[size=compact]/input-stack:[&_svg]:size-3',
    weightClass.regular,
  );
