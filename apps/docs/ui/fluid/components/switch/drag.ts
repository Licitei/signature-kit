import { trackColor } from './classes';
import { animate, type AnimationPlaybackControls, type Transition } from 'motion';
import { dragChecked, dragPosition, metrics } from './geometry';

/** Numeric spring options travel with the live thumb, including after a rerender. */
export type ThumbTransition = Pick<
  Transition,
  'duration' | 'bounce' | 'stiffness' | 'damping' | 'mass' | 'velocity' | 'restSpeed' | 'restDelta'
>;

function thumbTransition(thumb: HTMLElement): Transition {
  const config = thumb.dataset.switchTransition;
  return config
    ? { type: 'spring', ...(JSON.parse(config) as ThumbTransition) }
    : { type: 'spring', duration: 0.16, bounce: 0 };
}

/** Fluid's hover stretch, press squash and thumb drag. Calls `onToggle` when
 * a drag ends on the other side; a plain click is the button's own. */
export function mountSwitch(root: HTMLElement, onToggle: (checked: boolean) => void): () => void {
  const thumb = root.querySelector<HTMLElement>('[data-slot=switch-thumb]');
  const track = root.querySelector<HTMLElement>('[data-slot=switch-track]');
  if (!track || !thumb) return () => {};
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const state: {
    animation: AnimationPlaybackControls | undefined;
    hovered: boolean;
    pressed: boolean;
    dragged: boolean;
    suppressClick: boolean;
    start: { readonly id: number; readonly x: number; readonly origin: number } | undefined;
    clearFrame: number;
  } = {
    animation: undefined,
    hovered: false,
    pressed: false,
    dragged: false,
    suppressClick: false,
    start: undefined,
    clearFrame: 0,
  };
  const checked = () => root.getAttribute('aria-checked') === 'true';
  const compact = () => root.dataset.size === 'compact';
  const interactive = () => !root.matches(':disabled,[data-disabled],[data-readonly]');
  const position = () => new DOMMatrixReadOnly(getComputedStyle(thumb).transform).m41;
  const sync = (initial = false) => {
    track.style.backgroundColor = trackColor(checked(), state.hovered);
    if (state.dragged) return;
    const m = metrics(compact());
    const width = m.thumb + (state.pressed ? m.extend : state.hovered ? 2 : 0);
    const x = checked() ? m.track - 2 - width : 2;
    const height = m.thumb - (state.pressed ? m.shrink : 0);
    const y = 2 + (state.pressed ? m.shrink / 2 : 0);
    state.animation?.stop();
    if (initial || reduced.matches) {
      Object.assign(thumb.style, {
        transform: `translateX(${x}px) translateY(${y}px)`,
        width: `${width}px`,
        height: `${height}px`,
      });
    } else state.animation = animate(thumb, { x, y, width, height }, thumbTransition(thumb));
  };
  const enter = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' && interactive()) {
      state.hovered = true;
      root.dataset.hovered = '';
      sync();
    }
  };
  const leave = () => {
    state.hovered = false;
    delete root.dataset.hovered;
    sync();
  };
  const down = (e: PointerEvent) => {
    if (!interactive() || (e.pointerType === 'mouse' && e.button !== 0)) return;
    state.start = { id: e.pointerId, x: e.clientX, origin: position() };
    state.pressed = true;
    state.dragged = false;
    state.suppressClick = false;
    root.setPointerCapture(e.pointerId);
    sync();
  };
  const move = (e: PointerEvent) => {
    if (!state.start || e.pointerId !== state.start.id) return;
    const delta = e.clientX - state.start.x;
    if (!state.dragged && Math.abs(delta) < 2) return;
    state.dragged = true;
    state.animation?.stop();
    const m = metrics(compact());
    Object.assign(thumb.style, {
      transform: `translateX(${dragPosition(state.start.origin, delta, compact())}px) translateY(${2 + m.shrink / 2}px)`,
      width: `${m.thumb + m.extend}px`,
      height: `${m.thumb - m.shrink}px`,
    });
  };
  const finish = (e: PointerEvent) => {
    if (!state.start || e.pointerId !== state.start.id) return;
    const wasDragged = state.dragged;
    const next = dragChecked(position(), compact());
    state.start = undefined;
    state.pressed = false;
    state.dragged = false;
    if (wasDragged) {
      state.suppressClick = true;
      cancelAnimationFrame(state.clearFrame);
      state.clearFrame = requestAnimationFrame(() => {
        state.suppressClick = false;
      });
      if (e.type === 'pointerup' && next !== checked() && interactive()) onToggle(next);
    }
    sync();
  };
  const click = (e: MouseEvent) => {
    if (state.suppressClick) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };
  const observer = new MutationObserver(() => {
    if (!interactive()) {
      state.start = undefined;
      state.pressed = false;
      state.dragged = false;
      leave();
    }
    sync();
  });
  observer.observe(root, {
    attributes: true,
    attributeFilter: ['aria-checked', 'data-size', 'disabled', 'data-readonly'],
  });
  root.addEventListener('pointerenter', enter);
  root.addEventListener('pointerleave', leave);
  root.addEventListener('pointerdown', down);
  root.ownerDocument.addEventListener('pointermove', move, true);
  root.ownerDocument.addEventListener('pointerup', finish, true);
  root.ownerDocument.addEventListener('pointercancel', finish, true);
  root.addEventListener('lostpointercapture', finish);
  // The release click may target an ancestor when the drag ends outside the
  // row. Swallow it before page handlers can dismiss or rerender the control.
  root.ownerDocument.addEventListener('click', click, true);
  sync(true);
  return () => {
    state.animation?.stop();
    observer.disconnect();
    cancelAnimationFrame(state.clearFrame);
    root.removeEventListener('pointerenter', enter);
    root.removeEventListener('pointerleave', leave);
    root.removeEventListener('pointerdown', down);
    root.ownerDocument.removeEventListener('pointermove', move, true);
    root.ownerDocument.removeEventListener('pointerup', finish, true);
    root.ownerDocument.removeEventListener('pointercancel', finish, true);
    root.removeEventListener('lostpointercapture', finish);
    root.ownerDocument.removeEventListener('click', click, true);
  };
}
