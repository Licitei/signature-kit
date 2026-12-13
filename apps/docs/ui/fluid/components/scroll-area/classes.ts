import { cn } from '../../lib/utils';
import { shapeClass } from '../shape';
type Axis = 'horizontal' | 'vertical';
export const root = (name?: string) => cn('relative overflow-hidden', name);
export const viewport = (axis: Axis | 'both', name?: string) =>
  cn(
    'size-full rounded-[inherit] focus-visible:outline-offset-[-1px]',
    axis === 'vertical' && 'overflow-y-auto',
    axis === 'horizontal' && 'overflow-x-auto',
    axis === 'both' && 'overflow-auto',
    // No overscroll-behavior, as upstream: an area with nothing left to
    // scroll hands the wheel on to the page. A user that needs containment
    // (the data table, sideways) states it itself.
    'base-ui-disable-scrollbar [&.base-ui-disable-scrollbar]:[scrollbar-width:none] [&.base-ui-disable-scrollbar::-webkit-scrollbar]:hidden',
    name,
  );
export const content = 'min-w-full w-full flow-root';
export const bar = (axis: Axis) =>
  cn(
    'group/scrollbar z-20 flex touch-none select-none',
    'opacity-0 transition-opacity duration-120 ease-out delay-160',
    'data-[visible]:opacity-100 data-[visible]:duration-160 data-[visible]:delay-0',
    'pointer-events-none data-[visible]:pointer-events-auto',
    axis === 'vertical' ? 'h-full w-2.5' : 'h-2.5 w-full flex-col',
    'absolute',
    axis === 'vertical' ? 'right-0 top-0' : 'bottom-0 left-0',
  );
export const thumb = (axis: Axis, radius?: string) =>
  cn(
    'relative bg-[rgb(var(--overlay)/0.08)] transition-[background-color,width,height] duration-160 ease-in-out',
    'group-hover/scrollbar:bg-[rgb(var(--overlay)/0.12)] active:!bg-[rgb(var(--overlay)/0.16)]',
    shapeClass(radius),
    axis === 'vertical'
      ? 'mx-auto my-1 w-1 -translate-x-0.5 group-hover/scrollbar:w-1.5'
      : 'my-auto mx-1 h-1 -translate-y-0.5 group-hover/scrollbar:h-1.5',
    'shrink-0',
  );
