import { content as scrollContent } from '../scroll-area/classes';
import { weightClass } from '../icons/classes';
import { Component, Mount, UiSchema, type View } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Effect, Queue, Schema, type Scope, Stream } from 'effect';
import { Icon } from '../icons';
import { KeyCaps } from '../key-cap';
import { ScrollAreaDecoration } from '../scroll-area';
import { Tabs } from '../tabs';
import { mountCommandMenu } from './behaviour';
import { formatShortcut } from './shortcuts';
import {
  firstEnabled,
  resolve,
  step,
  type Filter,
  type Item,
  type Resolved,
} from './state';
import * as commandStyle from './classes';

export const CommandItem = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  action: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  shortcut: Schema.optional(Schema.String),
  keywords: Schema.optional(Schema.Array(Schema.String)),
  group: Schema.optional(Schema.String),
  destructive: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
});
export type CommandItem = typeof CommandItem.Type;

export const FluidCommandMenuProps = Schema.Struct({
  items: Schema.Array(CommandItem),
  suggestions: Schema.optional(Schema.Array(Schema.String)),
  suggestionsLabel: Schema.optional(Schema.String),
  /** The tabs under the field: ← and → in the field switch them. */
  tabs: Schema.optional(
    Schema.Struct({
      items: Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String })),
      value: Schema.String,
    }),
  ),
  /** Inside a dialog Escape belongs to the shell; inline it clears the query. */
  inDialog: Schema.optional(Schema.Boolean),
  initialQuery: Schema.optional(Schema.String),
  query: Schema.optional(Schema.String),
  filter: Schema.optional(Schema.declare((value): value is Filter => typeof value === 'function')),
});
export type FluidCommandMenuProps = typeof FluidCommandMenuProps.Type;

const Move = Schema.Literals(['next', 'previous', 'first', 'last']);
export const FluidCommandMenuMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { query: Schema.String },
  PressedMove: { to: Move },
  HoveredRow: { index: Schema.Number },
  PickedRow: { index: Schema.NullOr(Schema.Number) },
  PressedEscape: {},
  PressedTabStep: { step: Schema.Literals([1, -1]) },
});
export const FluidCommandMenuEvents = UiSchema.TaggedEnum({
  /** A row was picked; the consumer runs its action, and closes a dialog. */
  Selected: { value: Schema.String },
  RequestedTab: { value: Schema.String },
  RequestedQuery: { query: Schema.String },
});

type Model = {
  readonly query: string;
  readonly active: number | null;
  readonly rows: string;
  readonly moves: number;
  readonly source: 'reset' | 'keyboard' | 'pointer';
};

/** The highlight the view draws and the keyboard starts from: the stored
 * index while the row set is unchanged, otherwise the first enabled row. */
const current = (model: Model, resolved: Resolved): number | null =>
  model.rows !== resolved.key
    ? firstEnabled(resolved.rows)
    : model.active !== null && model.active < resolved.rows.length
      ? model.active
      : null;

/** Pointer hovers on rows, reported by the visual runtime. */
export const CommandVisuals = Mount.makeStream(
  'CommandVisuals',
  { args: {} },
  (root: HTMLElement) =>
    Stream.callback<number>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => mountCommandMenu(root, (index) => Queue.offerUnsafe(queue, index))),
        (cleanup) => Effect.sync(cleanup),
      ),
    ),
);

/** Owns the query and the highlight. The field keeps focus and points at the
 * highlighted row through aria-activedescendant, as upstream. */
export const FluidCommandMenu = Html.component({
  name: 'FluidCommandMenu',
  props: FluidCommandMenuProps,
  model: Schema.Struct({
    query: Schema.String,
    active: Schema.NullOr(Schema.Number),
    /** The row set `active` indexes; a different set resets to the first row. */
    rows: Schema.String,
    /** Keyboard moves, counted so a move to the same row still scrolls. */
    moves: Schema.Number,
    source: Schema.Literals(['reset', 'keyboard', 'pointer']),
  }),
  message: FluidCommandMenuMessage,
  events: FluidCommandMenuEvents,
}).make({
  init: ({ props }) => ({
    query: props.initialQuery ?? '',
    active: null,
    rows: '\u0001',
    moves: 0,
    source: 'reset' as const,
  }),
  update: ($, message) => {
    const options = $.props as { items: readonly Item[] } & FluidCommandMenuProps;
    const resolved = resolve(options.query ?? $.model.query, options);
    const active = current($.model, resolved);
    const base = { rows: resolved.key, active };
    const requery = (query: string) => {
      if (options.query !== undefined)
        return $.emit(FluidCommandMenuEvents.RequestedQuery({ query }));
      const next = resolve(query, options);
      return $.evolve({
        query,
        rows: next.key,
        active: current({ ...$.model, query }, next),
        source: (source) => (next.key === $.model.rows ? source : 'reset'),
      });
    };
    return FluidCommandMenuMessage.match(message, {
      UpdatedQuery: ({ query }) => requery(query),
      PressedMove: ({ to }) =>
        $.evolve({
          ...base,
          active: step(resolved.rows, active, to),
          moves: (n) => n + 1,
          source: 'keyboard',
        }),
      HoveredRow: ({ index }) => {
        const row = resolved.rows[index];
        if (!row || row.disabled || (index === active && $.model.source === 'pointer'))
          return $.evolve(base);
        return $.evolve({ ...base, active: index, source: 'pointer' });
      },
      PickedRow: ({ index }) => {
        const row = resolved.rows[index ?? active ?? -1];
        return !row || row.disabled
          ? $.evolve(base)
          : $.evolve(base).emit(FluidCommandMenuEvents.Selected({ value: row.value }));
      },
      PressedEscape: () => requery(''),
      PressedTabStep: ({ step: by }) => {
        const tabs = $.props.tabs;
        if (!tabs || tabs.items.length === 0) return $.evolve(base);
        const count = tabs.items.length;
        const index = Math.max(
          0,
          tabs.items.findIndex((tab) => tab.value === tabs.value),
        );
        return $.evolve(base).emit(
          FluidCommandMenuEvents.RequestedTab({
            value: tabs.items[(index + by + count) % count]!.value,
          }),
        );
      },
    });
  },
  parts: (p, model) => {
    const props = p.props;
    const query = props.query ?? model.query;
    const resolved = resolve(query, props);
    const active = current(model, resolved);
    const listId = p.id('list');
    const rowId = (index: number) => `${listId}-${index}`;
    const message = FluidCommandMenuMessage;
    return {
      query,
      moves: model.moves,
      source: model.source,
      resolved,
      active,
      listId,
      rowId,
      inputId: p.id('input'),
      root: p.part('div', (b) =>
        b.onMount(CommandVisuals({}).pipe(Mount.map((index) => message.HoveredRow({ index })))),
      ),
      field: p.part('input', (b) =>
        b
          .value(query)
          .attr('aria-activedescendant', active === null ? undefined : rowId(active))
          .on('input', ({ value }) => message.UpdatedQuery({ query: value }))
          .on(
            'keydown',
            ({ key, shift, alt, meta, ctrl }) => {
              const plain = !shift && !alt && !meta && !ctrl;
              switch (key) {
                case 'ArrowLeft':
                case 'ArrowRight':
                  // With tabs ← and → switch them; modified presses keep their
                  // editing meaning (Shift+Arrow extends the selection).
                  return props.tabs && props.tabs.items.length > 0 && plain
                    ? message.PressedTabStep({ step: key === 'ArrowRight' ? 1 : -1 })
                    : undefined;
                case 'ArrowDown':
                  return message.PressedMove({ to: 'next' });
                case 'ArrowUp':
                  return message.PressedMove({ to: 'previous' });
                case 'Home':
                  return query === '' ? message.PressedMove({ to: 'first' }) : undefined;
                case 'End':
                  return query === '' ? message.PressedMove({ to: 'last' }) : undefined;
                case 'Enter':
                  return message.PickedRow({ index: null });
                case 'Escape':
                  return props.inDialog || query === '' ? undefined : message.PressedEscape();
                default:
                  return undefined;
              }
            },
            { preventDefault: true },
          ),
      ),
      row: p.part('div', (b, index: number) => b.on('click', message.PickedRow({ index }))),
    };
  },
});

type CommandParts = Component.Headless.Parts<typeof FluidCommandMenu>;

export interface Hint {
  readonly label: string;
  /** A combo, or a list of separate caps. */
  readonly keys: string | readonly string[];
}

export interface CommandMenuOptions<Msg> {
  readonly key?: string;
  readonly props: FluidCommandMenuProps;
  readonly onSelect: (value: string) => Msg;
  readonly onTabChange?: (value: string) => Msg;
  readonly onQueryChange?: (query: string) => Msg;
  readonly size?: 'default' | 'compact';
  readonly radius?: 'rounded' | 'pill' | 'sharp';
  readonly icons?: string;
  readonly placeholder?: string;
  /** Leading glyph; `null` hides it. Defaults to the search icon. */
  readonly icon?: View.Content<Msg> | null;
  /** Draw ⌘ and ⌥ (true) or Ctrl and Alt. Defaults to true. */
  readonly mac?: boolean;
  readonly itemIcon?: (item: CommandItem) => View.Content<Msg> | undefined;
  readonly tabIcon?: (value: string) => View.Content<Msg> | undefined;
  /** A compact control bar under the field. */
  readonly filters?: View.Children<Msg, Scope.Scope>;
  /** The trailing edge of the tab row. */
  readonly tabsTrailing?: View.Children<Msg, Scope.Scope>;
  /** Shown in place of the rows when nothing matches. */
  readonly empty?: View.Content<Msg> | string;
  /** Footer hints. `true` uses the defaults; omit for no footer. */
  readonly footer?: true | { readonly hints: readonly Hint[] };
  /** Replaces a row's label area; its icon, caps, highlight and events stay the menu's. */
  readonly renderItem?: (item: CommandItem, index: number, active: boolean) => View.Content<Msg>;
  readonly className?: string;
}

const caps = (keys: string | readonly string[], mac: boolean) =>
  (typeof keys === 'string' ? [keys] : keys).flatMap((key) => formatShortcut(key, mac));

/** Key caps for a shortcut, formatted for the platform. */
export function Shortcut<Msg>(
  h: Html.H<Msg>,
  keys: string | readonly string[],
  props: {
    readonly mac?: boolean;
    readonly size?: 'default' | 'compact';
    readonly inline?: boolean;
  },
) {
  return KeyCaps(h, {
    keys: caps(keys, props.mac ?? true),
    className: commandStyle.shortcut,
  }).attrs({
    'data-slot': 'command-menu-shortcut',
    'data-size': props.size ?? 'default',
    'data-inline': props.inline ? '' : undefined,
  });
}

function layout<Msg>(h: Html.H<Msg>, menu: CommandParts, options: CommandMenuOptions<Msg>) {
  const { props } = options;
  const size = options.size ?? 'default';
  const mac = options.mac ?? true;
  const { resolved, active } = menu;
  const searchIcon =
    options.icon === undefined
      ? Icon<Msg>('search', options.icons).attr('data-library', options.icons ?? 'Untitled UI')
      : options.icon;
  const input = h.div
    .class(commandStyle.input(size))
    .attr('data-slot', 'command-menu-input')
    .children(
      searchIcon
        ? h.span
            .attr('data-slot', 'command-menu-input-icon')
            .class(commandStyle.inputIcon(size))
            .attr('aria-hidden', 'true')
            .children(searchIcon)
        : null,
      menu.field(
        h.input
          .id(menu.inputId)
          .class(commandStyle.field(size))
          .attrs({
            type: 'text',
            role: 'combobox',
            'aria-expanded': 'true',
            'aria-controls': menu.listId,
            'aria-autocomplete': 'list',
            autocomplete: 'off',
            autocorrect: 'off',
            spellcheck: 'false',
            placeholder: options.placeholder ?? 'Type a command or search…',
          }),
      ),
    );
  const tabs = props.tabs
    ? h.div
        .class(commandStyle.tabs(size))
        .attr('data-slot', 'command-menu-tabs')
        .children(
          h.div
            .class(commandStyle.tabsList)
            .attr('data-command-keep-focus', '')
            .children(
              Tabs(h, {
                label: 'Filter results',
                value: props.tabs.value,
                size: 'compact',
                radius: options.radius,
                items: props.tabs.items.map((tab) => ({
                  value: tab.value,
                  label: tab.label,
                  icon: options.tabIcon?.(tab.value),
                })),
                onSelect: (value) => options.onTabChange?.(value) as Msg,
              }),
            ),
          options.tabsTrailing
            ? h.div.class(commandStyle.tabsTrailing).children(options.tabsTrailing)
            : null,
        )
    : null;
  const filters = options.filters
    ? h.div
        .class(commandStyle.filters(size))
        .attr('data-slot', 'command-menu-filters')
        .children(options.filters)
    : null;
  const row = (item: CommandItem, index: number) => {
    const isActive = index === active;
    return menu
      .row(
        h.div
          .key(item.value)
          .id(menu.rowId(index))
          .class(commandStyle.item(size, options.radius, isActive, item))
          .attrs({
            role: 'option',
            'aria-selected': `${isActive}`,
            'aria-disabled': item.disabled ? 'true' : undefined,
            'data-fluid-hover-index': String(index),
            'data-value': item.value,
            'data-slot': 'command-menu-item',
            'data-active': isActive ? '' : undefined,
            'data-destructive': item.destructive ? '' : undefined,
          }),
        index,
      )
      .children(
        options.itemIcon?.(item)
          ? h.span
              .attr('data-slot', 'command-menu-item-icon')
              .class(`${commandStyle.itemIcon(size)} ${weightClass.commandIcon}`)
              .attr('aria-hidden', 'true')
              .children(options.itemIcon(item)!)
          : null,
        options.renderItem
          ? options.renderItem(item, index, isActive)
          : h.span
              .attr('data-slot', 'command-menu-item-text')
              .class(commandStyle.itemText)
              .children(
                h.span
                  .attr('data-slot', 'command-menu-item-label')
                  .class(commandStyle.itemLabel)
                  .children(item.label),
                item.description
                  ? h.span
                      .attr('data-slot', 'command-menu-item-description')
                      .class(commandStyle.itemDescription)
                      .children(item.description)
                  : null,
              ),
        item.shortcut ? Shortcut(h, item.shortcut, { mac, size }) : null,
      );
  };
  const empty = resolved.rows.length === 0;
  const scroll = ScrollAreaDecoration(h, {
    className: commandStyle.scroll,
    viewportClassName: commandStyle.viewport,
    viewportFocusable: false,
  });
  const list = scroll.root.children(
    scroll.viewport.children(
      h.div
        .class(scrollContent)
        .attr('data-slot', 'scroll-area-content')
        .children(
          h.div
            .id(menu.listId)
            .class(commandStyle.list)
            .attrs({
              role: 'listbox',
              tabindex: '-1',
              'data-slot': 'command-menu-list',
              'data-empty': empty ? '' : undefined,
            })
            .children(
              empty && options.empty !== undefined
                ? h.div
                    .class(commandStyle.empty(size))
                    .attrs({
                      role: 'status',
                      'aria-live': 'polite',
                      'data-slot': 'command-menu-empty',
                    })
                    .children(options.empty)
                : null,
              resolved.sections.map((section, sectionIndex) => {
                // Ids from the section's position: a heading with a space would
                // split aria-labelledby into ids that exist nowhere.
                const headingId = section.heading
                  ? `${menu.listId}-group-${sectionIndex}`
                  : undefined;
                return h.div
                  .key(section.id)
                  .class(commandStyle.group)
                  .attrs({ role: 'group', 'aria-labelledby': headingId })
                  .children(
                    section.heading
                      ? h.div
                          .id(headingId!)
                          .class(commandStyle.heading(size))
                          .attr('role', 'presentation')
                          .children(section.heading)
                      : null,
                    section.items.map((item, i) => row(item as CommandItem, section.start + i)),
                  );
              }),
            ),
        ),
    ),
    ...scroll.tracks,
  );
  const activeRow = active === null ? undefined : resolved.rows[active];
  const footer = options.footer
    ? h.div
        .class(commandStyle.footer(size))
        .attr('data-slot', 'command-menu-footer')
        .children(
          (options.footer === true
            ? [
                { label: 'Select', keys: ['up', 'down'] },
                ...(props.tabs ? [{ label: 'Tabs', keys: ['left', 'right'] }] : []),
                ...(props.inDialog ? [{ label: 'Close', keys: 'esc' }] : []),
              ]
            : options.footer.hints
          ).map((hint) =>
            h.span
              .key(hint.label)
              .class(commandStyle.hint)
              .children(h.span(hint.label), Shortcut(h, hint.keys, { mac, size, inline: true })),
          ),
          options.footer === true && activeRow
            ? h.span
                .class(commandStyle.footerAction)
                .attr('data-slot', 'command-menu-footer-action')
                .children(
                  h.span
                    .attr('data-slot', 'command-menu-footer-action-label')
                    .class(commandStyle.footerActionLabel)
                    .children(activeRow.action ?? activeRow.label),
                  Shortcut(h, 'enter', { mac, size, inline: true }),
                )
            : null,
        )
    : null;
  return menu
    .root(
      h.div.class(commandStyle.menu(options.className)).attrs({
        'data-slot': 'command-menu',
        'data-size': size,
        'data-radius': options.radius ?? 'rounded',
        'data-active-source': menu.source,
        'data-moves': String(menu.moves),
        'data-rows': String(resolved.rows.length),
        // The row key holds NUL separators; JSON keeps it representable.
        'data-rows-key': JSON.stringify(resolved.key),
      }),
    )
    .children(
      h.div
        .attr('data-slot', 'command-menu-frame')
        .class(commandStyle.frame)
        .children(
          h.div
            .attr('data-slot', 'command-menu-column')
            .class(commandStyle.column)
            .children(input, tabs, filters, list, footer),
        ),
    );
}

/** A search field over a list of actions: type to filter, arrows to move the
 * highlight, Enter to run. The consumer owns the items and any tab value. */
export function CommandMenu<Msg>(h: Html.H<Msg>, options: CommandMenuOptions<Msg>) {
  return FluidCommandMenu(h, {
    key: options.key,
    props: options.props,
    onEmit: {
      Selected: ({ value }) => options.onSelect(value),
      RequestedTab: ({ value }) => options.onTabChange?.(value),
      RequestedQuery: ({ query }) => options.onQueryChange?.(query),
    },
    view: (menu) => layout(h, menu, options),
  });
}
