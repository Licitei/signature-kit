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
 * The rule: an item the pointer is inside wins;
 * otherwise the item whose center is nearest does, so a pointer in a gap, in
 * the padding, or past the last row still lands. `y` and `x` measure one
 * coordinate; `xy` measures the straight line to each center. Ties keep the
 * first item. Each hover mount owns one picker and calls it once per
 * animation frame; the docs page times it.
 */
export function createNearestPicker(): (input: PickNearestInput) => number | null {
  const scan: {
    input: PickNearestInput | undefined;
    scaleX: number;
    scaleY: number;
    closestIndex: number | null;
    closestDistance: number;
    containingIndex: number | null;
  } = {
    input: undefined,
    scaleX: 1,
    scaleY: 1,
    closestIndex: null,
    closestDistance: Infinity,
    containingIndex: null,
  };
  const consider = (index: number, inside: boolean, distance: number) => {
    if (inside) scan.containingIndex = index;
    if (distance < scan.closestDistance) {
      scan.closestDistance = distance;
      scan.closestIndex = index;
    }
  };
  const visit = (r: ItemRect | undefined, index: number) => {
    const input = scan.input;
    if (!r || !input) return;
    if (input.isDisabled?.(index)) return;
    const { axis, point, containerRect, scroll, border } = input;

    if (axis === 'xy') {
      const left = containerRect.left + (border.x + r.left - scroll.x) * scan.scaleX;
      const top = containerRect.top + (border.y + r.top - scroll.y) * scan.scaleY;
      const width = r.width * scan.scaleX;
      const height = r.height * scan.scaleY;
      consider(
        index,
        point.x >= left && point.x <= left + width && point.y >= top && point.y <= top + height,
        Math.hypot(point.x - (left + width / 2), point.y - (top + height / 2)),
      );
      return;
    }

    const horizontal = axis === 'x';
    const mousePos = horizontal ? point.x : point.y;
    const scale = horizontal ? scan.scaleX : scan.scaleY;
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
  };

  return (input) => {
    const { containerRect, layoutSize } = input;
    scan.input = input;
    scan.scaleX = layoutSize.width > 0 ? containerRect.width / layoutSize.width : 1;
    scan.scaleY = layoutSize.height > 0 ? containerRect.height / layoutSize.height : 1;
    scan.closestIndex = null;
    scan.closestDistance = Infinity;
    scan.containingIndex = null;
    input.rects.forEach(visit);
    scan.input = undefined;
    return scan.containingIndex ?? scan.closestIndex;
  };
}
