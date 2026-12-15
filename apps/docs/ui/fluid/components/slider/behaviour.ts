import { animate, type AnimationPlaybackControls } from 'motion';
import { fractionOfValue, nearestIndex, snapAndClamp } from './values';

export interface SliderVisualCallbacks {
  /** The mouse hovers the track at this value. */
  readonly hovered: (value: number) => void;
  /** The hover ended: the pointer left or pressed. */
  readonly left: () => void;
  /** The track's width, on mount and each resize. */
  readonly measured?: (width: number) => void;
  /** Escape ended a drag (the Effect UI port only: Foldkit's primitive
   * cancels its own drags). The values the drag started from, low then
   * high for a range. */
  readonly cancelled?: (values: readonly number[]) => void;
  /** Record a press's position for `pressedFraction` (the Effect UI port:
   * its kit runs on `steps` indices, so a press is placed by value here). */
  readonly tracksPress?: boolean;
  /** With `tracksPress`: a press or drag move changed `pressedFraction`. The
   * kit reports a move only when its index changes, so a drag between two
   * uneven steps by value is reported here. */
  readonly pressed?: () => void;
  /** A range's Home or End (the Effect UI port: its kit moves the focused
   * thumb). Upstream moves the first thumb to min on Home and the last to max
   * on End, whichever has focus, and focus follows; this takes the key, moves
   * focus, and reports the edge. */
  readonly edgeKey?: (edge: 'min' | 'max') => void;
}

interface SliderVisualState {
  motion: AnimationPlaybackControls | undefined;
  fillMotion: AnimationPlaybackControls | undefined;
  highMotion: AnimationPlaybackControls | undefined;
  highFillMotion: AnimationPlaybackControls | undefined;
  initialized: boolean;
  compactWidth: number | undefined;
  hoverFrame: number;
  origin: readonly number[];
  pointer: number | null;
  pressing: number | null;
}

/** Where the press or drag under way sits on each slider's usable travel. */
const pressed = new WeakMap<Element, number>();
/** The fraction (0 to 1) of usable travel under the pointer while a press or
 * drag is under way on this slider root; undefined otherwise, as for keys. */
export const pressedFraction = (root: Element): number | undefined => pressed.get(root);

/** Fluid's slider visuals on a `[data-slot=slider]` root: springs the handles and the
 * fill to the root's `data-value` (and `data-high-value`), and tracks the
 * hover preview. Returns the cleanup. */
export function mountSliderVisuals(
  root: HTMLElement,
  callbacks: SliderVisualCallbacks,
): () => void {
  const track = root.querySelector<HTMLElement>('[data-slot=slider-track]'),
    handle = root.querySelector<HTMLElement>('[data-slot=slider-handle]'),
    highHandle = root.querySelector<HTMLElement>('[data-slot=slider-handle][data-thumb="1"]');
  if (!track || !handle) return () => {};
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const state: SliderVisualState = {
    motion: undefined,
    fillMotion: undefined,
    highMotion: undefined,
    highFillMotion: undefined,
    initialized: false,
    compactWidth: undefined,
    hoverFrame: 0,
    origin: [],
    pointer: null,
    pressing: null,
  };
  const stopMotions = () => {
    state.motion?.stop();
    state.fillMotion?.stop();
    state.highMotion?.stop();
    state.highFillMotion?.stop();
  };
  const sync = () => {
    const compact = root.dataset.engine === 'compact';
    const min = Number(root.dataset.min),
      max = Number(root.dataset.max),
      value = Number(root.dataset.value);
    const raw = max === min ? 0 : (value - min) / (max - min);
    const fraction = Math.max(0, Math.min(1, raw));
    // ResizeObserver preserves fractional layout widths without ancestor transforms.
    const width = compact ? (state.compactWidth ?? track.clientWidth) : track.clientWidth;
    // Upstream's compact knob follows an out-of-range value past the track's
    // end (valueToPixel does not clamp); only the fill stops at the edge. The
    // pips/scrubber line is placed by `left`, which layout snaps to a whole
    // pixel, so its translate is rounded to land on the same column.
    const x = compact
      ? raw * (width - 20)
      : Math.round(
          root.dataset.engine === 'scrubber'
            ? fraction * width - 9 + (value === min ? 17 : 0)
            : fraction * width + 11 - 24 * fraction,
        );
    stopMotions();
    const direct =
      !state.initialized ||
      reduced.matches ||
      (root.hasAttribute('data-dragging') && root.dataset.engine !== 'pips');
    if (highHandle) {
      const highFraction = fractionOfValue(Number(root.dataset.highValue), min, max);
      const highX = highFraction * (width - 20);
      if (direct) {
        highHandle.style.transform = `translateX(${highX}px)`;
        track.style.setProperty('--slider-high-fraction', String(highFraction));
      } else {
        state.highMotion = animate(
          highHandle,
          { x: highX },
          { type: 'spring', duration: 0.16, bounce: 0 },
        );
        state.highFillMotion = animate(
          track,
          { '--slider-high-fraction': highFraction },
          { type: 'spring', duration: 0.16, bounce: 0 },
        );
      }
    }
    if (direct) {
      handle.style.transform = `translateX(${x}px)`;
      track.style.setProperty('--slider-visual-fraction', String(fraction));
    } else {
      state.motion = animate(handle, { x }, { type: 'spring', duration: 0.16, bounce: 0 });
      state.fillMotion = animate(
        track,
        { '--slider-visual-fraction': fraction },
        { type: 'spring', duration: 0.16, bounce: 0 },
      );
    }
    state.initialized = true;
  };
  /** The pointer's place on the usable travel: inside the knob's 10px
   * inset on the compact engine, the whole track otherwise. */
  const travelFraction = (clientX: number) => {
    const width = track.clientWidth,
      bounds = track.getBoundingClientRect();
    const scale = bounds.width / track.offsetWidth || 1;
    const x = Math.max(0, Math.min(width, (clientX - bounds.left) / scale - track.clientLeft));
    return root.dataset.engine === 'compact'
      ? Math.max(0, Math.min(1, (x - 10) / Math.max(1, width - 20)))
      : x / Math.max(1, width);
  };
  const move = (event: PointerEvent) => {
    if (
      event.pointerType !== 'mouse' ||
      root.hasAttribute('data-disabled') ||
      root.hasAttribute('data-dragging')
    )
      return;
    cancelAnimationFrame(state.hoverFrame);
    state.hoverFrame = requestAnimationFrame(() => {
      const min = Number(root.dataset.min),
        max = Number(root.dataset.max),
        step = Number(root.dataset.step);
      const width = track.clientWidth;
      const compact = root.dataset.engine === 'compact';
      const fraction = travelFraction(event.clientX);
      const steps = root.dataset.steps ? root.dataset.steps.split(',').map(Number) : [];
      const raw = min + fraction * (max - min);
      const value = steps.length
        ? steps[nearestIndex(raw, steps)]!
        : snapAndClamp(raw, min, max, step);
      const snapped = fractionOfValue(value, min, max);
      const cursor = compact ? 10 + snapped * (width - 20) : snapped * width;
      const edge = value === min ? 0 : value === max ? width : cursor;
      const current =
        Number(getComputedStyle(track).getPropertyValue('--slider-visual-fraction')) || 0;
      const lowX = compact
        ? new DOMMatrixReadOnly(getComputedStyle(handle).transform).m41 + 10
        : root.dataset.engine === 'pips'
          ? current * width + (Number(root.dataset.value) === min ? 0 : 20 - 20 * current)
          : current * width;
      const highX = highHandle
        ? new DOMMatrixReadOnly(getComputedStyle(highHandle).transform).m41 + 10
        : undefined;
      const handleX =
        highX !== undefined && Math.abs(cursor - highX) < Math.abs(cursor - lowX) ? highX : lowX;
      root.style.setProperty('--slider-hover-x', `${cursor}px`);
      root.style.setProperty('--slider-tooltip-x', `${track.offsetLeft + cursor}px`);
      root.style.setProperty('--slider-tooltip-y', `${track.offsetTop - 20}px`);
      root.style.setProperty('--slider-hover-left', `${Math.min(handleX, edge)}px`);
      root.style.setProperty('--slider-hover-width', `${Math.abs(edge - handleX)}px`);
      root.dataset.hoverDirection = cursor > handleX ? 'right' : 'left';
      callbacks.hovered(value);
    });
  };
  const leave = () => {
    cancelAnimationFrame(state.hoverFrame);
    callbacks.left();
  };
  // A press ends the hover preview, and drag moves don't restart it:
  // after release it waits for the next move, as upstream's does.
  // The values and pointer of the press under way, for Escape to restore.
  const press = (event: PointerEvent) => {
    leave();
    state.origin = [
      Number(root.dataset.value),
      ...(root.dataset.highValue ? [Number(root.dataset.highValue)] : []),
    ];
    state.pointer = event.pointerId;
  };
  const escape = (event: KeyboardEvent) => {
    const pointer = state.pointer;
    if (event.key !== 'Escape' || pointer === null || !root.hasAttribute('data-dragging')) return;
    // Ends the kit's drag as a cancelled pointer would.
    root.ownerDocument.dispatchEvent(new PointerEvent('pointercancel', { pointerId: pointer }));
    state.pointer = null;
    callbacks.cancelled?.(state.origin);
  };
  if (callbacks.cancelled) root.ownerDocument.addEventListener('keydown', escape);
  // Captured at the document, before the kit's delegated handlers read the
  // same event, so its Moved report can be placed by value.
  const pressAt = (event: PointerEvent) => {
    if (event.button !== 0 || !(event.target instanceof Node) || !track.contains(event.target))
      return;
    state.pressing = event.pointerId;
    pressed.set(root, travelFraction(event.clientX));
    callbacks.pressed?.();
  };
  const dragAt = (event: PointerEvent) => {
    if (event.pointerId !== state.pressing) return;
    pressed.set(root, travelFraction(event.clientX));
    callbacks.pressed?.();
  };
  const release = (event: PointerEvent) => {
    if (event.pointerId !== state.pressing) return;
    state.pressing = null;
    // After the kit's own release handling has read it.
    queueMicrotask(() => pressed.delete(root));
  };
  const documentEvents = [
    ['pointerdown', pressAt],
    ['pointermove', dragAt],
    ['pointerup', release],
    ['pointercancel', release],
  ] as const;
  const edgeKeys = (event: KeyboardEvent) => {
    if ((event.key !== 'Home' && event.key !== 'End') || !callbacks.edgeKey) return;
    const thumbs = [...root.querySelectorAll<HTMLInputElement>('input[type=range]')];
    if (thumbs.length !== 2 || !thumbs.includes(event.target as HTMLInputElement)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const edge = event.key === 'Home' ? 'min' : 'max';
    thumbs[edge === 'min' ? 0 : 1]!.focus();
    callbacks.edgeKey(edge);
  };
  if (callbacks.edgeKey) root.ownerDocument.addEventListener('keydown', edgeKeys, true);
  if (callbacks.tracksPress)
    for (const [type, listener] of documentEvents)
      root.ownerDocument.addEventListener(type, listener, true);
  const hoverMove = (event: PointerEvent) => {
    if (root.hasAttribute('data-dragging') || event.buttons) return;
    move(event);
  };
  track.addEventListener('pointerenter', hoverMove);
  track.addEventListener('pointermove', hoverMove);
  track.addEventListener('pointerleave', leave);
  track.addEventListener('pointerdown', press);
  // A slider unmounted mid-hover (inside a closing popover) never saw
  // its pointerleave: a remount not under the pointer clears it.
  if (!track.matches(':hover')) callbacks.left();
  const change = new MutationObserver(sync);
  change.observe(root, {
    attributes: true,
    attributeFilter: [
      'data-value',
      'data-high-value',
      'data-engine',
      'data-min',
      'data-max',
      'data-dragging',
    ],
  });
  const resize = new ResizeObserver(([entry]) => {
    // Content width plus the inline padding, which the Effect UI port puts
    // on the compact track (evenly) so the kit maps the pointer inside the
    // knob's inset. `contentRect.left` is the left padding.
    if (entry) {
      const compactWidth = entry.contentRect.width + 2 * (entry.contentRect.left || 0);
      state.compactWidth = compactWidth;
      callbacks.measured?.(compactWidth);
    }
    sync();
  });
  resize.observe(track);
  sync();
  return () => {
    stopMotions();
    cancelAnimationFrame(state.hoverFrame);
    track.removeEventListener('pointerenter', hoverMove);
    track.removeEventListener('pointermove', hoverMove);
    track.removeEventListener('pointerleave', leave);
    track.removeEventListener('pointerdown', press);
    root.ownerDocument.removeEventListener('keydown', escape);
    for (const [type, listener] of documentEvents)
      root.ownerDocument.removeEventListener(type, listener, true);
    root.ownerDocument.removeEventListener('keydown', edgeKeys, true);
    pressed.delete(root);
    change.disconnect();
    resize.disconnect();
  };
}
