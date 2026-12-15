// Ported from Fluid Functionalism (MIT, Micka Touillaud).
export interface ItemRect {
  top: number;
  height: number;
  left: number;
  width: number;
}

export interface PickNearestInput {
  axis: 'x' | 'y' | 'xy';
  /** The pointer, in viewport coordinates. */
  point: { x: number; y: number };
  /** Item rects in the container's layout space (sparse: unregistered slots
   *  are undefined). */
  rects: readonly (ItemRect | undefined)[];
  /** The container's bounding rect and live scroll / border offsets, which
   *  map layout rects into the pointer's viewport space. */
  containerRect: { left: number; top: number; width: number; height: number };
  scroll: { x: number; y: number };
  border: { x: number; y: number };
  /** Layout size of the container, so a cumulative ancestor `transform:
   *  scale` (a popup mid scale-in) can be factored out per axis. */
  layoutSize: { width: number; height: number };
  /** Skips an item without unregistering it. */
  isDisabled?: (index: number) => boolean;
}

/**
 * The rule, as one pure function: an item the pointer is inside wins;
 * otherwise the item whose center is nearest does, so a pointer in a gap, in
 * the padding, or past the last row still lands. `y` and `x` measure one
 * coordinate; `xy` measures the straight line to each center. Ties keep the
 * first item. The hook calls this once per animation frame; the docs page
 * times it.
 */
export function pickNearest({
  axis,
  point,
  rects,
  containerRect,
  scroll,
  border,
  layoutSize,
  isDisabled,
}: PickNearestInput): number | null {
  const scaleX = layoutSize.width > 0 ? containerRect.width / layoutSize.width : 1;
  const scaleY = layoutSize.height > 0 ? containerRect.height / layoutSize.height : 1;
  const pick: { closestIndex: number | null; closestDistance: number; containingIndex: number | null } =
    { closestIndex: null, closestDistance: Infinity, containingIndex: null };
  const consider = (index: number, inside: boolean, distance: number) => {
    if (inside) pick.containingIndex = index;
    if (distance < pick.closestDistance) {
      pick.closestDistance = distance;
      pick.closestIndex = index;
    }
  };

  rects.forEach((r, index) => {
    if (!r) return;
    if (isDisabled?.(index)) return;

    if (axis === 'xy') {
      const left = containerRect.left + (border.x + r.left - scroll.x) * scaleX;
      const top = containerRect.top + (border.y + r.top - scroll.y) * scaleY;
      const width = r.width * scaleX;
      const height = r.height * scaleY;
      consider(
        index,
        point.x >= left && point.x <= left + width && point.y >= top && point.y <= top + height,
        Math.hypot(point.x - (left + width / 2), point.y - (top + height / 2)),
      );
      return;
    }

    const horizontal = axis === 'x';
    const mousePos = horizontal ? point.x : point.y;
    const scale = horizontal ? scaleX : scaleY;
    const itemStart =
      (horizontal ? containerRect.left : containerRect.top) +
      ((horizontal ? border.x : border.y) +
        (horizontal ? r.left : r.top) -
        (horizontal ? scroll.x : scroll.y)) *
        scale;
    const itemSize = (horizontal ? r.width : r.height) * scale;
    consider(
      index,
      mousePos >= itemStart && mousePos <= itemStart + itemSize,
      Math.abs(mousePos - (itemStart + itemSize / 2)),
    );
  });

  return pick.containingIndex ?? pick.closestIndex;
}
