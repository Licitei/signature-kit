import { cn } from '../../lib/utils';
export const popupMotionClass =
  'origin-top [--popup-enter-y:-4px] ' +
  'data-[side=top]:origin-bottom data-[side=top]:[--popup-enter-y:4px] ' +
  '[[data-side=top]_&]:origin-bottom [[data-side=top]_&]:[--popup-enter-y:4px] ' +
  'data-[side=left]:origin-right data-[side=left]:[--popup-enter-y:0px] ' +
  '[[data-side=left]_&]:origin-right [[data-side=left]_&]:[--popup-enter-y:0px] ' +
  'data-[side=right]:origin-left data-[side=right]:[--popup-enter-y:0px] ' +
  '[[data-side=right]_&]:origin-left [[data-side=right]_&]:[--popup-enter-y:0px]';
export const panel = cn(
  'group/popup flex flex-col max-w-full overflow-hidden select-none outline-none z-[var(--z-popover,60)] rounded-xl data-[radius=sharp]:rounded-[1px] text-foreground bg-surface-3 shadow-surface-3',
  popupMotionClass,
  'data-[placement^=top]:origin-bottom data-[placement^=top]:[--popup-enter-y:4px] data-[placement^=left]:origin-right data-[placement^=left]:[--popup-enter-y:0px] data-[placement^=right]:origin-left data-[placement^=right]:[--popup-enter-y:0px]',
  'transition-[transform,opacity] duration-80 ease-out data-[leave]:duration-60 data-[leave]:pointer-events-none data-[closed]:opacity-0 data-[closed]:[transform:translateY(var(--popup-enter-y))_scaleY(.96)] data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 data-[starting-style]:[transform:translateY(var(--popup-enter-y))_scaleY(.96)] data-[ending-style]:[transform:translateY(var(--popup-enter-y))_scaleY(.96)] data-[ending-style]:duration-60 data-[ending-style]:pointer-events-none motion-reduce:transition-none',
  '[[data-popup-positioner]_&]:[--button-width:var(--anchor-width)]',
);
export const positioner = 'm-0 p-0 border-0 bg-transparent overflow-visible text-inherit';
export const shield =
  'pointer-events-auto fixed inset-0 z-[calc(var(--z-popover,60)-1)] [&[popover]]:w-auto [&[popover]]:h-auto [&[popover]]:m-0 [&[popover]]:p-0 [&[popover]]:border-0 [&[popover]]:bg-transparent [&[popover]]:overflow-visible';
export const viewport =
  '!h-auto max-h-[inherit] [&>div[style]]:!block [&>div[style]]:!min-w-0 [--scroll-fade-size:32px] relative min-h-0 overflow-auto overscroll-contain p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden';
export const row =
  'relative z-10 flex h-9 shrink-0 items-center gap-2 rounded-lg px-2 cursor-pointer outline-none group/popup-row group-data-[size=compact]/popup:h-7 group-data-[size=compact]/popup:gap-1 group-data-[size=compact]/popup:px-1.5 group-data-[radius=sharp]/popup:rounded-[1px] aria-disabled:opacity-50 aria-disabled:pointer-events-none data-[disabled]:opacity-50 data-[disabled]:pointer-events-none';
export const content = 'contents';
export const leading = 'flex shrink-0 items-center';
export const label =
  'inline-grid min-w-0 flex-1 text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)] group-data-[size=compact]/popup:text-[length:var(--fs-body-compact,12px)] group-data-[size=compact]/popup:leading-[var(--lh-body-compact,18px)]';
export const reserve =
  'col-start-1 row-start-1 invisible before:content-[attr(data-label)] truncate pt-[0.25em] -mt-[0.25em] pb-[0.25em] -mb-[0.25em] [text-box:trim-both_cap_alphabetic]';
const active =
  'group-aria-selected/popup-row:text-foreground group-aria-checked/popup-row:text-foreground group-data-[selected=true]/popup-row:text-foreground group-data-[active]/popup-row:text-foreground group-data-[highlighted]/popup-row:text-foreground group-data-[fluid-hover-active]/popup-row:text-foreground';
const tint = (destructive = false) =>
  destructive
    ? 'text-destructive/80 group-data-[active]/popup-row:text-destructive group-data-[highlighted]/popup-row:text-destructive group-data-[fluid-hover-active]/popup-row:text-destructive'
    : cn('text-muted-foreground', active);
export const visible = (destructive?: boolean) =>
  cn(
    'col-start-1 row-start-1 truncate pt-[0.25em] -mt-[0.25em] pb-[0.25em] -mb-[0.25em] transition-[color,font-variation-settings] duration-80 [text-box:trim-both_cap_alphabetic]',
    tint(destructive),
    "[font-variation-settings:'wght'_400,'opsz'_14] group-data-[selected=true]/popup-row:[font-variation-settings:'wght'_550,'opsz'_18] group-aria-checked/popup-row:[font-variation-settings:'wght'_550,'opsz'_18]",
  );
export const icon = (destructive?: boolean) =>
  cn(
    'inline-grid shrink-0 size-4 group-data-[size=compact]/popup:size-3.5 [&_svg]:size-full [&_svg]:stroke-[1.5] [&_svg]:transition-[color,stroke-width] [&_svg]:duration-80 group-aria-selected/popup-row:[&_svg]:stroke-2 group-aria-checked/popup-row:[&_svg]:stroke-2 group-data-[selected=true]/popup-row:[&_svg]:stroke-2 group-data-[active]/popup-row:[&_svg]:stroke-2 group-data-[highlighted]/popup-row:[&_svg]:stroke-2 group-data-[fluid-hover-active]/popup-row:[&_svg]:stroke-2',
    tint(destructive),
  );
export const check =
  'text-foreground shrink-0 flex size-4 group-data-[size=compact]/popup:size-3.5 [&_svg]:size-full [&_path]:[stroke-dasharray:1] [&_path]:[stroke-dashoffset:1] [&_path]:transition-[stroke-dashoffset] [&_path]:duration-40 [&_path]:ease-in group-aria-selected/popup-row:[&_path]:[stroke-dashoffset:0] group-aria-checked/popup-row:[&_path]:[stroke-dashoffset:0] group-data-[selected=true]/popup-row:[&_path]:[stroke-dashoffset:0] motion-reduce:[&_path]:transition-none';
export const heading =
  'block px-2 py-1.5 shrink-0 text-muted-foreground text-[length:var(--fs-caption,12px)] leading-[var(--lh-caption,16px)] group-data-[size=compact]/popup:text-[length:var(--fs-caption-compact,11px)] group-data-[size=compact]/popup:leading-[var(--lh-caption-compact,14px)]';
export const separator = '-mx-1 my-1 h-px shrink-0 bg-border/60';
export const selection =
  'absolute rounded-lg group-data-[radius=sharp]/popup:rounded-[1px] bg-active pointer-events-none z-0';
