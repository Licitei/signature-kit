import { cn } from '../../lib/utils';
import { shapeClass, type Radius } from '../shape';
import { weightClass } from '../icons/classes';
type Look = {
  size?: 'compact' | 'default';
  radius?: Radius;
  variant?: 'button' | 'icon';
  align?: 'left' | 'right';
  disabled?: boolean;
  className?: string;
};
type Visual = { visualStatus: string; visualExiting: boolean; visualRevision: number };
const text = (p: Look) =>
  p.size === 'compact'
    ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
    : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]';
const rowPy = (p: Look) => (p.size === 'compact' ? 'py-1' : 'py-2');
export const root = (p: Look) =>
  cn(
    'flex flex-col gap-0.5',
    p.disabled && 'opacity-50 pointer-events-none',
    weightClass.copy,
    p.className,
  );
export const button = (p: Look) =>
  cn(
    'group flex items-center w-full cursor-pointer outline-none transition-[color,background-color,border-radius,box-shadow] duration-80',
    'focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]',
    shapeClass(p.radius, 'rounded-lg', 'rounded-[20px]'),
  );
export const label = (p: Look) =>
  cn('text-muted-foreground', text(p), p.align === 'left' ? 'pl-1' : 'pl-0');
export const value = (p: Look) =>
  cn(
    'flex-1 min-w-0 text-left text-foreground font-mono select-none truncate',
    text(p),
    rowPy(p),
    p.align === 'left' ? 'pl-1' : 'pl-0',
  );
export const mark =
  'bg-transparent text-foreground transition-colors duration-80 group-hover:bg-[color-mix(in_oklab,var(--fluid-accent,#6B97FF)_20%,transparent)] group-hover:text-foreground';
export const normal = "'wght' 400, 'opsz' 14";
export const action = (p: Look, m: Visual) =>
  cn(
    p.variant === 'button'
      ? 'shrink-0 flex items-center gap-1.5 px-1.5 transition-colors duration-80'
      : 'shrink-0 px-1.5 transition-colors duration-80',
    rowPy(p),
    p.variant === 'button' && text(p),
    m.visualStatus === 'error'
      ? 'text-destructive'
      : 'text-muted-foreground group-hover:text-foreground',
  );
const motion = (m: Visual) =>
  cn(
    'motion-safe:transition-[opacity,scale] motion-safe:duration-80',
    m.visualExiting ? 'opacity-0 scale-80' : 'opacity-100 scale-100',
    m.visualRevision > 0 && 'motion-safe:starting:opacity-0',
    m.visualRevision > 0 &&
      (m.visualStatus === 'idle'
        ? 'motion-safe:starting:scale-80'
        : 'motion-safe:starting:scale-60'),
  );
export const glyph = (p: Look, m: Visual) =>
  cn(
    'flex items-center justify-center [&_svg]:size-3.5 [&_svg]:transition-[stroke-width] [&_svg]:duration-80 group-hover:[&_svg]:stroke-[2]',
    p.variant === 'button' && m.visualStatus !== 'idle'
      ? '[&_svg]:stroke-2'
      : '[&_svg]:stroke-[1.5]',
    motion(m),
    m.visualStatus !== 'idle' &&
      '[&_path]:[stroke-dasharray:1] [&_path]:[stroke-dashoffset:0] motion-safe:[&_path]:transition-[stroke-dashoffset] motion-safe:[&_path]:duration-80 motion-safe:starting:[&_path]:[stroke-dashoffset:1]',
  );
export const actionLabel = (m: Visual) =>
  cn('select-none inline-grid text-left [&>span]:col-start-1 [&>span]:row-start-1', motion(m));
export const reserved = 'col-start-1 row-start-1 invisible';
