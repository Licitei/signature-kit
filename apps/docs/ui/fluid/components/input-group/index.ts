import type { View } from '@effect/ui';
import type { Html } from '@effect/ui/html';
import { mountHover } from '../../fluid-hover/engine';
import { domMount } from '../dom-mount';
import { group } from '../input-field/classes';

/** Fluid's hover over the group's own fields; it draws no highlight. */
export const GroupHover = domMount(
  'GroupHover',
  (element: HTMLElement) =>
    mountHover(element, {
      itemSelector: '[data-input-field]',
      axis: 'y',
      nearest: false,
      renderHighlight: false,
      ownsItem: (item) => item.closest('[data-slot=input-group]') === element,
    }).dispose,
);

export interface InputGroupProps<Msg, C extends View.Children<Msg>> {
  readonly children: C;
  readonly size?: 'default' | 'compact';
  readonly radius?: 'rounded' | 'pill' | 'sharp';
  readonly className?: string;
}

/** Stacks InputFields as one surface. */
export function InputGroup<Msg, C extends View.Children<Msg>>(
  h: Html.H<Msg>,
  props: InputGroupProps<Msg, C>,
) {
  return h.div
    .class(group(props.className))
    .attr('data-slot', 'input-group')
    .attrs({ 'data-size': props.size ?? 'default', 'data-radius': props.radius ?? 'rounded' })
    .onMount(GroupHover({}))
    .children(props.children);
}
