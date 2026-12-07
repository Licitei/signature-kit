import { Command, Mount, UiSchema, type View } from '@effect/ui';
import { Html } from '@effect/ui/html';
import type { ButtonElement } from '@effect/ui-kit';
import { Effect, Queue, Schema, Stream, type Scope } from 'effect';
import { Dropdown, DropdownItem } from '../dropdown';
import { Icon } from '../icons';
import type { IconName } from '../icons/catalog';
import { Tooltip } from '../tooltip';
import {
  collapseCount,
  mountBreadcrumb,
  type BreadcrumbLayoutEvent,
} from './behaviour';
import * as classes from './classes';

export { collapseCount };

export const BreadcrumbItem = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  /** The checked sibling in a menu step. */
  selected: Schema.optional(Schema.String),
  href: Schema.optional(Schema.String),
  icon: Schema.optional(Schema.String),
  iconLibrary: Schema.optional(Schema.String),
  /** Keep a name for an icon-only home link. */
  iconOnly: Schema.optional(Schema.Boolean),
  /** Sibling destinations. A menu step uses a native button. */
  items: Schema.optional(Schema.Array(DropdownItem)),
});
export type BreadcrumbItem = typeof BreadcrumbItem.Type;

export const BreadcrumbProps = Schema.Struct({
  items: Schema.Array(BreadcrumbItem),
  label: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Literals(['default', 'compact'])),
  radius: Schema.optional(Schema.Literals(['rounded', 'pill', 'sharp'])),
  icons: Schema.optional(Schema.String),
  /** Overflow hides middle steps as space runs out. A number fixes the count. */
  collapse: Schema.optional(Schema.Union([Schema.Literal('overflow'), Schema.Number])),
  reveal: Schema.optional(Schema.Literals(['menu', 'expand'])),
  openOnHover: Schema.optional(Schema.Boolean),
  /** Uses the icon library's chevron when omitted. Null removes separators. */
  separator: Schema.optional(
    Schema.NullOr(
      Schema.Union([
        Schema.String,
        Schema.declare(
          (value): value is View.Content<never> => typeof value === 'object' && value !== null,
        ),
      ]),
    ),
  ),
  className: Schema.optional(Schema.String),
});
export type BreadcrumbProps = typeof BreadcrumbProps.Type;

const BreadcrumbMessage = UiSchema.TaggedEnum({
  Measured: {
    widths: Schema.Array(Schema.Number),
    available: Schema.Number,
    ellipsis: Schema.Number,
  },
  MeasuredLabel: { key: Schema.String, cut: Schema.Boolean },
  ClickedExpand: {},
  PickedStep: { value: Schema.String },
  EnteredLink: { key: Schema.String },
  OpenedStepMenu: { key: Schema.String },
  ClosedStepMenu: { key: Schema.String },
  LeftLink: {},
  CompletedWaitBeforeTip: { key: Schema.String },
});
type BreadcrumbMessage = typeof BreadcrumbMessage.Type;
/** A link step's tooltip waits as long as a trigger's would before showing. */
const WaitBeforeTip = Command.make(
  'WaitBeforeTip',
  { args: { key: Schema.String }, mode: 'switch' },
  ({ key }) =>
    Effect.sleep('200 millis').pipe(Effect.as(BreadcrumbMessage.CompletedWaitBeforeTip({ key }))),
);

export const BreadcrumbEvents = UiSchema.TaggedEnum({
  Picked: { value: Schema.String },
  /** The hidden steps expanded in place. */
  Expanded: {},
});

/** Step widths for overflow collapse, cut labels, and the hover fill. */
export const MeasureBreadcrumb = Mount.makeStream(
  'MeasureBreadcrumb',
  { args: {} },
  (root: HTMLElement) =>
    Stream.callback<BreadcrumbLayoutEvent>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => mountBreadcrumb(root, (event) => Queue.offerUnsafe(queue, event))),
        (cleanup) => Effect.sync(cleanup),
      ),
    ),
);
const layoutMessage = (event: BreadcrumbLayoutEvent): BreadcrumbMessage =>
  event._tag === 'Measured'
    ? BreadcrumbMessage.Measured({
        widths: event.widths,
        available: event.available,
        ellipsis: event.ellipsis,
      })
    : BreadcrumbMessage.MeasuredLabel({ key: event.key, cut: event.cut });

/** A step's class, marker and label spans, for a framework link or another
 * component's trigger: put it on exactly one native element. */
export function CrumbDecoration<
  Msg,
  B extends ButtonElement<Msg> | Html.H<Msg>['a'] | Html.H<Msg>['span'],
>(element: B, options: classes.Look & { readonly slot?: string }): B {
  return element
    .class(classes.target(options))
    .style({ fontVariationSettings: classes.normal })
    .attr('data-slot', options.slot ?? 'breadcrumb-link')
    .attr('data-breadcrumb-target', '') as B;
}

/** A navigation trail that collapses middle steps into a menu, or an
 * expand button, as space runs out. Menu steps list their siblings. */
export const Breadcrumb = Html.component({
  name: 'Breadcrumb',
  props: BreadcrumbProps,
  model: Schema.Struct({
    expanded: Schema.Boolean,
    hidden: Schema.Number,
    cuts: Schema.Record(Schema.String, Schema.Boolean),
    /** The link step under the pointer or focus, and the one whose tooltip shows. */
    pointing: Schema.NullOr(Schema.String),
    tip: Schema.NullOr(Schema.String),
    /** The step whose menu is open: its tooltip stays closed meanwhile. */
    menuOpen: Schema.NullOr(Schema.String),
  }),
  message: BreadcrumbMessage,
  events: BreadcrumbEvents,
}).make({
  init: () => ({ expanded: false, hidden: 0, cuts: {}, pointing: null, tip: null, menuOpen: null }),
  update: ($, message) =>
    BreadcrumbMessage.match(message, {
      Measured: ({ widths, available, ellipsis }) => {
        const hidden = collapseCount(widths, available, ellipsis);
        return hidden === $.model.hidden ? $.model : $.evolve({ hidden });
      },
      MeasuredLabel: ({ key, cut }) =>
        !!$.model.cuts[key] === cut ? $.model : $.evolve({ cuts: { ...$.model.cuts, [key]: cut } }),
      ClickedExpand: () => $.evolve({ expanded: true }).emit(BreadcrumbEvents.Expanded()),
      PickedStep: ({ value }) => $.emit(BreadcrumbEvents.Picked({ value })),
      EnteredLink: ({ key }) =>
        $.model.pointing === key
          ? $.model
          : $.evolve({ pointing: key }).run(WaitBeforeTip.make({ key })),
      LeftLink: () => $.evolve({ pointing: null, tip: null }),
      OpenedStepMenu: ({ key }) => $.evolve({ menuOpen: key }),
      ClosedStepMenu: ({ key }) =>
        $.model.menuOpen === key ? $.evolve({ menuOpen: null }) : $.model,
      CompletedWaitBeforeTip: ({ key }) =>
        $.model.pointing === key ? $.evolve({ tip: key }) : $.model,
    }),
  view: (h, model) => {
    const props = h.props;
    type Msg = BreadcrumbMessage;
    const M = BreadcrumbMessage;
    const maxHidden = Math.max(0, props.items.length - 3);
    const hidden = model.expanded
      ? 0
      : Math.min(
          maxHidden,
          props.collapse === 'overflow' ? model.hidden : Math.max(0, props.collapse ?? 0),
        );
    const icon = (name: string, library = props.icons) =>
      Icon<Msg>(name as IconName, library, { className: classes.iconStroke(library) });
    const defaultSeparator = props.separator === undefined;
    const separator = () =>
      props.separator === null
        ? null
        : h.span
            .key('separator')
            .class(classes.separator(props, defaultSeparator))
            .attr('data-slot', 'breadcrumb-separator')
            .attrs({ 'aria-hidden': 'true', 'data-default': String(defaultSeparator) })
            .children(props.separator ?? icon('chevron-right'));
    const crumb = (
      item: BreadcrumbItem,
      key: string,
      current: boolean,
      menuItems = item.items,
      more = false,
    ) => {
      const children = [
        more
          ? h.span
              .attr('data-slot', 'breadcrumb-ellipsis')
              .attr('role', 'presentation')
              .class(classes.ellipsis)
              .children(icon('more-horizontal'), h.span.class('sr-only').children('More'))
          : item.icon
            ? icon(item.icon, item.iconLibrary)
            : null,
        more || item.iconOnly
          ? null
          : h.span.class(classes.label).attr('data-slot', 'breadcrumb-label').children(item.label),
        current ? null : separator(),
      ];
      const decorate = <B extends ButtonElement<Msg> | Html.H<Msg>['a'] | Html.H<Msg>['span']>(
        element: B,
      ) =>
        CrumbDecoration<Msg, B>(element, {
          current,
          size: props.size,
          radius: props.radius,
          slot: current
            ? 'breadcrumb-page'
            : menuItems || more || !item.href
              ? 'breadcrumb-button'
              : 'breadcrumb-link',
        })
          .attr('data-breadcrumb-key', key)
          .attr('aria-label', more || item.iconOnly ? item.label : undefined) as B;
      const tipContent = more ? `${menuItems?.length ?? 0} hidden steps` : item.label;
      const tipProps = {
        content: tipContent,
        forceOpen: (more || model.cuts[key]) && model.menuOpen !== key ? undefined : false,
        side: 'bottom' as const,
        radius: props.radius,
      };
      const plain = (more && (props.openOnHover || props.reveal === 'expand')) || item.iconOnly;
      // The kit tooltip's trigger must be a button, so a link or the current
      // page opens its own tooltip: on hover or focus, after the usual delay,
      // while its label is cut.
      const anchoredTip = <
        B extends
          | Html.Element<Msg, never, Html.EventsOf<'span'>, HTMLSpanElement, 'span'>
          | Html.Element<Msg, never, Html.EventsOf<'a'>, HTMLAnchorElement, 'a'>,
      >(
        element: B,
      ) => {
        const id = h.id('step', key);
        return Tooltip(h, {
          key: `tip-${key}`,
          props: {
            ...tipProps,
            anchor: id,
            forceOpen: model.cuts[key] === true && model.tip === key,
          },
          anchored: element
            .id(id)
            .on('pointerenter', (event) =>
              event.pointerType !== 'touch' ? M.EnteredLink({ key }) : undefined,
            )
            .on('pointerleave', (event) =>
              event.pointerType !== 'touch' ? M.LeftLink() : undefined,
            )
            .on('focus', M.EnteredLink({ key }))
            .on('blur', M.LeftLink())
            .children(children),
        });
      };
      if (current)
        return anchoredTip(
          decorate(h.span).attrs({ role: 'link', 'aria-current': 'page', 'aria-disabled': 'true' }),
        );
      if (more && props.reveal === 'expand')
        return decorate(h.button)
          .attr('type', 'button')
          .on('click', M.ClickedExpand())
          .children(children);
      if (menuItems) {
        const menu = Dropdown(h, {
          key: `menu-${key}`,
          props: {
            label: item.label,
            items: menuItems,
            size: props.size,
            radius: props.radius,
            placement: 'bottom-start',
            anchorGap: 4,
            checkmarks: item.selected !== undefined,
            openOnHover: props.openOnHover,
            ...(item.selected !== undefined
              ? { selection: { mode: 'single' as const, value: item.selected } }
              : {}),
          },
          icons: props.icons,
          rootClassName: 'contents',
          onPick: (value) => M.PickedStep({ value }),
          onOpened: () => M.OpenedStepMenu({ key }),
          onClosed: () => M.ClosedStepMenu({ key }),
          trigger: (element) =>
            plain
              ? decorate(element).children(children)
              : h.span
                  .class('inline-flex min-w-0')
                  .attr('data-slot', 'breadcrumb-tip-trigger')
                  .children(
                    Tooltip(h, {
                      key: `tip-${key}`,
                      props: tipProps,
                      element,
                      trigger: (button) => decorate(button).children(children),
                    }),
                  ),
        });
        return menu;
      }
      const link = decorate(h.a).attr('href', item.href ?? '#');
      return plain ? link.children(children) : anchoredTip(link);
    };
    const steps: View.Content<Msg, Scope.Scope>[] = [];
    props.items.forEach((item, index) => {
      if (index > 0 && index <= hidden) return;
      if (index === 1 + hidden && hidden > 0) {
        const menuItems = props.items
          .slice(1, hidden + 1)
          .map((step) => ({ value: step.value, label: step.label }));
        steps.push(
          h.li
            .key('more')
            .class(classes.item)
            .attr('data-slot', 'breadcrumb-item')
            .attr('data-index', 'more')
            .children(
              crumb(
                {
                  value: 'more',
                  label:
                    props.reveal === 'expand' ? 'Show full path' : `Show ${hidden} hidden steps`,
                },
                'more',
                false,
                menuItems,
                true,
              ),
            ),
        );
      }
      steps.push(
        h.li
          .key(item.value)
          .class(classes.item)
          .attr('data-slot', 'breadcrumb-item')
          .attr('data-index', String(index))
          .children(crumb(item, item.value, index === props.items.length - 1)),
      );
    });
    return h.nav
      .class(classes.root(props))
      .attr('data-slot', 'breadcrumb')
      .attrs({
        'aria-label': props.label ?? 'Breadcrumb',
        'data-size': props.size ?? 'default',
        'data-radius': props.radius ?? 'rounded',
        'data-count': String(props.items.length),
      })
      .onMount(MeasureBreadcrumb({}).pipe(Mount.map(layoutMessage)))
      .children(
        h.ol.class(classes.list(props)).attr('data-slot', 'breadcrumb-list').children(steps),
      );
  },
});
