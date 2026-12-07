import { cn } from '../../lib/utils';

export type Tone = 'default' | 'inverted';
const cap =
  'inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-[2px] px-1 font-mono text-[length:var(--fs-micro,11px)] leading-none';
const tones = {
  default: 'bg-foreground/[0.08] text-muted-foreground',
  inverted: 'bg-background/15 text-background',
};

export function capClass(tone: Tone, glyph: boolean, className?: string) {
  return cn(cap, tones[tone], glyph && 'font-sans', className);
}
export function capsClass(className?: string) {
  return cn('inline-flex shrink-0 items-center gap-0.5', className);
}
