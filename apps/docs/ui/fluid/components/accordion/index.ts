import type { View } from '@effect/ui';
import type { Html } from '@effect/ui/html';
import { domMount } from '../dom-mount';
import { Icon } from '../icons';
import { mountAccordion } from './behaviour';
import {
  initialExpanded,
  toggleExpanded,
  type Item,
  type Options,
} from './expanded';
import * as classes from './classes';
export { initialExpanded, toggleExpanded, type Item, type Options };

export interface AccordionProps<Msg> extends Options {
  readonly id: string;
  /** The open items, which the caller stores from `toggleExpanded`. */
  readonly expanded: readonly string[];
  readonly onPress: (value: string) => Msg;
  readonly grouped?: boolean;
  readonly highlight?: 'trigger' | 'item';
  readonly size?: 'default' | 'compact';
  readonly radius?: 'rounded' | 'pill' | 'sharp';
  readonly className?: string;
  readonly icons?: string;
  readonly renderContent?: (value: string) => View.Content<Msg>;
}

/** Panel height and fade, hover and arrow keys. */
export const AccordionBehaviour = domMount('AccordionBehaviour', mountAccordion);

/** A controlled accordion: store `expanded` and apply `toggleExpanded` to
 * each press, as Foldkit's Accordion.update did. */
export function Accordion<Msg>(h: Html.H<Msg>, props: AccordionProps<Msg>) {
  const highlight = props.highlight ?? 'item';
  return h.div
    .id(props.id)
    .class(classes.root(props))
    .attr('data-slot', 'accordion')
    .attrs({
      'data-size': props.size ?? 'default',
      'data-radius': props.radius ?? 'rounded',
      'data-accordion-highlight': highlight,
      'data-grouped': String(!!props.grouped),
    })
    .onMount(AccordionBehaviour({}))
    .children(
      props.items.map((item: Item) => {
        const open = props.expanded.includes(item.value);
        const state = open ? 'open' : 'closed';
        const triggerId = `${props.id}-trigger-${encodeURIComponent(item.value)}`;
        const panelId = `${props.id}-panel-${encodeURIComponent(item.value)}`;
        const body = props.renderContent ? props.renderContent(item.value) : (item.content ?? '');
        return h.div
          .key(item.value)
          .class(classes.item(props))
          .attr('data-slot', 'accordion-item')
          .attrs({
            'data-accordion-item': '',
            'data-accordion-highlight': highlight,
            'data-state': state,
          })
          .children(
            !props.grouped && highlight === 'item'
              ? h.div.class(classes.overlay(props, open)).attr('aria-hidden', 'true').children()
              : null,
            h.div
              .class(classes.heading)
              .attr('data-slot', 'accordion-heading')
              .children(
                h.button
                  .id(triggerId)
                  .class(classes.trigger(props))
                  .attr('data-slot', 'accordion-trigger')
                  .attrs({
                    type: 'button',
                    'aria-expanded': `${open}`,
                    'aria-controls': panelId,
                    'aria-disabled': `${
                      !!item.disabled ||
                      (open && props.type !== 'multiple' && props.collapsible === false)
                    }`,
                    'data-accordion-trigger': item.value,
                    'data-state': state,
                    'data-accordion-hover': '',
                  })
                  .disabled(!!item.disabled)
                  .on('click', props.onPress(item.value))
                  .children(
                    h.span
                      .class(classes.labelGrid(props))
                      .attr('data-slot', 'accordion-label-grid')
                      .children(
                        h.span
                          .class(classes.ghost)
                          .attr('data-slot', 'accordion-label-ghost')
                          .style({ fontVariationSettings: classes.semibold })
                          .attr('aria-hidden', 'true')
                          .children(item.label),
                        h.span
                          .class(classes.label(open))
                          .attr('data-slot', 'accordion-label')
                          .style({
                            fontVariationSettings: open ? classes.semibold : classes.normal,
                          })
                          .attr('data-accordion-label', '')
                          .children(item.label),
                      ),
                    h.span
                      .class(classes.chevron(props, open))
                      .attr('data-slot', 'accordion-chevron')
                      .children(
                        Icon<Msg>('chevron-right', props.icons).attr(
                          'stroke-width',
                          open ? '2' : '1.5',
                        ),
                      ),
                  ),
              ),
            h.div
              .id(panelId)
              .class(classes.panel)
              .attr('data-slot', 'accordion-panel')
              .attrs({
                role: 'region',
                'aria-labelledby': triggerId,
                'data-accordion-panel': '',
                'data-state': state,
              })
              .children(
                h.div.class(classes.body(props)).attr('data-slot', 'accordion-body').children(body),
              ),
          );
      }),
    );
}
