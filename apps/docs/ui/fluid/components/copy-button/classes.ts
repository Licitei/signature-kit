import { cn } from '../../lib/utils';
export const copyButtonClass = (className?: string) => cn('w-fit shrink-0', className);
export const copyIconClass = 'grid shrink-0';
export const announcementClass = 'sr-only';
export function iconStyle(size: 'compact' | 'default' | undefined) {
  const dimension = size === 'compact' ? '14px' : '16px';
  return { width: dimension, height: dimension };
}
// The motion spans in CopyPromptIcon enter in 80ms and leave in 60ms.
export function glyphClass(shown: boolean) {
  return cn(
    'col-start-1 row-start-1 flex',
    'transition-[opacity,scale,filter] motion-reduce:transition-none',
    shown
      ? 'opacity-100 scale-100 blur-0 duration-80 ease-out'
      : 'opacity-0 scale-60 blur-[4px] duration-60 ease-in',
  );
}
