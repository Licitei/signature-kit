import { cn } from '../../lib/utils';
export function focusRingClass(radius?: string) {
  const round =
    radius === 'sharp' ? 'rounded-[3px]' : radius === 'pill' ? 'rounded-[22px]' : 'rounded-[10px]';
  return cn(
    'absolute',
    round,
    'pointer-events-none z-20 border border-[color:var(--focus-ring,#6B97FF)]',
  );
}
