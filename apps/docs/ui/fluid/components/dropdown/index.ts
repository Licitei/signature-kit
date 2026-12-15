import * as dStyle from './classes';
import * as popupStyle from '../popup/classes';
import { Component, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Menu as KitMenu, type ButtonElement } from 'effect/ui/kit';
import { Schema, type Scope } from 'effect';
import {
  ButtonContent,
  buttonClass,
  buttonAttributes,
  type ButtonProps,
  type Variant,
} from '../button';
import { domMount } from '../dom-mount';
import { PopupVisuals, RowContent } from '../popup';
import { Icon } from '../icons';
import { mountPopupKeys } from '../popup/keys';
import { mountSearchSpace } from './search-space';
import { createCandidate } from '../options';
import { path, svg } from '../svg';
import { matches } from './matches';

export const DropdownItem = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  /** An action row in a selecting menu: it never shows a check. */
  action: Schema.optional(Schema.Boolean),
  shortcut: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  /** Label and primary icon in the destructive color. */
  destructive: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
  group: Schema.optional(Schema.String),
  /** Empty text keeps the group's separator without a heading. */
  groupLabel: Schema.optional(Schema.String),
});
export type DropdownItem = typeof DropdownItem.Type;

export const Selection = Schema.Union([
  Schema.Struct({ mode: Schema.Literal('none') }),
  Schema.Struct({ mode: Schema.Literal('single'), value: Schema.optional(Schema.String) }),
  Schema.Struct({ mode: Schema.Literal('multiple'), values: Schema.Array(Schema.String) }),
]);
export type Selection = typeof Selection.Type;

function checkedOf(item: DropdownItem, selection?: Selection) {
  if (item.action) return undefined;
  switch (selection?.mode) {
    case 'single':
      return selection.value === item.value;
    case 'multiple':
      return selection.values.includes(item.value);
    default:
      return undefined;
  }
}

export const FluidMenuProps = Schema.Struct({
  items: Schema.Array(DropdownItem),
  label: Schema.String,
  disabled: Schema.optional(Schema.Boolean),
  selection: Schema.optional(Selection),
  size: Schema.optional(Schema.Literals(['default', 'compact'])),
  radius: Schema.optional(Schema.Literals(['rounded', 'pill', 'sharp'])),
  /** `bottom-start` by default. */
  placement: Schema.optional(Schema.String),
  anchorGap: Schema.optional(Schema.Number),
  anchorOffset: Schema.optional(Schema.Number),
  surfaceLevel: Schema.optional(Schema.Number),
  scrollFade: Schema.optional(Schema.Boolean),
  /** false: checked rows mark themselves by background and weight only. */
  checkmarks: Schema.optional(Schema.Boolean),
  /** Draw the popup in place rather than in the top layer. */
  portal: Schema.optional(Schema.Boolean),
  /** A search field filters the rows by label. */
  searchable: Schema.optional(Schema.Boolean),
  /** Set to false when the parent supplies search results. */
  filter: Schema.optional(Schema.Boolean),
  /** With search, offer to create the query as a new row. */
  creatable: Schema.optional(Schema.Boolean),
  /** Plain rows leave the menu open after a pick, as a multi-select's
   * rows do (DataTable's column and filter-option menus). */
  keepOpen: Schema.optional(Schema.Boolean),
  /** Opens as it mounts: a menu the caller mounts on request, such as a
   * context menu at a point. */
  defaultOpen: Schema.optional(Schema.Boolean),
  /** Held open: requests to close are refused and picks keep it open, as a
   * frozen-open illustration (Foldkit's controlled `formatOpen`). */
  pinned: Schema.optional(Schema.Boolean),
  /** Clear the query when the menu opens or closes; true by default. */
  clearOnClose: Schema.optional(Schema.Boolean),
  /** Set on a submenu: the value of the parent row that opens it. */
  parentItem: Schema.optional(Schema.String),
  /** Hovering the trigger opens the menu at once; it stays open until a
   * pick, an outside press or Escape, and the click that follows the hover
   * keeps it open rather than closing it. */
  openOnHover: Schema.optional(Schema.Boolean),
});
export type FluidMenuProps = typeof FluidMenuProps.Type;

const FluidMenuMessage = UiSchema.TaggedEnum({
  RequestedOpenMenu: {},
  RequestedCloseMenu: { reason: Schema.String },
  HoveredTrigger: {},
  PickedMenuItem: { value: Schema.String },
  RequestedMenuQuery: { query: Schema.String },
});
export const FluidMenuEvents = UiSchema.TaggedEnum({
  /** The menu opened or closed, by any cause; the menu owns `open`. */
  Opened: {},
  Closed: {},
  RequestedQuery: { query: Schema.String },
  Picked: { value: Schema.String },
  /** A searchable, creatable menu's "Create" row asked for its query. */
  Created: { value: Schema.String },
});

/** The value of the "Create" row, distinct from every item's. */
const createValueFor = (items: readonly DropdownItem[], value = '\u0000ff-create'): string =>
  items.some((item) => item.value === value) ? createValueFor(items, `${value}:`) : value;

/** The rows a menu draws: every item, or with search the matches and a
 * "Create" row for a new query. */
export function visibleItems(props: FluidMenuProps, query: string) {
  if (!props.searchable) return { items: props.items, create: undefined };
  const items = matches(props.items, query, props.filter);
  const candidate = props.creatable ? createCandidate(props.items, query) : undefined;
  return {
    items,
    create: candidate ? { value: createValueFor(props.items), label: candidate } : undefined,
  };
}

const placementOf = (placement: string | undefined) => {
  const [side, align] = (placement ?? 'bottom-start').split('-');
  return {
    side: (side ?? 'bottom') as 'top' | 'right' | 'bottom' | 'left',
    align: (align ?? 'center') as 'start' | 'center' | 'end',
  };
};

/** Owns whether the menu is open over the kit Menu; the caller owns any
 * selection and stores `Picked`. A multi-select stays open as rows toggle. */
export const FluidMenu = Html.component({
  name: 'FluidMenu',
  props: FluidMenuProps,
  model: Schema.Struct({
    open: Schema.Boolean,
    query: Schema.String,
    /** Opened by hovering, so the trigger's next press is the same intent. */
    hoverOpened: Schema.Boolean,
  }),
  message: FluidMenuMessage,
  events: FluidMenuEvents,
}).make({
  init: ({ props }) => ({
    open: props.defaultOpen === true || props.pinned === true,
    query: '',
    hoverOpened: false,
  }),
  update: ($, message) => {
    const clear = $.props.clearOnClose !== false;
    const setOpen = (open: boolean, hoverOpened = false) => {
      const step = $.evolve({ open, hoverOpened, query: (q) => (clear ? '' : q) });
      return clear && $.model.query
        ? step.emit(FluidMenuEvents.RequestedQuery({ query: '' }))
        : step;
    };
    return FluidMenuMessage.match(message, {
      RequestedOpenMenu: () => {
        const step = setOpen(true);
        return $.model.open ? step : step.emit(FluidMenuEvents.Opened());
      },
      RequestedCloseMenu: ({ reason }) => {
        if ($.props.pinned) return $.model;
        if (reason === 'trigger-press' && $.model.hoverOpened)
          return $.evolve({ hoverOpened: false });
        const step = setOpen(false);
        return $.model.open ? step.emit(FluidMenuEvents.Closed()) : step;
      },
      HoveredTrigger: () =>
        $.model.open || $.props.disabled
          ? $.model
          : setOpen(true, true).emit(FluidMenuEvents.Opened()),
      RequestedMenuQuery: ({ query }) =>
        query === $.model.query
          ? $.model
          : $.evolve({ query }).emit(FluidMenuEvents.RequestedQuery({ query })),
      PickedMenuItem: ({ value }) => {
        const { create } = visibleItems($.props, $.model.query);
        if (create && value === create.value)
          return $.evolve({ query: '' })
            .emit(FluidMenuEvents.RequestedQuery({ query: '' }))
            .emit(FluidMenuEvents.Created({ value: create.label }));
        // The kit keeps a menu open after a pick on a radio row; a single
        // selection closes as Foldkit's does. Only a multi-select stays open.
        return $.props.selection?.mode === 'single' && $.model.open && !$.props.pinned
          ? setOpen(false).emit(FluidMenuEvents.Picked({ value })).emit(FluidMenuEvents.Closed())
          : $.emit(FluidMenuEvents.Picked({ value }));
      },
    });
  },
  parts: (p, model) => {
    const props = p.props;
    const shown = visibleItems(props, model.query);
    const rows = [
      ...shown.items.map((item) => ({
        value: item.value,
        label: item.label,
        disabled: item.disabled,
        checked: checkedOf(item, props.selection),
      })),
      ...(shown.create ? [{ value: shown.create.value, label: shown.create.label }] : []),
    ];
    return p.child(KitMenu, {
      props: {
        open: model.open,
        items: rows,
        ...(props.searchable ? { query: model.query, filter: null } : {}),
        ...(props.parentItem === undefined ? {} : { parentItem: props.parentItem }),
        disabled: props.disabled,
        modal: false,
        sideOffset: props.anchorGap ?? 6,
        alignOffset: props.anchorOffset ?? 0,
        collisionPadding: 8,
        topLayer: props.portal ?? true,
        ...placementOf(props.placement),
        // A frozen illustration keeps its place wherever the page scrolls.
        ...(props.pinned
          ? { collisionAvoidance: { side: 'none', align: 'none', fallbackAxisSide: 'none' } }
          : {}),
      },
      onEmit: {
        RequestedOpen: () => FluidMenuMessage.RequestedOpenMenu(),
        RequestedClose: ({ reason }) => FluidMenuMessage.RequestedCloseMenu({ reason }),
        Picked: ({ value }) => FluidMenuMessage.PickedMenuItem({ value }),
        Highlighted: () => undefined,
        RequestedQuery: ({ query }) => FluidMenuMessage.RequestedMenuQuery({ query }),
        Settled: () => undefined,
      },
      parts: (menu) => ({
        ...menu,
        open: model.open,
        popupId: p.id('popup'),
        shown,
        query: model.query,
        hoverTrigger: p.part('button', (b) =>
          b.on('pointerenter', (event) =>
            event.pointerType !== 'touch' ? FluidMenuMessage.HoveredTrigger() : undefined,
          ),
        ),
      }),
    });
  },
});

type MenuParts = Component.Headless.Parts<typeof FluidMenu>;

/** Arrows that skip disabled rows, and focus into a pointer-opened menu. */
export const MenuKeys = domMount('MenuKeys', (root: HTMLElement) =>
  mountPopupKeys(root, {
    trigger: '[aria-haspopup=menu]',
    rows: '[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio]',
  }),
);

/** A row of a menu tree: rows with `children` open submenus. */
export interface TreeItem extends DropdownItem {
  readonly children?: readonly TreeItem[];
}

/** A `<div>` builder, as `h.div` gives and the context trigger part returns. */
export type AreaElement<Msg> = Html.Element<Msg, never, Html.Events, HTMLDivElement, 'div'>;

export interface DropdownOptions<Msg> {
  readonly key?: string;
  readonly props: FluidMenuProps;
  readonly onPick: (value: string) => Msg;
  readonly variant?: Variant;
  readonly icon?: View.Content<Msg>;
  readonly buttonClassName?: string;
  readonly chevron?: boolean;
  readonly hideTrigger?: boolean;
  /** The wrapper's class; `contents` lets a custom trigger sit in its parent's layout. */
  readonly rootClassName?: string;
  /** Opens the menu at the pointer from a right click or long press over
   * this area, in place of a trigger button: a context menu. */
  readonly contextArea?: (element: AreaElement<Msg>) => View.Content<Msg>;
  /** A fixed width for the root popup, in pixels. */
  readonly menuWidth?: number;
  readonly popupClassName?: string;
  /** Extra attributes on the root popup, for a host's styling hooks. */
  readonly popupAttributes?: Readonly<Record<string, string>>;
  /** Draws the trigger on the menu's trigger builder, in place of the Fluid button. */
  readonly trigger?: (element: ButtonElement<Msg>, open: boolean) => View.Content<Msg>;
  readonly itemIcon?: (item: DropdownItem) => View.Content<Msg> | undefined;
  readonly itemLeading?: (item: DropdownItem, index: number) => View.Content<Msg> | undefined;
  readonly itemTrailing?: (item: DropdownItem) => View.Content<Msg> | undefined;
  readonly header?: View.Content<Msg>;
  readonly footer?: View.Content<Msg>;
  /** A searchable, creatable menu's new row, with the query as its label. */
  readonly onCreate?: (value: string) => Msg;
  /** Hears the menu open and close, by any cause. */
  readonly onOpened?: () => Msg;
  readonly onClosed?: () => Msg;
  readonly onSearch?: (query: string) => Msg;
  readonly placeholder?: string;
  readonly emptyLabel?: string;
  readonly searchIcon?: View.Content<Msg>;
  readonly createLabel?: (query: string) => string;
  readonly createIcon?: View.Content<Msg>;
  readonly icons?: string;
  /** Rows with children open submenus. */
  readonly childrenOf?: (item: DropdownItem) => readonly TreeItem[] | undefined;
  /** Reports a pick by its labels from the root, for a menu tree. */
  readonly onPickTrail?: (trail: readonly string[]) => Msg | undefined;
  /** A submenu's selection, by the trail of values that opens it; none
   * when left out (Foldkit's selectionForPath). */
  readonly childSelection?: (trail: readonly string[]) => Selection | undefined;
}

const strip = ({ children: _children, ...item }: TreeItem): DropdownItem => item;

/** Holds the list's height while a query empties it, as Foldkit's did. */
export const SearchSpace = domMount('SearchSpace', (header: HTMLElement) => {
  const input = header.querySelector('input');
  return input ? mountSearchSpace(input) : () => {};
});

const plus = <Msg>() =>
  svg<Msg>()
    .attrs({
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    })
    .children(path<Msg>().attr('d', 'M12 5v14M5 12h14'));

const chevron = <Msg>() =>
  svg<Msg>()
    .attrs({
      'aria-hidden': 'true',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    })
    .children(path<Msg>().attr('d', 'm6 9 6 6 6-6'));

const chevronRight = <Msg>() =>
  svg<Msg>()
    .attrs({
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    })
    .children(path<Msg>().attr('d', 'm9 18 6-6-6-6'));

/** A row that opens a nested menu: both parts stack on the row, and the
 * submenu's popup sits beside it. */
function submenuRow<Msg>(
  h: Html.H<Msg>,
  menu: MenuParts,
  options: DropdownOptions<Msg>,
  item: DropdownItem,
  index: number,
  kids: readonly TreeItem[],
  trail: readonly string[],
): View.Content<Msg, Scope.Scope> {
  const props = options.props;
  // Foldkit's tree reports the values along the path.
  const childTrail = [...trail, item.value];
  const selection = options.childSelection?.(childTrail) ?? { mode: 'none' as const };
  return FluidMenu(h, {
    key: `submenu-${item.value}`,
    props: {
      ...props,
      items: kids.map(strip),
      parentItem: item.value,
      selection: selection.mode === 'none' ? undefined : selection,
      searchable: false,
      creatable: false,
      placement: 'right-start',
      anchorGap: 6,
      anchorOffset: -4,
      surfaceLevel: Math.min((props.surfaceLevel ?? 3) + 2, 8),
    },
    onEmit: {
      Picked: ({ value }) => options.onPickTrail?.([...childTrail, value]),
      Created: () => undefined,
      RequestedQuery: () => undefined,
      Opened: () => undefined,
      Closed: () => undefined,
    },
    view: (submenu) => {
      // Radio rows sit in the kit's radio group, which takes no box.
      const radios = (rows: View.Children<Msg, Scope.Scope>) =>
        selection.mode === 'single'
          ? submenu.radioGroup(h.div.key('radios').class('contents')).children(rows)
          : rows;
      return h.div.class('contents').children(
        menu
          .item({
            element: submenu.submenuTrigger(
              h.div
                .attr('data-popup-row', '')
                .class(popupStyle.row)
                .attrs({
                  'data-dropdown-index': String(index),
                  'data-dropdown-label': item.label,
                  'aria-label': item.label,
                  'data-submenu-trigger': '',
                }),
            ),
            value: item.value,
          })
          .children(
            RowContent(h, {
              label: item.label,
              icon: options.itemIcon?.(item),
              trailing: chevronRight<Msg>(),
            }),
          ),
        submenu
          .positioner(h.div.attr('data-popup-positioner', '').class(popupStyle.positioner))
          .children(
            submenu
              .popup(
                h.div
                  .attr('data-popup', '')
                  .attr('data-dropdown-popup', '')
                  .class(dStyle.menu(true))
                  .attrs({
                    'data-shield-key': menu.popupId,
                    'data-size': props.size ?? 'default',
                    'data-radius': props.radius === 'sharp' ? 'sharp' : 'rounded',
                    'data-selection': selection.mode,
                    'data-surface-level': String(Math.min((props.surfaceLevel ?? 3) + 2, 8)),
                  }),
              )
              .children(
                h.div
                  .attr('data-popup-viewport', '')
                  .class(popupStyle.viewport, 'scroll-fade')
                  .onMount(PopupVisuals({}))
                  .children(
                    radios(
                      kids.map((kid, kidIndex) => {
                        const grandkids = kid.children;
                        if (grandkids?.length)
                          return submenuRow(
                            h,
                            submenu,
                            options,
                            strip(kid),
                            kidIndex,
                            grandkids,
                            childTrail,
                          );
                        const checked = checkedOf(kid, selection);
                        const element = h.div
                          .key(kid.value)
                          .attr('data-popup-row', '')
                          .class(popupStyle.row)
                          .attrs({
                            'data-dropdown-index': String(kidIndex),
                            'data-dropdown-label': kid.label,
                            'aria-label': kid.label,
                          });
                        // A single pick closes the whole tree, as Foldkit's
                        // does, so the radio closes on click like a plain item.
                        const part =
                          checked === undefined
                            ? submenu.item({ element, value: kid.value })
                            : selection.mode === 'single'
                              ? submenu.radioItem({ element, value: kid.value, closeOnClick: true })
                              : submenu.checkboxItem({ element, value: kid.value });
                        return part.children(
                          RowContent(h, {
                            label: kid.label,
                            icon: options.itemIcon?.(kid),
                            check: checked !== undefined && props.checkmarks !== false,
                          }),
                        );
                      }),
                    ),
                  ),
              ),
          ),
      );
    },
  });
}

function layout<Msg>(
  h: Html.H<Msg>,
  menu: MenuParts,
  options: DropdownOptions<Msg>,
  trail: readonly string[] = [],
) {
  const { props } = options;
  const selection = props.selection ?? { mode: 'none' as const };
  const shownItems = menu.shown.items;
  const groups = [...new Set(shownItems.map((item) => item.group ?? ''))];
  const row = (item: DropdownItem) => {
    const index = shownItems.indexOf(item);
    const kids = options.childrenOf?.(item);
    if (kids?.length) return submenuRow(h, menu, options, item, index, kids, trail);
    const checked = checkedOf(item, selection);
    const element = h.div
      .key(item.value)
      .attr('data-popup-row', '')
      .class(popupStyle.row)
      .attrs({
        'data-dropdown-index': String(index),
        'data-dropdown-label': item.label,
        'aria-label': item.label,
      });
    const part =
      checked === undefined
        ? menu.item({ element, value: item.value, closeOnClick: !props.keepOpen })
        : selection.mode === 'single'
          ? // A single selection reads as radios; its group is the radio group.
            menu.radioItem({ element, value: item.value })
          : menu.checkboxItem({ element, value: item.value });
    return part.children(
      RowContent(h, {
        label: item.label,
        destructive: item.destructive,
        shortcut: item.shortcut,
        icon: options.itemIcon?.(item),
        leading: options.itemLeading?.(item, index),
        trailing: options.itemTrailing?.(item),
        check: checked !== undefined && props.checkmarks !== false,
      }),
    );
  };
  const trigger = () => {
    const element = menu.trigger({ element: h.button });
    return options.props.openOnHover ? menu.hoverTrigger(element) : element;
  };
  return h.div
    .attr('data-dropdown', '')
    .class(options.rootClassName ?? 'inline-flex')
    .onMount(MenuKeys({}))
    .children(
      h.div.class('contents').children(
        options.contextArea
          ? options.contextArea(menu.contextTrigger(h.div) as AreaElement<Msg>)
          : options.trigger
            ? options.trigger(trigger(), menu.open)
            : (() => {
                const look: ButtonProps<Msg> = {
                  active: menu.open,
                  children: props.label,
                  disabled: props.disabled,
                  size: props.size,
                  radius: props.radius,
                  variant: options.variant ?? 'ghost',
                  className: options.buttonClassName,
                  leadingIcon: options.icon,
                  trailingIcon: options.chevron === false ? undefined : chevron<Msg>(),
                };
                return trigger()
                  .class(buttonClass(look))
                  .attrs({
                    ...buttonAttributes(look),
                    type: 'button',
                    hidden: options.hideTrigger ? '' : undefined,
                  })
                  .style(options.hideTrigger ? { display: 'none' } : {})
                  .children(
                    h.span
                      .attr('data-dropdown-trigger-content', '')
                      .class(dStyle.triggerContent)
                      .children(...ButtonContent(h, look)),
                  );
              })(),
      ),
      menu.backdrop?.(
        h.div
          // A pinned menu's shield lets presses through to the page, as
          // Foldkit's passthrough backdrop.
          .attr('data-dropdown-backdrop', '')
          .attr('data-popup-backdrop', '')
          .class(popupStyle.shield, props.pinned && 'pointer-events-none')
          .attrs({
            'aria-hidden': 'true',
            'data-slot': 'popup-shield',
            'data-shield-for': menu.popupId,
          })
          .style(props.pinned ? { pointerEvents: 'none' } : {}),
      ) ?? null,
      menu
        .positioner(h.div.attr('data-popup-positioner', '').class(popupStyle.positioner))
        .children(
          menu
            .popup(
              h.div
                .attr('data-popup', '')
                .attr('data-dropdown-popup', '')
                .class(dStyle.menu(false, options.popupClassName))
                .attrs({
                  'data-size': props.size ?? 'default',
                  'data-radius': props.radius === 'sharp' ? 'sharp' : 'rounded',
                  'data-selection': selection.mode,
                  'data-surface-level': String(props.surfaceLevel ?? 3),
                  'data-search-space': props.searchable ? '' : undefined,
                  'data-menu-pinned': props.pinned ? '' : undefined,
                  ...options.popupAttributes,
                })
                .style(options.menuWidth === undefined ? {} : { width: `${options.menuWidth}px` }),
            )
            .children(
              options.header ?? null,
              h.div
                .attr('data-popup-viewport', '')
                .class(
                  popupStyle.viewport,
                  props.scrollFade !== false && !props.searchable && 'scroll-fade',
                )
                .onMount(PopupVisuals({}))
                .children(
                  props.searchable
                    ? h.div
                        .attr('data-dropdown-search', '')
                        .class(dStyle.search)
                        .onMount(SearchSpace({}))
                        .children(
                          options.searchIcon ?? Icon<Msg>('search', options.icons),
                          menu.input(
                            h.input
                              .attr('data-dropdown-search-input', '')
                              .class(dStyle.input)
                              .attrs({
                                'aria-label': options.placeholder ?? 'Search…',
                                placeholder: options.placeholder ?? 'Search…',
                                autocorrect: 'off',
                                spellcheck: 'false',
                              }),
                          ),
                        )
                    : null,
                  groups.flatMap((group, index) => {
                    const label =
                      shownItems.find((item) => (item.group ?? '') === group)?.groupLabel ?? group;
                    return [
                      index > 0
                        ? menu.separator(
                            h.div
                              .key(`separator-${group}`)
                              .attr('data-popup-separator', '')
                              .class(popupStyle.separator),
                          )
                        : null,
                      menu
                        .group({ element: h.div.key(`group-${group}`), group })
                        .children(
                          label
                            ? menu
                                .groupLabel({ element: h.div, group })
                                .children(
                                  h.span
                                    .attr('data-popup-heading', '')
                                    .class(popupStyle.heading)
                                    .children(label),
                                )
                            : null,
                          shownItems.filter((item) => (item.group ?? '') === group).map(row),
                        ),
                    ];
                  }),
                  menu.shown.create
                    ? menu
                        .item({
                          element: h.div
                            .key('create')
                            .attr('data-popup-row', '')
                            .class(popupStyle.row)
                            .attr(
                              'aria-label',
                              options.createLabel?.(menu.shown.create.label) ??
                                `Create “${menu.shown.create.label}”`,
                            ),
                          value: menu.shown.create.value,
                        })
                        .children(
                          RowContent(h, {
                            label:
                              options.createLabel?.(menu.shown.create.label) ??
                              `Create “${menu.shown.create.label}”`,
                            icon: options.createIcon ?? plus<Msg>(),
                          }),
                        )
                    : null,
                  props.searchable && !shownItems.length && !menu.shown.create
                    ? h.div
                        .attr('data-dropdown-empty', '')
                        .class(dStyle.empty)
                        .attrs({ role: 'status', 'aria-live': 'polite' })
                        .children(options.emptyLabel ?? 'No results')
                    : null,
                ),
              options.footer ?? null,
            ),
        ),
    );
}

/** A Fluid dropdown menu: a ghost button that opens grouped actions, or
 * rows that select one or several values. */
export function Dropdown<Msg>(h: Html.H<Msg>, options: DropdownOptions<Msg>) {
  return FluidMenu(h, {
    key: options.key,
    props: options.props,
    onEmit: {
      Picked: ({ value }) => {
        return options.onPickTrail ? options.onPickTrail([value]) : options.onPick(value);
      },
      RequestedQuery: ({ query }) => options.onSearch?.(query),
      Created: ({ value }) => options.onCreate?.(value),
      Opened: () => options.onOpened?.(),
      Closed: () => options.onClosed?.(),
    },
    view: (menu) => layout(h, menu, options),
  });
}
