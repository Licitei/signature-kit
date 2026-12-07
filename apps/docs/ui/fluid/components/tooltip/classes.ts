import { cn } from '../../lib/utils';
import type { Radius } from '../shape';
const bubbleText =
  'text-background text-[length:var(--fs-caption,12px)] leading-[var(--lh-caption,16px)] px-2 py-1 [text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both]:py-2';
const corner = (radius?: Radius) =>
  radius === 'pill' ? 'rounded-[20px]' : radius === 'sharp' ? 'rounded-[1px]' : 'rounded-lg';
export const normal = "'wght' 400, 'opsz' 14";
export const shape = (radius?: Radius) => cn('absolute bg-foreground', corner(radius));
export const label = (radius?: Radius) => cn('bg-foreground', bubbleText, corner(radius));
export const groupLabel = cn(bubbleText, 'relative');
export const previous = cn(
  bubbleText,
  'pointer-events-none absolute left-1/2 top-1/2 w-max -translate-x-1/2 -translate-y-1/2',
);
export const panel = (contentClassName?: string) =>
  cn(
    'z-[var(--z-tooltip,70)] pointer-events-none [&[popover]]:m-0 [&[popover]]:p-0 [&[popover]]:border-0 [&[popover]]:bg-transparent [&[popover]]:overflow-visible',
    contentClassName,
  );
export const shortcutRow = 'flex items-center gap-2';
export const shortcut = '-my-[5px]';
export const shortcutText = '[text-box:trim-both_cap_alphabetic]';
