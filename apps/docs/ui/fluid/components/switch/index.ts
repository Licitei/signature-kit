import { Mount } from '@effect/ui';
import type { Html } from '@effect/ui/html';
import { Switch as KitSwitch } from '@effect/ui-kit';
import { Effect, Queue, Stream } from 'effect';
import { mountSwitch, type ThumbTransition } from './drag';
import {
  rowClass,
  trackClass,
  trackStyle,
  thumbClass,
  labelClass,
} from './classes';

export interface SwitchProps<Msg> {
  readonly id: string;
  readonly label: string;
  readonly checked: boolean;
  readonly onToggle: (checked: boolean) => Msg;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly name?: string;
  readonly value?: string;
  readonly radius?: 'rounded' | 'pill' | 'sharp';
  readonly size?: 'default' | 'compact';
  readonly className?: string;
  readonly thumbTransition?: ThumbTransition;
}

/** Reports the side a thumb drag ends on. */
export const DragThumb = Mount.makeStream('DragThumb', { args: {} }, (root: HTMLElement) =>
  Stream.callback<boolean>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => mountSwitch(root, (checked) => Queue.offerUnsafe(queue, checked))),
      (dispose) => Effect.sync(dispose),
    ),
  ),
);

/** A Fluid switch: a labelled track and thumb that also toggles by dragging. */
export function Switch<Msg>(h: Html.H<Msg>, props: SwitchProps<Msg>) {
  return KitSwitch(h, {
    props: {
      checked: props.checked,
      disabled: props.disabled,
      readOnly: props.readOnly,
      name: props.name,
      value: props.value,
    },
    onToggle: ({ checked }) => props.onToggle(checked),
    view: (parts) =>
      h.div(
        parts
          .root(
            h.button
              .id(props.id)
              .class(rowClass(props))
              .attrs({
                'data-size': props.size ?? 'default',
                'data-radius': props.radius ?? 'rounded',
                'aria-labelledby': `${props.id}-label`,
                tabindex: '0',
              })
              // The drag runtime ignores a disabled or read-only switch itself.
              .onMount(DragThumb({}).pipe(Mount.map(props.onToggle))),
          )
          .children(
            h.span
              .class(trackClass(props))
              .attr('data-slot', 'switch-track')
              .style(trackStyle(props))
              .attr('aria-hidden', 'true')
              .children(
                h.span.class(thumbClass(props)).attrs({
                  'data-slot': 'switch-thumb',
                  'data-switch-transition':
                    props.thumbTransition && JSON.stringify(props.thumbTransition),
                }),
              ),
            h.span
              .id(`${props.id}-label`)
              .class(labelClass(props))
              .attr('data-slot', 'switch-label')
              .children(props.label),
          ),
      ),
  });
}
