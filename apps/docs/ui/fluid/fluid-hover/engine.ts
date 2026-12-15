import { animate, frame, cancelFrame, type AnimationPlaybackControls } from 'motion';
import { createNearestPicker, type ItemRect } from './geometry';

export interface HoverOptions {
  /** Fields draw their own hover state while sharing the same geometry picker. */
  renderHighlight?: boolean;
  axis?: 'x' | 'y' | 'xy';
  nearest?: boolean;
  itemSelector: string;
  ownsItem?: (item: HTMLElement) => boolean;
  /** Ignore pointer and focus events bubbling from nested scopes. */
  ownsTarget?: (target: EventTarget | null) => boolean;
  enabled?: () => boolean;
  onPick?: (index: number | null, point: { x: number; y: number } | null) => void;
  onWork?: (milliseconds: number) => void;
  radius?: () => string;
  tabs?: boolean;
  /** A selected sidebar destination uses aria-current instead of tab semantics. */
  selectedAttribute?: 'aria-selected' | 'aria-current';
  /** Headless primitives can own keyboard navigation while this projects visuals. */
  keyboardNavigation?: boolean;
  /** An owner can project focus itself while reusing this geometry renderer. */
  focusHighlight?: boolean;
  menu?: boolean;
  fromSelector?: string;
  followLayout?: boolean;
  /** A scoped visual controller can arbitrate pointer versus native focus. */
  trackPointer?: boolean;
  isInstant?: () => boolean;
  /** Visual-only slot moves do not change registered item geometry. */
  ignoreLayoutMutation?: (record: MutationRecord) => boolean;
  /** Live animated geometry, without reading layout during motion frames. */
  onFrame?: (box: { x: number; y: number; width: number; height: number; opacity: number }) => void;
}
export interface HoverEngine {
  move(x: number, y: number, target?: EventTarget | null): void;
  leave(): void;
  measure(): void;
  /** Project a row without moving focus or handling keyboard navigation. */
  highlight(index: number | null): void;
  dispose(): void;
  readonly rects: readonly ItemRect[];
  readonly active: number | null;
  readonly items: readonly HTMLElement[];
}
interface HoverState {
  items: HTMLElement[];
  rects: ItemRect[];
  active: number | null;
  moveFrame: number;
  measureFrame: number;
  sessionPending: boolean;
  disposed: boolean;
  pointerInside: boolean;
  pressedOnItem: boolean;
  layer: HTMLDivElement | undefined;
  travel: AnimationPlaybackControls | undefined;
  opacity: AnimationPlaybackControls | undefined;
  exitTimer: ReturnType<typeof setTimeout> | undefined;
  selectedLayer: HTMLDivElement | undefined;
  selectedTravel: AnimationPlaybackControls | undefined;
  latest: { x: number; y: number; target?: EventTarget | null } | undefined;
}
function layoutOrigin(
  ancestor: Element | null,
  container: HTMLElement,
  top: number,
  left: number,
): { top: number; left: number } {
  return ancestor instanceof HTMLElement && ancestor !== container && container.contains(ancestor)
    ? layoutOrigin(
        ancestor.offsetParent,
        container,
        top + ancestor.offsetTop + ancestor.clientTop,
        left + ancestor.offsetLeft + ancestor.clientLeft,
      )
    : { top, left };
}
function rovingIndex(key: string, current: number, length: number, menu: boolean) {
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  if (key === 'ArrowRight' || (menu && key === 'ArrowDown')) return (current + 1) % length;
  if (key === 'ArrowLeft' || (menu && key === 'ArrowUp')) return (current + length - 1) % length;
  return undefined;
}
/** A mounted DOM projection: geometry is cached on resize, pointer moves are
 * coalesced to one pick per frame, and same-size travel writes only transform. */
export function mountHover(container: HTMLElement, options: HoverOptions): HoverEngine {
  const pickNearest = createNearestPicker();
  const hover: HoverState = {
    items: [],
    rects: [],
    active: null,
    moveFrame: 0,
    measureFrame: 0,
    sessionPending: true,
    disposed: false,
    pointerInside: false,
    pressedOnItem: false,
    layer: undefined,
    travel: undefined,
    opacity: undefined,
    exitTimer: undefined,
    selectedLayer: undefined,
    selectedTravel: undefined,
    latest: undefined,
  };
  const hiddenItems = new WeakSet<HTMLElement>();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const live = { x: 0, y: 0, width: 0, height: 0, opacity: 0 };
  const emit = () => {
    if (!hover.disposed) options.onFrame?.({ ...live });
  };
  const notify = () => {
    if (options.onFrame && !hover.disposed) frame.postRender(emit);
  };
  const moveLayer = (rect: ItemRect, duration: number) => {
    const node = hover.layer!;
    const from = { ...live };
    const paint = (progress: number) => {
      if (node !== hover.layer || hover.disposed) return;
      live.x = from.x + (rect.left - from.x) * progress;
      live.y = from.y + (rect.top - from.y) * progress;
      live.width = from.width + (rect.width - from.width) * progress;
      live.height = from.height + (rect.height - from.height) * progress;
      Object.assign(node.style, {
        transform: `translateX(${live.x}px) translateY(${live.y}px)`,
        width: `${live.width}px`,
        height: `${live.height}px`,
      });
      notify();
    };
    // One numeric Motion clock owns the paint and its reported geometry,
    // as for opacity below. Instant snaps never enter Motion's cached DOM
    // transform path, so a later pointer move cannot restore stale axes.
    if (duration === 0) {
      paint(1);
      return undefined;
    }
    return animate(0, 1, { type: 'spring', duration, bounce: 0, onUpdate: paint });
  };
  const fadeLayer = (target: number, duration: number) => {
    const node = hover.layer!;
    if (!options.onFrame) return animate(node, { opacity: target }, { duration });
    // DOM opacity can run on WAAPI without per-value callbacks. A numeric
    // Motion animation keeps its paint and reported opacity on the same clock.
    return animate(live.opacity, target, {
      duration,
      onUpdate: (value) => {
        if (node !== hover.layer || hover.disposed) return;
        node.style.opacity = String(value);
        live.opacity = value;
        notify();
      },
    });
  };
  const disabled = (item: HTMLElement) =>
    item.matches(':disabled,[aria-disabled=true],[data-disabled]') ||
    !!item.closest('[data-sidebar=menu-sub][data-state=closed]') ||
    hiddenItems.has(item);
  const selectionAttribute = options.selectedAttribute ?? 'aria-selected';
  const selectedIndex = () =>
    hover.items.findIndex((item) =>
      selectionAttribute === 'aria-current'
        ? ['page', 'location'].includes(item.getAttribute(selectionAttribute) ?? '')
        : item.getAttribute(selectionAttribute) === 'true',
    );
  const clearMark = () => {
    if (hover.active !== null) hover.items[hover.active]?.removeAttribute('data-fluid-hover-active');
    container.removeAttribute('data-fluid-hover-active-index');
  };
  const removeLayer = () => {
    hover.travel?.stop();
    hover.opacity?.stop();
    hover.layer?.remove();
    hover.layer = undefined;
    live.opacity = 0;
    notify();
  };
  const show = (requested: number | null, point: { x: number; y: number } | null) => {
    options.onPick?.(requested, point);
    const selected = options.tabs ? selectedIndex() : undefined;
    if (selected !== undefined)
      container.toggleAttribute('data-tabs-hovering', requested !== null && requested !== selected);
    const index = requested === selected ? null : requested;
    const crossesSelected =
      selected !== undefined &&
      hover.active !== null &&
      index !== null &&
      Math.min(hover.active, index) < selected &&
      selected < Math.max(hover.active, index);
    if (hover.layer) hover.layer.style.borderRadius = options.radius?.() ?? '8px';
    if (index === hover.active && !hover.sessionPending) return;
    clearMark();
    hover.active = index;
    if (index === null) {
      hover.sessionPending = true;
      if (hover.layer) {
        if (hover.exitTimer) clearTimeout(hover.exitTimer);
        hover.opacity?.stop();
        hover.travel?.stop();
        hover.opacity = fadeLayer(0, 0.06);
        hover.exitTimer = setTimeout(removeLayer, 60);
      }
      return;
    }
    const rect = hover.rects[index],
      item = hover.items[index];
    if (!rect || !item) return;
    item.setAttribute('data-fluid-hover-active', '');
    container.dataset.fluidHoverActiveIndex = String(index);
    if (options.renderHighlight === false) {
      hover.sessionPending = false;
      return;
    }
    if (hover.exitTimer) clearTimeout(hover.exitTimer);
    const fresh = hover.sessionPending || !hover.layer || crossesSelected;
    hover.sessionPending = false;
    if (fresh) {
      removeLayer();
      hover.layer = document.createElement('div');
      hover.layer.dataset.slot = 'fluid-hover-highlight';
      hover.layer.className =
        'pointer-events-none absolute left-0 top-0 bg-hover z-0 will-change-transform';
      const origin =
        options.fromSelector && !options.tabs
          ? (hover.rects[hover.items.findIndex((item) => item.matches(options.fromSelector!))] ?? rect)
          : rect;
      Object.assign(hover.layer.style, {
        left: '0px',
        top: '0px',
        width: origin.width + 'px',
        height: origin.height + 'px',
        transform: `translateX(${origin.left}px) translateY(${origin.top}px)`,
        opacity: '0',
        borderRadius: options.radius?.() ?? '8px',
      });
      Object.assign(live, {
        x: origin.left,
        y: origin.top,
        width: origin.width,
        height: origin.height,
        opacity: 0,
      });
      notify();
      container.prepend(hover.layer);
      hover.opacity = fadeLayer(options.tabs ? 0.4 : 1, 0.08);
      if (options.fromSelector && !options.tabs)
        hover.travel = moveLayer(rect, reduced.matches ? 0 : 0.08);
      return;
    }
    if (!hover.layer) return;
    hover.opacity?.stop();
    hover.opacity = fadeLayer(options.tabs ? 0.4 : 1, 0.08);
    hover.travel?.stop();
    // Motion uses the same critically damped fast token as the reference.
    hover.travel = moveLayer(rect, reduced.matches || options.isInstant?.() ? 0 : 0.08);
  };
  const measure = () => {
    const previous = hover.active !== null ? hover.items[hover.active] : undefined;
    const nextItems = [...container.querySelectorAll<HTMLElement>(options.itemSelector)].filter(
      (item) => options.ownsItem?.(item) ?? true,
    );
    // Clear against the old registration before replacing its index. Otherwise
    // a removed row keeps its marker and we clear whichever row took its place.
    if (previous && !nextItems.includes(previous)) show(null, null);
    else if (previous) {
      hover.active = nextItems.indexOf(previous);
      container.dataset.fluidHoverActiveIndex = String(hover.active);
    }
    hover.items = nextItems;
    hover.rects = hover.items.map((item) => {
      const { top, left } = layoutOrigin(item.offsetParent, container, item.offsetTop, item.offsetLeft);
      const height = item.offsetHeight;
      if (height === 0) hiddenItems.add(item);
      else hiddenItems.delete(item);
      return { top, left, width: item.offsetWidth, height };
    });
    if (options.followLayout) {
      if (hover.latest) pick();
      const rect = hover.active === null ? undefined : hover.rects[hover.active];
      if (hover.layer && rect) {
        hover.travel?.stop();
        hover.travel = undefined;
        Object.assign(hover.layer.style, {
          transform: `translateX(${rect.left}px) translateY(${rect.top}px)`,
          width: `${rect.width}px`,
          height: `${rect.height}px`,
        });
        Object.assign(live, { x: rect.left, y: rect.top, width: rect.width, height: rect.height });
        notify();
      }
    }
  };
  const syncSelected = () => {
    if (!options.tabs && !options.selectedAttribute) return;
    const rect = hover.rects[selectedIndex()];
    if (!rect) {
      hover.selectedTravel?.stop();
      hover.selectedLayer?.remove();
      hover.selectedLayer = undefined;
      return;
    }
    const fresh = !hover.selectedLayer;
    if (!hover.selectedLayer) {
      hover.selectedLayer = document.createElement('div');
      hover.selectedLayer.dataset.slot = 'fluid-hover-highlight';
      hover.selectedLayer.dataset.selectionLayer = '';
      hover.selectedLayer.className =
        'pointer-events-none absolute left-0 top-0 bg-active z-0 will-change-transform [[data-tabs-hovering]>&]:opacity-80 [[data-tabs-hovering]>&]:transition-opacity [[data-tabs-hovering]>&]:duration-80';
      hover.selectedLayer.style.left = '0px';
      hover.selectedLayer.style.top = '0px';
      container.prepend(hover.selectedLayer);
    }
    hover.selectedLayer.style.borderRadius = options.radius?.() ?? '8px';
    hover.selectedTravel?.stop();
    hover.selectedTravel = animate(
      hover.selectedLayer,
      { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      { type: 'spring', duration: fresh || reduced.matches ? 0 : 0.16, bounce: 0 },
    );
  };
  const refreshGeometry = () => {
    cancelAnimationFrame(hover.measureFrame);
    hover.measureFrame = 0;
    if (hover.disposed) return;
    measure();
    syncSelected();
  };
  const scheduleMeasure = () => {
    cancelAnimationFrame(hover.measureFrame);
    hover.measureFrame = requestAnimationFrame(refreshGeometry);
  };
  const hitIndex = (target: Node) =>
    hover.items.reduce<number | null>(
      (found, item, i) =>
        !disabled(item) &&
        item.contains(target) &&
        (found === null || hover.items[found]?.contains(item) === true)
          ? i
          : found,
      null,
    );
  const pick = () => {
    hover.moveFrame = 0;
    if (hover.disposed || !hover.latest) return;
    const point = hover.latest;
    if (options.enabled && !options.enabled()) {
      show(null, null);
      return;
    }
    const next = options.nearest
      ? pickNearest({
        axis: options.axis ?? 'y',
        point,
        rects: hover.rects,
        containerRect: container.getBoundingClientRect(),
        scroll: { x: container.scrollLeft, y: container.scrollTop },
        border: { x: container.clientLeft, y: container.clientTop },
        layoutSize: { width: container.offsetWidth, height: container.offsetHeight },
        isDisabled: (i) => {
          const item = hover.items[i];
          return !item || disabled(item);
        },
      })
      : point.target instanceof Node
        ? hitIndex(point.target)
        : null;
    show(next, point);
  };
  const move = (x: number, y: number, target?: EventTarget | null) => {
    if (options.enabled && !options.enabled()) {
      if (hover.active !== null) leave();
      return;
    }
    hover.latest = { x, y, target };
    if (options.onWork) {
      const start = performance.now();
      pickNearest({
        axis: options.axis ?? 'y',
        point: hover.latest,
        rects: hover.rects,
        containerRect: container.getBoundingClientRect(),
        scroll: { x: container.scrollLeft, y: container.scrollTop },
        border: { x: container.clientLeft, y: container.clientTop },
        layoutSize: { width: container.offsetWidth, height: container.offsetHeight },
      });
      options.onWork(performance.now() - start);
    }
    if (!hover.moveFrame) hover.moveFrame = requestAnimationFrame(pick);
  };
  const leave = () => {
    hover.pointerInside = false;
    cancelAnimationFrame(hover.moveFrame);
    hover.moveFrame = 0;
    hover.latest = undefined;
    show(null, null);
  };
  const onMove = (e: PointerEvent) => {
    if (options.ownsTarget && !options.ownsTarget(e.target)) return;
    hover.pointerInside = true;
    if (e.pointerType !== 'touch') move(e.clientX, e.clientY, e.target);
  };
  const onEnter = () => {
    hover.pointerInside = true;
    hover.sessionPending = true;
  };
  const onFocus = (e: FocusEvent) => {
    if (options.focusHighlight === false) return;
    if (options.ownsTarget && !options.ownsTarget(e.target)) return;
    const i = hover.items.findIndex((item) => item.contains(e.target instanceof Node ? e.target : null));
    const item = hover.items[i];
    if (item && !disabled(item)) show(i, null);
  };
  const onBlur = (e: FocusEvent) => {
    if (options.focusHighlight === false) return;
    if (options.ownsTarget && !options.ownsTarget(e.target)) return;
    if (options.tabs && hover.pointerInside) return;
    if (!(e.relatedTarget instanceof Node) || !container.contains(e.relatedTarget)) leave();
  };
  const onKey = (e: KeyboardEvent) => {
    if (options.keyboardNavigation === false) return;
    if (!(options.tabs || options.menu) || !(e.target instanceof Node)) return;
    const available = hover.items.filter((item) => !disabled(item));
    const current = available.findIndex((item) => item.contains(e.target as Node));
    if (current < 0) return;
    const next = rovingIndex(e.key, current, available.length, options.menu === true);
    if (next === undefined) return;
    e.preventDefault();
    if (options.tabs)
      available.forEach((item, i) => {
        item.tabIndex = i === next ? 0 : -1;
      });
    available[next]?.focus();
  };
  const onPress = (e: PointerEvent) => {
    const target = e.target instanceof Node ? e.target : null;
    hover.pressedOnItem =
      hover.items.some((item) => item.contains(target)) ||
      (target instanceof Element && !!target.closest('[popover],[data-slot=popup-shield]'));
  };
  const onClick = (e: MouseEvent) => {
    if (!options.nearest || hover.active === null || (!options.enabled?.() && options.enabled)) return;
    if (!(e.target instanceof Element) || !container.contains(e.target)) return;
    if (hover.items.some((item) => item.contains(e.target instanceof Node ? e.target : null))) return;
    if (e.target.closest('input,textarea,select,button,a,summary,[contenteditable],[role=button]'))
      return;
    // Only a press that started in the gap clicks the nearest row: one that
    // started on a row (or a popup) and was released elsewhere, such as on
    // a menu's backdrop drawn over its trigger, is not a gap press.
    if (hover.pressedOnItem) return;
    const item = hover.items[hover.active];
    if (!item || disabled(item)) return;
    const control = item.matches('button,a,[role]')
      ? item
      : item.querySelector<HTMLElement>('button,a,[role]');
    control?.click();
  };
  // ResizeObserver runs after layout. Read its fresh geometry here: deferring
  // to the next frame can put these reads after a new application patch and
  // force layout again during continuous changes such as accent picking.
  const ro = new ResizeObserver(refreshGeometry);
  const shapeObserver = new MutationObserver(() => {
    if (hover.layer) hover.layer.style.borderRadius = options.radius?.() ?? '8px';
    syncSelected();
  });
  shapeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-radius'],
  });
  const mo = new MutationObserver((records) => {
    if (records.some((r) => r.attributeName === 'data-radius')) {
      if (hover.layer) hover.layer.style.borderRadius = options.radius?.() ?? '8px';
      syncSelected();
    }
    if (
      (options.tabs || options.selectedAttribute) &&
      records.some((r) => r.attributeName === selectionAttribute)
    ) {
      syncSelected();
      if (hover.latest) pick();
      else if (options.tabs && options.focusHighlight !== false) {
        const focused = hover.items.findIndex((item) => item.contains(document.activeElement));
        show(focused < 0 ? null : focused, null);
      }
    }
    if (
      records.some(
        (r) =>
          !options.ignoreLayoutMutation?.(r) &&
          ((r.type === 'attributes' &&
            (['data-state', 'data-size'].includes(r.attributeName ?? '') ||
              (options.tabs &&
                r.attributeName === 'class' &&
                r.target instanceof HTMLElement &&
                hover.items.includes(r.target)))) ||
            (r.type === 'childList' &&
              [...r.addedNodes, ...r.removedNodes].some(
                (n) => n instanceof Element && !n.matches('[data-slot=fluid-hover-highlight]'),
              ))),
      )
    )
      scheduleMeasure();
  });
  measure();
  syncSelected();
  ro.observe(container);
  for (const item of hover.items) ro.observe(item);
  mo.observe(container, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      'data-state',
      selectionAttribute,
      'data-radius',
      'data-size',
      ...(options.tabs ? ['class'] : []),
    ],
  });
  const scopeUtilities = ['relative', 'isolate'].filter(
    (token) => !container.classList.contains(token),
  );
  container.classList.add(...scopeUtilities);
  container.dataset.fluidHoverScope = '';
  if (options.trackPointer !== false) {
    container.addEventListener('pointerenter', onEnter);
    container.addEventListener('pointermove', onMove);
    container.addEventListener('pointerleave', leave);
  }
  container.addEventListener('focusin', onFocus);
  container.addEventListener('focusout', onBlur);
  container.addEventListener('keydown', onKey);
  container.addEventListener('pointerdown', onPress, true);
  container.addEventListener('click', onClick);
  return {
    move,
    leave,
    measure,
    highlight(index) {
      if (hover.disposed) return;
      cancelAnimationFrame(hover.moveFrame);
      hover.moveFrame = 0;
      hover.latest = undefined;
      show(index !== null && index >= 0 && index < hover.items.length ? index : null, null);
    },
    get rects() {
      return hover.rects;
    },
    get items() {
      return hover.items;
    },
    get active() {
      return hover.active;
    },
    dispose() {
      hover.disposed = true;
      if (options.onFrame) cancelFrame(emit);
      shapeObserver.disconnect();
      ro.disconnect();
      mo.disconnect();
      cancelAnimationFrame(hover.moveFrame);
      cancelAnimationFrame(hover.measureFrame);
      if (hover.exitTimer) clearTimeout(hover.exitTimer);
      clearMark();
      removeLayer();
      hover.selectedTravel?.stop();
      hover.selectedLayer?.remove();
      container.classList.remove(...scopeUtilities);
      delete container.dataset.fluidHoverScope;
      container.removeEventListener('pointerenter', onEnter);
      container.removeEventListener('pointermove', onMove);
      container.removeEventListener('pointerleave', leave);
      container.removeEventListener('focusin', onFocus);
      container.removeEventListener('focusout', onBlur);
      container.removeEventListener('keydown', onKey);
      container.removeAttribute('data-tabs-hovering');
      container.removeEventListener('click', onClick);
      container.removeEventListener('pointerdown', onPress, true);
    },
  };
}
