import * as popupStyle from './classes';
import { weightClass } from '../icons/classes';
import type { View } from '@effect/ui';
import type { Html } from '@effect/ui/html';
import { domMount } from '../dom-mount';
import { KeyCaps } from '../key-cap';
import { path, svg } from '../svg';
import { mountPopup } from './behaviour';

/** Scroll tracks, hover, selection and focus ring on a popup's viewport. */
export const PopupVisuals = domMount('PopupVisuals', mountPopup);

export interface RowContentProps<Msg> {
  readonly label: string;
  readonly destructive?: boolean;
  readonly icon?: View.Content<Msg>;
  readonly leading?: View.Content<Msg>;
  readonly check?: boolean;
  readonly trailing?: View.Content<Msg>;
  readonly shortcut?: string | readonly string[];
}

/** A popup row's content; the enclosing primitive supplies role and state. */
export function RowContent<Msg>(h: Html.H<Msg>, props: RowContentProps<Msg>) {
  return h.span
    .attr('data-popup-row-content', '')
    .class(popupStyle.content)
    .attr('data-destructive', props.destructive ? '' : undefined)
    .children(
      props.leading
        ? h.span
            .attr('data-popup-row-leading', '')
            .class(popupStyle.leading)
            .children(props.leading)
        : null,
      props.icon
        ? h.span
            .attr('data-popup-row-icon', '')
            .class(`${popupStyle.icon(props.destructive)} ${weightClass.popupIcon}`)
            .attr('aria-hidden', 'true')
            .children(props.icon)
        : null,
      h.span
        .attr('data-popup-row-label', '')
        .class(popupStyle.label)
        .children(
          h.span
            .class(popupStyle.reserve)
            .style({ fontVariationSettings: "'wght' 550, 'opsz' 18" })
            .attr('aria-hidden', 'true')
            .attr('data-label', props.label),
          h.span.class(popupStyle.visible(props.destructive)).children(props.label),
        ),
      props.trailing
        ? h.span
            .attr('data-popup-row-icon', '')
            .attr('data-popup-row-trailing', '')
            .class(popupStyle.icon(), weightClass.popupIcon)
            .attr('aria-hidden', 'true')
            .children(props.trailing)
        : null,
      props.check
        ? h.span
            .attr('data-popup-row-check', '')
            .class(popupStyle.check)
            .attr('aria-hidden', 'true')
            .children(
              svg<Msg>()
                .attrs({
                  viewBox: '0 0 24 24',
                  fill: 'none',
                  stroke: 'currentColor',
                  'stroke-width': '2',
                  'stroke-linecap': 'round',
                  'stroke-linejoin': 'round',
                })
                .children(path<Msg>().attrs({ d: 'M4 12L9 17L20 6', pathLength: '1' })),
            )
        : null,
      props.shortcut?.length
        ? KeyCaps(h, { keys: props.shortcut }).attr('aria-hidden', 'true')
        : null,
    );
}
