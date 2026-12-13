import type { View } from '@effect/ui';
import type { Html } from '@effect/ui/html';
import type { Scope } from 'effect';
import { Tabs as KitTabs } from '@effect/ui-kit';
import { domMount } from '../dom-mount';
import { mountTabs } from './behaviour';
import * as classes from './classes';

export interface TabItem<Msg> {
  readonly value: string;
  readonly label: string;
  readonly icon?: View.Content<Msg>;
  readonly content?: View.Content<Msg, Scope.Scope> | string;
  readonly disabled?: boolean;
  readonly className?: string;
}
export interface TabsProps<Msg> {
  readonly key?: string;
  readonly items: readonly TabItem<Msg>[];
  readonly value: string;
  readonly label: string;
  readonly onSelect: (value: string) => Msg;
  /** Icon tabs show only the active tab's label. */
  readonly activeLabel?: boolean;
  readonly size?: 'default' | 'compact';
  readonly radius?: 'rounded' | 'pill' | 'sharp';
  readonly className?: string;
  /** Renders the active panel, in place of the item's static `content`. */
  readonly panel?: (value: string, index: number) => View.Content<Msg, Scope.Scope>;
  /** Decorates each tab's button (a drag handle's attributes and presses). */
  readonly tabElement?: <
    E extends Html.Element<Msg, never, Html.Events, HTMLButtonElement, 'button'>,
  >(
    element: E,
    value: string,
    index: number,
  ) => E;
}

/** The kit's list holds its own mount, so the visuals mount on the root and
 * reach its list. The kit stops on disabled tabs; Fluid skips them. */
export const TabsBehaviour = domMount('TabsBehaviour', (root: HTMLElement) => {
  const list = root.querySelector<HTMLElement>(':scope > [role=tablist]');
  return list ? mountTabs(list, { skipDisabled: true }) : () => {};
});

/** Fluid tabs: a sliding hover and selection over the tab list, and one
 * panel per tab, hidden while inactive. */
export function Tabs<Msg>(h: Html.H<Msg>, props: TabsProps<Msg>) {
  return KitTabs(h, {
    key: props.key,
    props: {
      value: props.value,
      tabs: props.items.map(({ value, disabled }) => ({ value, disabled })),
      keepMounted: true,
    },
    onEmit: { Selected: ({ value }) => props.onSelect(value) },
    view: (tabs) =>
      tabs
        .root(
          h.div
            .class(classes.root(props.className))
            .attr('data-slot', 'tabs')
            .onMount(TabsBehaviour({})),
        )
        .children(
          tabs
            .list(
              h.div.class(classes.list).attrs({
                'aria-label': props.label,
                'data-size': props.size ?? 'default',
                'data-radius': props.radius ?? 'rounded',
              }),
            )
            .children(
              props.items.map((item, index) => {
                const collapse = !!props.activeLabel && !!item.icon;
                const active = item.value === props.value;
                const button = h.button
                  .key(item.value)
                  .class(classes.tab(props, collapse, item.className))
                  .attrs({
                    'data-tab-value': item.value,
                    'data-collapse-label': String(collapse),
                    'aria-label': collapse ? item.label : undefined,
                  });
                return tabs
                  .tab({
                    element: props.tabElement
                      ? props.tabElement(button, item.value, index)
                      : button,
                    value: item.value,
                  })
                  .children(
                    item.icon
                      ? h.span
                          .class(classes.icon(props, active))
                          .attr('data-slot', 'tab-icon')
                          .attr('aria-hidden', 'true')
                          .children(item.icon)
                      : null,
                    h.span
                      .class(collapse ? classes.clip : 'contents')
                      .attr('data-slot', 'tab-label-clip')
                      .attr('aria-hidden', collapse && !active ? 'true' : undefined)
                      .children(
                        h.span
                          .class(classes.label(props))
                          .attr('data-slot', 'tab-label')
                          .children(
                            h.span
                              .class(classes.reserve)
                              .attr('data-slot', 'tab-label-sizer')
                              .style({ fontVariationSettings: classes.weight(true) })
                              .attr('aria-hidden', 'true')
                              .children(item.label),
                            h.span
                              .class(classes.text(active))
                              .attr('data-slot', 'tab-label-text')
                              .style({ fontVariationSettings: classes.weight(active) })
                              .children(item.label),
                          ),
                      ),
                  );
              }),
            ),
          props.items.map((item, index) => {
            const active = item.value === props.value;
            const content = active
              ? (props.panel?.(item.value, index) ?? item.content ?? null)
              : null;
            return tabs
              .panel({ element: h.div.key(item.value).class('outline-none'), value: item.value })
              ?.attr('hidden', active && content !== null ? undefined : '')
              .children(content);
          }),
        ),
  });
}
