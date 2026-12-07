import { cn } from '../../lib/utils';
import { shapeClass, shapeRadius, type Radius } from '../shape';
type Look = { size?: 'default' | 'compact'; radius?: Radius; type?: string; className?: string };
export const weight = "'wght' 400, 'opsz' 14";
const inputClasses = [
  'w-full min-w-0 border border-border bg-transparent text-foreground outline-none',
  'transition-[background-color,border-color] duration-80',
  'placeholder:text-muted-foreground',
  'hover:bg-hover',
  'aria-invalid:border-destructive/50',
  'focus:border-foreground/40 aria-invalid:focus:border-foreground/40 focus:hover:bg-transparent',
  'disabled:opacity-50 disabled:pointer-events-none',
  'file:mr-2 file:cursor-pointer file:border-0 file:bg-transparent file:p-0 file:font-[inherit] file:text-[length:inherit] file:text-foreground',
];
export const field = (p: Look) => {
  const compact = p.size === 'compact';
  return cn(
    inputClasses,
    shapeClass(p.radius, 'rounded-lg', 'rounded-[20px]'),
    compact ? 'h-7' : 'h-9',
    compact ? 'px-2.5' : 'px-3',
    compact
      ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
      : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]',
    'pointer-coarse:text-[16px]',
    p.type === 'file' && [
      compact ? 'py-1 pl-7' : 'py-[7px] pl-9',
      'text-muted-foreground group-data-[has-file=true]/input:text-foreground',
    ],
    p.type === 'number' && [
      '[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none',
      compact ? 'pr-[54px]' : 'pr-[68px]',
    ],
    p.className,
  );
};
export const wrapper = 'relative block w-full min-w-0 group/input';
export const fileIcon = (p: Look) =>
  cn(
    'pointer-events-none absolute top-1/2 -translate-y-1/2 transition-colors duration-80',
    p.size === 'compact' ? 'left-2.5' : 'left-3',
    'text-muted-foreground group-data-[has-file=true]/input:text-foreground',
    p.size === 'compact' ? '[&_svg]:size-3.5' : '[&_svg]:size-4',
  );
export const steps = 'absolute inset-y-0 flex items-center';
export const inset = (p: Look) => (p.size === 'compact' ? 2 : 4);
export const stepRadius = (p: Look) =>
  Math.max(1, shapeRadius(p.radius, 8, 20, 1) - inset(p)) + 'px';
export const step = (p: Look) =>
  cn(
    'group/step flex shrink-0 cursor-pointer items-center justify-center text-muted-foreground outline-none',
    'transition-colors duration-80 hover:bg-hover hover:text-foreground',
    'disabled:pointer-events-none',
    p.size === 'compact' ? 'size-6' : 'size-7',
    p.size === 'compact' ? '[&_svg]:size-3.5' : '[&_svg]:size-4',
  );
