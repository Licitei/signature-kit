import { shapeClass } from '../shape';
import { cn } from '../../lib/utils';

export type Variant = 'primary' | 'secondary' | 'tertiary' | 'ghost' | 'destructive';
type CanonicalSize = 'default' | 'compact' | 'icon' | 'icon-compact';
const legacySizes = {
  sm: 'compact',
  md: 'default',
  lg: 'default',
  'icon-sm': 'icon-compact',
  'icon-lg': 'icon',
} satisfies Record<string, CanonicalSize>;

export type Size = CanonicalSize | keyof typeof legacySizes;

export function buttonSize(size: Size = 'default'): CanonicalSize {
  return legacySizes[size as keyof typeof legacySizes] ?? (size as CanonicalSize);
}

export type PopupType =
  | 'menu'
  | 'listbox'
  | 'tree'
  | 'grid'
  | 'dialog'
  | boolean
  | 'true'
  | 'false';

export function buttonActive(
  active: boolean | undefined,
  expanded: boolean | 'true' | 'false' | undefined,
  popup: PopupType | undefined,
) {
  return (
    !!active ||
    (!!popup &&
      popup !== 'dialog' &&
      popup !== 'false' &&
      (expanded === true || expanded === 'true'))
  );
}
interface Look {
  variant?: Variant;
  size?: Size;
  radius?: 'rounded' | 'pill' | 'sharp';
  className?: string;
  active?: boolean;
  loading?: boolean;
  leadingIcon?: unknown;
  trailingIcon?: unknown;
  shortcut?: string | readonly string[];
}

const variants = {
  primary: 'text-background',
  secondary: 'text-foreground',
  tertiary: 'text-foreground',
  ghost: 'text-muted-foreground hover:text-foreground',
  // Tailwind reds, with their values as fallbacks for projects that
  // haven't emitted them. A red-500 wash in both themes under a
  // red-700 label (light) or a red-400 label (dark).
  destructive:
    '[--btn-red:var(--color-red-500,oklch(63.7%_0.237_25.331))] text-[color:light-dark(var(--color-red-700,oklch(50.5%_0.213_27.518)),var(--color-red-400,oklch(70.4%_0.191_22.216)))]',
};
const sizes = {
  default: 'h-9 px-4 text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)] gap-1.5',
  compact:
    'h-7 px-3 text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)] gap-1',
  icon: 'h-9 w-9 p-0 [&_svg]:h-4 [&_svg]:w-4',
  'icon-compact': 'h-7 w-7 p-0 [&_svg]:h-3.5 [&_svg]:w-3.5',
};
export function buttonClass(props: Look) {
  const size = buttonSize(props.size);
  return cn(
    'group relative isolate inline-flex items-center justify-center outline-none cursor-pointer select-none whitespace-nowrap transition-colors duration-80 disabled:not-aria-busy:opacity-50 disabled:pointer-events-none focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]',
    variants[props.variant ?? 'primary'],
    sizes[size],
    !!props.leadingIcon && size === 'compact' && 'pl-2',
    !!props.leadingIcon && size === 'default' && 'pl-3',
    (!!props.trailingIcon || !!props.shortcut?.length) && size === 'compact' && 'pr-2',
    (!!props.trailingIcon || !!props.shortcut?.length) && size === 'default' && 'pr-3',
    shapeClass(props.radius),
    props.className,
  );
}

const bgVariants: Record<string, string> = {
  primary:
    '[--btn-bg:var(--foreground)] group-hover:[--btn-bg:color-mix(in_oklab,var(--foreground)_90%,var(--background))] group-active:[--btn-bg:color-mix(in_oklab,var(--foreground)_80%,var(--background))] bg-[var(--btn-bg)] shadow-[0_0_0_1px_var(--btn-bg)] group-active:shadow-[0_0_0_0px_var(--btn-bg)]',
  secondary:
    '[--btn-bg:var(--tint)] group-hover:[--btn-bg:var(--tint-hover)] group-active:[--btn-bg:var(--tint)] bg-[var(--btn-bg)] shadow-[0_0_0_1px_var(--btn-bg)] group-active:shadow-[0_0_0_0px_var(--btn-bg)]',
  // The border ring is an outer 1px shadow at rest that hands off to an
  // inset 1px shadow when pressed, so the ring moves inward with the
  // surface. The translucent fill only ever reaches the ring's inner edge
  // (exactly the surface box), so it needs no spread of its own.
  tertiary:
    'bg-transparent shadow-[0_0_0_1px_var(--border),inset_0_0_0_0px_var(--border)] group-hover:bg-hover group-active:bg-active group-active:shadow-[0_0_0_0px_var(--border),inset_0_0_0_1px_var(--border)]',
  // Translucent fill + same-color spread never double up: outer shadows
  // render only outside the surface box.
  ghost:
    'bg-transparent shadow-[0_0_0_1px_transparent] group-hover:bg-hover group-hover:shadow-[0_0_0_1px_var(--hover)] group-active:bg-active group-active:shadow-[0_0_0_0px_var(--active)]',
  // shadcn's destructive, a red wash under red text, a step stronger:
  // 15% at rest and 25% on hover, 20/30 in dark mode. Pressing returns
  // to the rest wash, as secondary does.
  destructive:
    '[--btn-bg:light-dark(color-mix(in_oklab,var(--btn-red)_15%,transparent),color-mix(in_oklab,var(--btn-red)_20%,transparent))] group-hover:[--btn-bg:light-dark(color-mix(in_oklab,var(--btn-red)_25%,transparent),color-mix(in_oklab,var(--btn-red)_30%,transparent))] group-active:[--btn-bg:light-dark(color-mix(in_oklab,var(--btn-red)_15%,transparent),color-mix(in_oklab,var(--btn-red)_20%,transparent))] bg-[var(--btn-bg)] shadow-[0_0_0_1px_var(--btn-bg)] group-active:shadow-[0_0_0_0px_var(--btn-bg)]',
};

/* A loading button's fill: each variant above minus its group-hover: and
   group-active: overrides, so it holds the rest colors while the pointer is
   still over the button that was just clicked. */
const loadingBgVariants: Record<string, string> = Object.fromEntries(
  Object.entries(bgVariants).map(([variant, classes]) => [
    variant,
    classes
      .split(' ')
      .filter((c) => !c.startsWith('group-hover:') && !c.startsWith('group-active:'))
      .join(' '),
  ]),
);

/* Forced-active (`active` prop): pressed colors at full size; the
   geometric press-collapse still reacts on top. */
const activeBgVariants: Record<string, string> = {
  primary:
    '[--btn-bg:color-mix(in_oklab,var(--foreground)_80%,var(--background))] bg-[var(--btn-bg)] shadow-[0_0_0_1px_var(--btn-bg)] group-active:shadow-[0_0_0_0px_var(--btn-bg)]',
  secondary:
    '[--btn-bg:var(--tint)] bg-[var(--btn-bg)] shadow-[0_0_0_1px_var(--btn-bg)] group-active:shadow-[0_0_0_0px_var(--btn-bg)]',
  tertiary:
    'bg-active shadow-[0_0_0_1px_var(--border),inset_0_0_0_0px_var(--border)] group-active:shadow-[0_0_0_0px_var(--border),inset_0_0_0_1px_var(--border)]',
  ghost: 'bg-active shadow-[0_0_0_1px_var(--active)] group-active:shadow-[0_0_0_0px_var(--active)]',
  destructive:
    '[--btn-bg:light-dark(color-mix(in_oklab,var(--btn-red)_25%,transparent),color-mix(in_oklab,var(--btn-red)_30%,transparent))] bg-[var(--btn-bg)] shadow-[0_0_0_1px_var(--btn-bg)] group-active:shadow-[0_0_0_0px_var(--btn-bg)]',
};

export function surfaceClass(props: Look) {
  const variant = props.variant ?? 'primary';
  return cn(
    'absolute inset-px rounded-[inherit] transition-[box-shadow,background-color] [transition-duration:180ms,80ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1),ease] group-active:[transition-duration:80ms,80ms]',
    (props.active ? activeBgVariants : props.loading ? loadingBgVariants : bgVariants)[variant],
  );
}
export const contentClass = 'relative inline-flex items-center justify-center gap-[inherit]';
export const reservedClass = 'flex items-center justify-center gap-[inherit] opacity-0';
export const spinnerClass = 'absolute inset-0 flex items-center justify-center';
export const turnClass =
  'origin-center [transform-box:fill-box] animate-[spinner-turn_1s_cubic-bezier(0.65,0,0.35,1)_infinite] motion-reduce:[animation-duration:2s]';
export const breatheClass =
  'animate-[spinner-breathe_1s_cubic-bezier(0.65,0,0.35,1)_infinite] motion-reduce:[animation-duration:2s]';
export const iconOnlyClass =
  '[&_svg]:stroke-[1.5] [&_svg]:transition-[stroke-width] [&_svg]:duration-80 group-hover:[&_svg]:stroke-[2]';
export const labelClass = '[text-box:trim-both_cap_alphabetic]';
// Callers supply rendered icons, so apply the icon props to their SVG descendants.
export function renderedIconClass(compact: boolean, loading: boolean) {
  return cn(
    'contents',
    compact ? '[&_svg]:size-3.5' : '[&_svg]:size-4',
    loading ? '[&_svg]:stroke-[2]' : iconOnlyClass,
  );
}
