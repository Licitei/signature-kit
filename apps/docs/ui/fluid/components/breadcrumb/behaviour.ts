import { mountHover } from '../../fluid-hover/engine';
import { shapeRadius } from '../shape';

/** What the layout runtime reports: step widths for overflow collapse, and
 * whether a step's label is cut off, which shows its tooltip. */
export type BreadcrumbLayoutEvent =
  | {
      readonly _tag: 'Measured';
      readonly widths: readonly number[];
      readonly available: number;
      readonly ellipsis: number;
    }
  | { readonly _tag: 'LabelMeasured'; readonly key: string; readonly cut: boolean };

/** Measures steps and labels, and draws the shared hover fill. */
export function mountBreadcrumb(
  root: HTMLElement,
  send: (event: BreadcrumbLayoutEvent) => void,
): () => void {
  const widths: number[] = [];
  const cuts = new Map<string, boolean>();
  const state = { signature: '', frame: 0, disposed: false };
  const hover = mountHover(root, {
    itemSelector: '[data-breadcrumb-target]',
    ownsItem: (item) => item.closest('[data-slot=breadcrumb]') === root,
    axis: 'xy',
    nearest: false,
    keyboardNavigation: false,
    followLayout: true,
    enabled: () => document.documentElement.dataset.hover !== 'standard',
    radius: () => `${shapeRadius(root.dataset.radius)}px`,
  });
  const measure = () => {
    state.frame = 0;
    const count = Number(root.dataset.count);
    widths.length = count;
    const items = [...root.querySelectorAll<HTMLElement>('[data-slot=breadcrumb-list] > li')];
    const more = items.filter((item) => item.dataset.index === 'more').at(-1);
    const ellipsis = more ? more.getBoundingClientRect().width : 44;
    for (const item of items) {
      const index = item.dataset.index;
      if (index === undefined || index === 'more') continue;
      const label = item.querySelector<HTMLElement>('[data-slot=breadcrumb-label]');
      const page = item.querySelector('[aria-current="page"]');
      widths[Number(index)] =
        item.getBoundingClientRect().width +
        (page && label ? Math.max(0, label.scrollWidth - label.clientWidth) : 0);
    }
    for (const target of root.querySelectorAll<HTMLElement>('[data-breadcrumb-key]')) {
      const key = target.dataset.breadcrumbKey!;
      const label = target.querySelector<HTMLElement>('[data-slot=breadcrumb-label]');
      const cut = !!label && label.scrollWidth > label.clientWidth + 0.5;
      if (cuts.get(key) !== cut) {
        cuts.set(key, cut);
        send({ _tag: 'LabelMeasured', key, cut });
      }
    }
    const next = JSON.stringify([widths, root.clientWidth, ellipsis]);
    if (next !== state.signature && widths.filter(Number.isFinite).length === count) {
      state.signature = next;
      send({ _tag: 'Measured', widths: [...widths], available: root.clientWidth, ellipsis });
    }
  };
  const schedule = () => {
    if (!state.disposed && !state.frame) state.frame = requestAnimationFrame(measure);
  };
  const resize = new ResizeObserver(schedule);
  resize.observe(root);
  const observer = new MutationObserver(schedule);
  observer.observe(root, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['data-size', 'data-count', 'data-radius'],
  });
  document.fonts?.ready.then(schedule);
  // A remounted trail may retain a collapsed Model, while this Mount's width
  // cache starts empty. Reveal it once so every step can be measured again.
  send({ _tag: 'Measured', widths: [], available: root.clientWidth, ellipsis: 44 });
  schedule();
  return () => {
    state.disposed = true;
    resize.disconnect();
    observer.disconnect();
    cancelAnimationFrame(state.frame);
    hover.dispose();
  };
}

/** Preserve the first step, last link and current page; remove from index 1. */
export function collapseCount(widths: readonly number[], available: number, ellipsis = 44): number {
  const total = widths.reduce((sum, width) => sum + width, 0);
  if (total <= available + 0.5) return 0;
  const hide = (hidden: number, remaining: number): number =>
    hidden < widths.length - 3 && remaining > available + 0.5
      ? hide(hidden + 1, remaining - (widths[hidden + 1] ?? 0))
      : hidden;
  return hide(0, total + ellipsis);
}
