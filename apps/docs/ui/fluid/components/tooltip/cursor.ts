/** Preserve Fluid's motion value across visits and follow-axis changes.
 * Only a force-open/axis effect resets it; leaving the trigger does not.
 * The trigger Effect owns these listeners alongside its press lifecycle. */
export function trackCursor(element: Element): () => void {
  const document = element.ownerDocument;
  const Observer = document.defaultView!.MutationObserver;
  const follow: {
    offset: number;
    axis: string | null;
    forced: boolean;
    placedPanel: HTMLElement | null;
  } = { offset: 0, axis: null, forced: false, placedPanel: null };
  const snapToRail = () => {
    const panel = follow.placedPanel;
    if (!panel || !follow.forced || follow.axis !== 'y' || !panel.style.top.endsWith('px')) return;
    // The kit centres an integer offsetHeight. Radix centres the measured surface
    // and snaps its origin to a device pixel.
    const top = parseFloat(panel.style.top);
    const centered = top + (panel.offsetHeight - panel.getBoundingClientRect().height) / 2;
    const dpr = document.defaultView!.devicePixelRatio;
    const snapped = Math.round(centered * dpr) / dpr;
    if (snapped !== top) panel.style.top = `${snapped}px`;
  };
  const placement = new Observer(snapToRail);
  const apply = () => {
    const panel = document.getElementById(element.getAttribute('data-tooltip-follow-panel') ?? '');
    const pinned = follow.forced && follow.axis === 'y' ? panel : null;
    if (follow.placedPanel !== pinned) {
      placement.disconnect();
      follow.placedPanel = pinned;
      if (pinned) placement.observe(pinned, { attributes: true, attributeFilter: ['style'] });
    }
    if (panel)
      panel.style.translate = follow.axis === 'x' ? `${follow.offset}px 0` : follow.axis === 'y' ? `0 ${follow.offset}px` : '';
    snapToRail();
  };
  const appear = new Observer(apply);
  const sync = () => {
    const nextAxis = element.getAttribute('data-tooltip-follow-axis');
    const nextForced = element.getAttribute('data-tooltip-follow-forced') === 'true';
    if (nextForced && nextAxis !== 'none' && (nextForced !== follow.forced || nextAxis !== follow.axis))
      follow.offset = 0;
    follow.axis = nextAxis;
    follow.forced = nextForced;
    appear.disconnect();
    if (follow.axis === 'x' || follow.axis === 'y')
      appear.observe(document.body, { childList: true, subtree: true });
    apply();
  };
  const move = (event: PointerEvent) => {
    if (follow.axis !== 'x' && follow.axis !== 'y') return;
    const trigger = element.firstElementChild;
    if (!trigger) return;
    const box = trigger.getBoundingClientRect();
    follow.offset =
      follow.axis === 'x'
        ? event.clientX - (box.left + box.width / 2)
        : event.clientY - (box.top + box.height / 2);
    apply();
  };
  const props = new Observer(sync);
  props.observe(element, {
    attributes: true,
    attributeFilter: ['data-tooltip-follow-axis', 'data-tooltip-follow-forced'],
  });
  sync();
  element.addEventListener('pointermove', move as EventListener);
  return () => {
    appear.disconnect();
    props.disconnect();
    placement.disconnect();
    element.removeEventListener('pointermove', move as EventListener);
  };
}
