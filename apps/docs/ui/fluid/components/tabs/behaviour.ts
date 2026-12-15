import { shapeRadius } from '../shape';
import { animate, type AnimationPlaybackControls } from 'motion';
import { mountHover } from '../../fluid-hover/engine';
import { mountListFocus } from '../list-focus';

/** Fluid's tab hover, focus ring and collapsing icon-tab labels, on the
 * `[role=tablist]` element. `skipDisabled` moves arrow, Home and End focus
 * past disabled tabs, as Radix and Foldkit's primitive do, for a primitive
 * that stops on them. */
export function mountTabs(
  root: HTMLElement,
  options: { readonly skipDisabled?: boolean } = {},
): () => void {
  const tabs = () =>
    [...root.querySelectorAll<HTMLElement>('[role=tab]')].filter(
      (tab) => tab.closest('[role=tablist]') === root,
    );
  const hover = mountHover(root, {
    itemSelector: '[role=tab]',
    ownsItem: (tab) => tab.closest('[role=tablist]') === root,
    axis: 'x',
    tabs: true,
    nearest: false,
    keyboardNavigation: false,
    followLayout: true,
    radius: () => `${shapeRadius(root.dataset.radius, 8, 20, 1)}px`,
  });
  const focus = mountListFocus(root, tabs);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const labels = new Map<
    HTMLElement,
    { shown: boolean; width: number; gap: number; motion?: AnimationPlaybackControls }
  >();
  const sync = () => {
    for (const tab of tabs()) {
      if (tab.dataset.collapseLabel !== 'true') continue;
      const clip = tab.querySelector<HTMLElement>('[data-slot=tab-label-clip]'),
        label = clip?.querySelector<HTMLElement>('[data-slot=tab-label]');
      if (!clip || !label) continue;
      const shown = tab.getAttribute('aria-selected') === 'true',
        width = label.offsetWidth,
        gap = root.dataset.size === 'compact' ? 6 : 8,
        previous = labels.get(clip);
      if (previous?.shown === shown && previous.width === width && previous.gap === gap) continue;
      previous?.motion?.stop();
      const target = {
        width: shown ? width : 0,
        marginLeft: shown ? gap : 0,
        opacity: shown ? 1 : 0,
      };
      if (!previous || reduced.matches) {
        Object.assign(clip.style, {
          width: `${target.width}px`,
          marginLeft: `${target.marginLeft}px`,
          opacity: String(target.opacity),
        });
        labels.set(clip, { shown, width, gap });
      } else
        labels.set(clip, {
          shown,
          width,
          gap,
          motion: animate(clip, target, {
            type: 'spring',
            duration: 0.08,
            bounce: 0,
            opacity: { duration: 0.06 },
          }),
        });
    }
  };
  const observer = new MutationObserver(sync);
  observer.observe(root, {
    attributes: true,
    subtree: true,
    attributeFilter: ['aria-selected', 'data-size', 'data-radius'],
  });
  const resize = new ResizeObserver(sync);
  for (const label of root.querySelectorAll('[data-slot=tab-label]')) resize.observe(label);
  const keys = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const all = tabs();
    const from = all.indexOf(event.target as HTMLElement);
    if (from < 0) return;
    const enabled = (tab: HTMLElement) =>
      !tab.matches(':disabled,[aria-disabled=true],[data-disabled]');
    const rtl = getComputedStyle(root).direction === 'rtl';
    const step =
      event.key === 'ArrowRight' ? (rtl ? -1 : 1) : event.key === 'ArrowLeft' ? (rtl ? 1 : -1) : 0;
    if (event.key !== 'Home' && event.key !== 'End' && step === 0) return;
    const next =
      event.key === 'Home'
        ? all.find(enabled)
        : event.key === 'End'
          ? [...all].reverse().find(enabled)
          : all
              .map((_, index) => {
                const i = index + 1;
                return all[(from + step * i + all.length * i) % all.length]!;
              })
              .find(enabled);
    event.preventDefault();
    event.stopPropagation();
    next?.focus();
  };
  // Effect UI delegates from a capture listener on its container, so only a
  // document-level capture listener runs before the primitive's key handler.
  const owner = root.ownerDocument;
  if (options.skipDisabled) owner.addEventListener('keydown', keys, true);
  sync();
  return () => {
    if (options.skipDisabled) owner.removeEventListener('keydown', keys, true);
    hover.dispose();
    focus();
    observer.disconnect();
    resize.disconnect();
    labels.forEach((label) => label.motion?.stop());
  };
}
