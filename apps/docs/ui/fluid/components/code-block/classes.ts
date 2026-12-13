import { cn } from '../../lib/utils';
import { shapeClass } from '../shape';
import { glyphClass } from '../copy-button/classes';
type Look = {
  size?: 'compact' | 'default';
  radius?: string;
  wrap?: boolean;
  hideHeader?: boolean;
  className?: string;
};
const caption = (p: Look) =>
  p.size === 'compact'
    ? 'text-[length:var(--fs-caption-compact,11px)] leading-[var(--lh-caption-compact,14px)]'
    : 'text-[length:var(--fs-caption,12px)] leading-[var(--lh-caption,16px)]';
export const block = (p: Look) =>
  cn(
    'relative w-full min-w-0 overflow-hidden bg-[color-mix(in_oklab,currentColor_7%,transparent)] text-foreground',
    shapeClass(p.radius),
    p.wrap && '[&_[data-slot=scroll-area-content]]:w-full',
    p.className,
  );
export const header = (p: Look) =>
  cn(
    'flex items-center justify-between gap-2 pr-1.5',
    caption(p),
    'pl-[1em]',
    p.size === 'compact' ? 'h-8' : 'h-9',
  );
export const heading = 'min-w-0 truncate text-muted-foreground';
export const floatingCopy = 'absolute right-1.5 top-1.5 z-10';
export const copySlot = 'flex shrink-0';
export const copyButton = 'group/copy size-6 shrink-0';
export const glyphs = 'grid size-3.5 place-items-center';
export const copyGlyph = (shown: boolean) =>
  cn(
    glyphClass(!shown),
    '[&_svg]:size-3.5 [&_svg]:stroke-[1.5] [&_svg]:transition-[stroke-width] [&_svg]:duration-80 group-hover/copy:[&_svg]:stroke-[2]',
  );
export const resultGlyph = (shown: boolean, failed: boolean) =>
  cn(
    glyphClass(shown),
    failed && 'text-destructive',
    shown &&
      '[&_path]:[stroke-dasharray:1] [&_path]:[stroke-dashoffset:0] [&_path]:starting:[stroke-dashoffset:1] [&_path]:transition-[stroke-dashoffset] [&_path]:duration-80 [&_path]:ease-out motion-reduce:[&_path]:transition-none',
  );
export const viewport = (height?: number) =>
  height ? 'max-h-(--code-max-height) scroll-fade' : 'scroll-fade-x';
export const body = (p: Look) =>
  cn(
    'w-max min-w-full font-mono',
    'px-[1em] py-[0.75em]',
    !p.hideHeader && 'pt-0',
    p.hideHeader && 'pr-10',
    p.wrap && 'w-full',
    caption(p),
    '[&_pre]:m-0 [&_pre]:bg-transparent! [&_pre]:p-0 [&_pre]:[font:inherit] [&_code]:[font:inherit]',
    p.wrap ? '[&_pre]:whitespace-pre-wrap [&_pre]:break-words' : '[&_pre]:whitespace-pre',
    '[&_[data-slot=code-highlight]]:overflow-visible [&_[data-slot=code-highlight]]:[font:inherit] [&_[data-slot=code-highlight]_pre]:min-h-0 [&_[data-slot=code-highlight]_pre]:p-0',
  );
export const line = 'flex';
export const lineNumber = 'mr-4 shrink-0 select-none text-right tabular-nums text-muted-foreground';
export const lineText = 'min-w-0 flex-1';
export const highlight =
  'overflow-auto text-[13px] leading-5 [&_pre]:m-0 [&_pre]:p-4 [&_pre]:min-h-(--code-min-height) [&_pre]:bg-transparent! [&_pre]:font-mono [&_pre]:text-[length:inherit] [&_pre]:leading-[inherit] [&_code]:font-[inherit]';
