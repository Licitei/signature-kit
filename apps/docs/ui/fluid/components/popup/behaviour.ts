import * as popupStyle from './classes';
import { focusRingClass } from '../list-focus/classes';
import { animate, type AnimationPlaybackControls } from 'motion';
import { mountHover } from '../../fluid-hover/engine';
import { mountScrollArea } from '../scroll-area/behaviour';
import { mountSelections } from '../selection-backgrounds/runtime';
import { mountPopupShieldFor } from './shield';
import * as tracks from '../scroll-area/classes';

/** Fluid's popup projection on its viewport: scroll tracks, hover, selection and focus ring. The enclosing primitive owns semantics, positioning, dismissal, keyboard navigation and lifetime. */
export function mountPopup(element: HTMLElement): () => void {
  const root = element.closest<HTMLElement>('[data-popup]'),
    viewport = element;
  if (!root) return () => {};
  const disposeShield = mountPopupShieldFor(root);
  const focusOwner = root.dataset.focusOwner
    ? document.getElementById(root.dataset.focusOwner)
    : undefined;
  root.dataset.slot = 'scroll-area';
  root.dataset.scrollOrientation = 'vertical';
  root.dataset.radius ??= 'rounded';
  viewport.dataset.radius = root.dataset.radius;
  viewport.dataset.slot = 'scroll-area-viewport';
  viewport.classList.add('base-ui-disable-scrollbar');
  const bar = document.createElement('div'),
    thumb = document.createElement('div');
  bar.className = tracks.bar('vertical');
  bar.dataset.slot = 'scroll-area-scrollbar';
  bar.dataset.orientation = 'vertical';
  bar.setAttribute('aria-hidden', 'true');
  thumb.className = tracks.thumb('vertical', root.dataset.radius);
  thumb.dataset.slot = 'scroll-area-thumb';
  bar.append(thumb);
  root.append(bar);
  const scroll = mountScrollArea(root, { manageAria: false });
  const rowSelector =
    '[role=option],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],:is([data-popup-row],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=option])';
  const ownsRow = (row: HTMLElement) => row.closest('[data-popup-viewport]') === viewport;
  const isDescendantPopup = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return false;
    const popup = target.closest('[data-popup]');
    return popup !== null && popup !== root;
  };
  const rows = () => [...viewport.querySelectorAll<HTMLElement>(rowSelector)].filter(ownsRow);
  const multiple = root.dataset.selection === 'multiple';
  const selections = multiple ? mountSelections(viewport, rows) : () => {};
  const hover = mountHover(viewport, {
    itemSelector: rowSelector,
    ownsItem: ownsRow,
    ownsTarget: (target) => !isDescendantPopup(target),
    axis: 'y',
    nearest: false,
    keyboardNavigation: false,
    followLayout: true,
    radius: () => (root.dataset.radius === 'sharp' ? '1px' : '8px'),
  });
  const selection = document.createElement('div'),
    ring = document.createElement('div');
  selection.className = popupStyle.selection;
  selection.dataset.popupSelection = '';
  ring.dataset.listFocus = '';
  for (const layer of [selection, ring]) {
    layer.setAttribute('aria-hidden', 'true');
    layer.hidden = true;
    viewport.prepend(layer);
  }
  const state: {
    selectedMotion: AnimationPlaybackControls | undefined;
    focusMotion: AnimationPlaybackControls | undefined;
    keyboard: boolean;
  } = { selectedMotion: undefined, focusMotion: undefined, keyboard: false };
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const geometries = new Map<HTMLElement, string>();
  const place = (layer: HTMLElement, row: HTMLElement | undefined, focused: boolean) => {
    const previous = focused ? state.focusMotion : state.selectedMotion;
    if (!row) {
      previous?.stop();
      geometries.delete(layer);
      layer.hidden = true;
      return;
    }
    const outset = focused ? 2 : 0,
      geometry = {
        left: row.offsetLeft - outset,
        top: row.offsetTop - outset,
        width: row.offsetWidth + outset * 2,
        height: row.offsetHeight + outset * 2,
      };
    const key = `${geometry.left},${geometry.top},${geometry.width},${geometry.height}`;
    if (!layer.hidden && geometries.get(layer) === key) return;
    geometries.set(layer, key);
    previous?.stop();
    if (layer.hidden || reduced.matches)
      Object.assign(layer.style, {
        left: `${geometry.left}px`,
        top: `${geometry.top}px`,
        width: `${geometry.width}px`,
        height: `${geometry.height}px`,
      });
    else {
      const motion = animate(layer, geometry, {
        type: 'spring',
        duration: focused ? 0.08 : 0.16,
        bounce: 0,
      });
      if (focused) state.focusMotion = motion;
      else state.selectedMotion = motion;
    }
    layer.hidden = false;
  };
  const sync = () => {
    ring.className = focusRingClass(root.dataset.radius === 'sharp' ? 'sharp' : 'rounded');
    viewport.dataset.radius = root.dataset.radius;
    const items = rows();
    const focused = items.find((row) => {
      const control = row.querySelector<HTMLElement>(':scope > [data-popup-row-control]') ?? row;
      return control === document.activeElement && control.matches(':focus-visible');
    });
    const highlighted =
      root.dataset.heldIndex === undefined
        ? items.find(
            (row) => row.hasAttribute('data-active') || row.hasAttribute('data-highlighted'),
          )
        : items[Number(root.dataset.heldIndex)];
    const activeElement = document.activeElement;
    const ownsFocus =
      (root.contains(activeElement) && !isDescendantPopup(activeElement)) ||
      focusOwner === activeElement;
    const keyboardNavigation =
      root.dataset.keyboardNavigation === undefined
        ? state.keyboard
        : root.dataset.keyboardNavigation === 'true';
    const active = ownsFocus && keyboardNavigation ? (highlighted ?? focused) : focused;
    place(
      selection,
      multiple
        ? undefined
        : items.find(
            (row) =>
              row.getAttribute('aria-selected') === 'true' ||
              row.getAttribute('aria-checked') === 'true' ||
              row.dataset.selected === 'true',
          ),
      false,
    );
    // Combobox keeps focus in the input and marks its target with the
    // hover surface; a second focus ring belongs only to focused rows.
    place(ring, focusOwner?.getAttribute('role') === 'combobox' ? undefined : active, true);
    const hoverRow = highlighted ?? focused;
    if (hoverRow) {
      const rect = hoverRow.getBoundingClientRect();
      hover.move(rect.left + rect.width / 2, rect.top + rect.height / 2, hoverRow);
    } else if (
      document.activeElement?.getAttribute('role') === 'searchbox' &&
      root.contains(document.activeElement)
    )
      hover.leave();
  };
  const key = (event: KeyboardEvent) => {
    if (isDescendantPopup(event.target)) return;
    if (
      [
        'ArrowDown',
        'ArrowUp',
        'ArrowLeft',
        'ArrowRight',
        'Home',
        'End',
        'PageUp',
        'PageDown',
        'Tab',
      ].includes(event.key)
    ) {
      state.keyboard = true;
      sync();
    }
  };
  const pointer = (event: PointerEvent) => {
    if (isDescendantPopup(event.target)) return;
    state.keyboard = false;
    sync();
  };
  const observer = new MutationObserver(sync);
  observer.observe(viewport, {
    childList: true,
    attributes: true,
    subtree: true,
    attributeFilter: [
      'aria-selected',
      'aria-checked',
      'data-active',
      'data-highlighted',
      'data-held-index',
      'data-selected',
    ],
  });
  observer.observe(root, {
    attributes: true,
    attributeFilter: ['data-keyboard-navigation', 'data-radius'],
  });
  const resize = new ResizeObserver(sync);
  resize.observe(viewport);
  for (const row of rows()) resize.observe(row);
  root.addEventListener('keydown', key, true);
  root.addEventListener('pointermove', pointer, true);
  root.addEventListener('focusin', sync);
  root.addEventListener('focusout', sync);
  focusOwner?.addEventListener('keydown', key, true);
  focusOwner?.addEventListener('focusin', sync);
  focusOwner?.addEventListener('focusout', sync);
  sync();
  return () => {
    disposeShield();
    observer.disconnect();
    resize.disconnect();
    root.removeEventListener('keydown', key, true);
    root.removeEventListener('pointermove', pointer, true);
    root.removeEventListener('focusin', sync);
    root.removeEventListener('focusout', sync);
    focusOwner?.removeEventListener('keydown', key, true);
    focusOwner?.removeEventListener('focusin', sync);
    focusOwner?.removeEventListener('focusout', sync);
    state.selectedMotion?.stop();
    state.focusMotion?.stop();
    hover.dispose();
    selections();
    scroll();
    selection.remove();
    ring.remove();
    bar.remove();
  };
}
