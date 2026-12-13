import { cn } from '../../lib/utils';
type Size = 'compact' | 'default';
const body = (s: Size) =>
  s === 'compact'
    ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
    : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]';
const caption = (s: Size) =>
  s === 'compact'
    ? 'text-[length:var(--fs-caption-compact,11px)] leading-[var(--lh-caption-compact,14px)]'
    : 'text-[length:var(--fs-caption,12px)] leading-[var(--lh-caption,16px)]';
export const menu = (className?: string) =>
  cn('relative w-full max-h-[inherit] overflow-hidden', className);
export const frame = 'max-h-[inherit] overflow-hidden';
export const column = 'flex max-h-[inherit] min-h-0 flex-col';
export const input = (s: Size) =>
  cn(
    'group/command-input flex shrink-0 items-center',
    s === 'compact' ? 'h-10 gap-2 px-3' : 'h-12 gap-2.5 px-4',
  );
export const inputIcon = (s: Size) =>
  cn(
    'flex shrink-0 text-muted-foreground transition-[color,stroke-width] duration-80 group-focus-within/command-input:text-foreground group-focus-within/command-input:[&_svg]:stroke-[2] [&_svg]:stroke-[1.5] [&_svg[data-library=HugeIcons]>path]:stroke-[1.5]',
    s === 'compact' ? '[&_svg]:size-3.5' : '[&_svg]:size-4',
  );
export const field = (s: Size) =>
  cn(
    'min-w-0 flex-1 rounded-none bg-transparent text-foreground placeholder:text-muted-foreground outline-none font-[inherit]',
    s === 'compact'
      ? 'text-[length:var(--fs-subtitle-compact,13px)] leading-5'
      : 'text-[length:var(--fs-subtitle,14px)] leading-6',
    'pointer-coarse:text-[16px]',
  );
const tabsPadding = (s: Size) => (s === 'compact' ? 'px-2 pb-1.5' : 'px-2.5 pb-2');
export const tabs = (s: Size) =>
  cn('flex shrink-0 items-center', s === 'compact' ? 'gap-1 px-2 pb-1.5' : 'gap-2 px-2.5 pb-2');
export const tabsList = 'flex min-w-0 flex-1 items-center';
const controlWidth =
  '[&_[role=combobox]]:w-auto [&_[role=combobox]]:min-w-0 [&_[data-slot=select-field]]:w-auto [&_[data-slot=select-field]]:min-w-0 [&_[data-slot=select]]:w-auto [&_[data-slot=select]]:min-w-0';
export const tabsTrailing = cn('ml-auto flex shrink-0 items-center', controlWidth);
export const filters = (s: Size) =>
  cn('flex shrink-0 items-center gap-1', controlWidth, 'flex-wrap', tabsPadding(s));
export const scroll =
  'scroll-divider flex min-h-0 flex-1 flex-col border-t border-border/60 [&::before]:!-top-px [&:last-child::after]:!hidden';
export const viewport = 'scroll-fade h-auto min-h-0 flex-1';
export const list =
  'relative flex flex-col gap-1 p-1 outline-none data-[empty]:justify-center data-[empty]:p-0';
export const group = 'flex flex-col gap-0.5';
export const heading = (s: Size) =>
  cn(
    'flex shrink-0 items-center text-muted-foreground',
    s === 'compact' ? 'h-6 px-1.5' : 'h-7 px-2',
    caption(s),
  );
export const item = (
  s: Size,
  r: string | undefined,
  active: boolean,
  item: { destructive?: boolean; disabled?: boolean },
) =>
  cn(
    'relative z-10 flex shrink-0 items-center cursor-pointer select-none outline-none',
    s === 'compact' ? 'h-7 gap-1 px-1.5' : 'h-9 gap-2 px-2',
    body(s),
    r === 'sharp' ? 'rounded-[1px]' : 'rounded-lg',
    'transition-[color] duration-80',
    item.destructive
      ? active
        ? 'text-destructive'
        : 'text-destructive/80'
      : active
        ? 'text-foreground'
        : 'text-muted-foreground',
    item.disabled && 'opacity-50 pointer-events-none',
  );
export const itemIcon = (s: Size) =>
  cn(
    'flex shrink-0 [&_svg]:transition-[color,stroke-width] [&_svg]:duration-80 [&_svg]:stroke-[1.5] [[aria-selected=true]_&]:[&_svg]:stroke-2',
    s === 'compact' ? '[&_svg]:size-3.5' : '[&_svg]:size-4',
  );
export const itemText = 'flex min-w-0 flex-1 items-baseline gap-2';
export const itemLabel = 'truncate [text-box:trim-both_cap_alphabetic] py-1 -my-1';
export const itemDescription =
  'min-w-0 truncate [text-box:trim-both_cap_alphabetic] py-1 -my-1 text-muted-foreground';
export const shortcut = 'ml-auto align-middle data-[inline]:ml-0';
export const empty = (s: Size) => cn('px-3 py-6 text-center text-muted-foreground', body(s));
export const footer = (s: Size) =>
  cn(
    'flex shrink-0 items-center overflow-hidden text-muted-foreground',
    s === 'compact' ? 'h-8 gap-3 px-3' : 'h-10 gap-4 px-4',
    caption(s),
  );
export const hint = 'flex shrink-0 items-center gap-1.5';
export const footerAction = 'ml-auto flex min-w-0 items-center gap-1.5 text-foreground';
export const footerActionLabel = 'truncate';
export const dialog =
  'top-[max(12dvh,calc(50dvh-220px))] flex max-h-[min(440px,76dvh)] flex-col overflow-hidden p-0';
