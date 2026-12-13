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
  let signature = '',
    frame = 0,
    disposed = false;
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
    frame = 0;
    const count = Number(root.dataset.count);
    widths.length = count;
    let ellipsis = 44;
    for (const item of root.querySelectorAll<HTMLElement>('[data-slot=breadcrumb-list] > li')) {
      const index = item.dataset.index;
      if (index === 'more') {
        ellipsis = item.getBoundingClientRect().width;
        continue;
      }
      if (index === undefined) continue;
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
    if (next !== signature && widths.filter(Number.isFinite).length === count) {
      signature = next;
      send({ _tag: 'Measured', widths: [...widths], available: root.clientWidth, ellipsis });
    }
  };
  const schedule = () => {
    if (!disposed && !frame) frame = requestAnimationFrame(measure);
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
    disposed = true;
    resize.disconnect();
    observer.disconnect();
    cancelAnimationFrame(frame);
    hover.dispose();
  };
}

/** Preserve the first step, last link and current page; remove from index 1. */
export function collapseCount(widths: readonly number[], available: number, ellipsis = 44): number {
  let total = widths.reduce((sum, width) => sum + width, 0);
  if (total <= available + 0.5) return 0;
  total += ellipsis;
  let hidden = 0;
  while (hidden < widths.length - 3 && total > available + 0.5) total -= widths[++hidden] ?? 0;
  return hidden;
}
