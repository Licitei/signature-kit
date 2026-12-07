import { shapeRadius } from '../shape';
import { mountHover } from '../../fluid-hover/engine';
import { dividers } from './layout';

/** Fluid hover and divider updates over a card group. */
export function mountCardGroup(element: HTMLElement): () => void {
  const root = element;
  let active = -1;
  const cards = () =>
    [...root.querySelectorAll<HTMLElement>('[data-slot=card]')].filter(
      (card) => card.closest('[data-slot=card-group]') === root,
    );
  const paint = () => {
    const items = cards(),
      cols = Number(root.dataset.columns),
      selected = Number(root.dataset.selectedIndex);
    for (const [index, card] of items.entries()) {
      const edges = dividers(
        index,
        items.length,
        cols,
        active,
        selected,
        root.dataset.separated !== 'true',
      );
      card.dataset.dividerBottom = String(edges.bottom);
      card.dataset.dividerRight = String(edges.right);
    }
  };
  const hover = mountHover(root, {
    itemSelector: '[data-slot=card][data-clickable=true]',
    ownsItem: (card) => card.closest('[data-slot=card-group]') === root,
    axis: 'xy',
    nearest: false,
    keyboardNavigation: false,
    followLayout: true,
    enabled: () => root.dataset.fluidHover !== 'false',
    radius: () => `${shapeRadius(root.dataset.radius, 12, 24, 1)}px`,
    onPick: (index) => {
      const target =
        index === null
          ? undefined
          : cards().filter((card) => card.dataset.clickable === 'true')[index];
      active = target ? Number(target.dataset.cardIndex) : -1;
      paint();
    },
  });
  const sync = () => {
    if (root.dataset.fluidHover === 'false') {
      active = -1;
      hover.leave();
    }
    hover.measure();
    paint();
  };
  const observer = new MutationObserver(sync);
  observer.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-columns', 'data-selected-index', 'data-separated', 'data-fluid-hover'],
  });
  paint();
  return () => {
    observer.disconnect();
    hover.dispose();
  };
}
