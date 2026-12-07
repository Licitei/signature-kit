import * as classes from './classes';
import type { View } from '@effect/ui';
import type { Html } from '@effect/ui/html';
import { domMount } from '../dom-mount';
import { Icon } from '../icons';
import { mountCardGroup } from './behaviour';
import { columns, dividers } from './layout';

export type Orientation = 'card' | 'inline';
export type Border = 'none' | 'outlined';
export interface ImageProps {
  readonly src: string;
  readonly alt?: string;
}
export interface CardProps<Msg> {
  readonly key?: string;
  /** Compound parts other than the prominent image. */
  readonly children: View.Children<Msg, never>;
  readonly image?: ImageProps;
  /** Small media outside the body in an inline card. */
  readonly leading?: View.Content<Msg> | null;
  readonly onClick?: Msg;
  readonly href?: string;
  readonly external?: boolean;
  readonly label?: string;
  readonly selected?: boolean;
  readonly disabled?: boolean;
  readonly dismissible?: boolean;
  readonly dismissOnHover?: boolean;
  readonly onDismiss?: Msg;
  readonly size?: 'default' | 'compact';
  readonly radius?: 'rounded' | 'pill' | 'sharp';
  readonly icons?: string;
  readonly border?: Border;
  /** Inline style on the card's root (the showcase's row height). */
  readonly style?: Readonly<Record<string, string>>;
}
export interface CardGroupProps<Msg> {
  readonly cards: readonly CardProps<Msg>[];
  readonly orientation?: Orientation;
  readonly columns?: number;
  readonly border?: Border;
  readonly separated?: boolean;
  readonly fluidHover?: boolean;
  readonly size?: 'default' | 'compact';
  readonly radius?: 'rounded' | 'pill' | 'sharp';
  readonly icons?: string;
}
interface GroupContext {
  readonly orientation: Orientation;
  readonly columns: number;
  readonly count: number;
  readonly selected: number;
  readonly index: number;
  readonly separated: boolean;
  readonly border: Border;
}

export const CardImage = <Msg>(h: Html.H<Msg>, props: ImageProps) =>
  h.img
    .class(classes.image)
    .attrs({ src: props.src, alt: props.alt ?? '', 'data-slot': 'card-image' });

function render<Msg>(h: Html.H<Msg>, props: CardProps<Msg>, group?: GroupContext) {
  const orientation = group?.orientation ?? 'card';
  const inlineImage = orientation === 'inline' && !!props.image;
  const clickable = !!props.href || props.onClick !== undefined;
  const edges = dividers(
    group?.index ?? 0,
    group?.count ?? 1,
    group?.columns ?? 1,
    -1,
    group?.selected ?? -1,
    !!group && !group.separated,
  );
  const overlay = (() => {
    if (!clickable || props.disabled) return null;
    const label = props.label;
    if (props.href) {
      const link = h.a
        .key('overlay')
        .attr('data-slot', 'card-overlay')
        .class(classes.overlay)
        .attrs({
          'aria-label': label,
          href: props.href,
          target: props.external ? '_blank' : undefined,
          rel: props.external ? 'noopener noreferrer' : undefined,
        });
      return props.onClick !== undefined ? link.on('click', props.onClick) : link;
    }
    const button = h.button
      .key('overlay')
      .attr('data-slot', 'card-overlay')
      .class(classes.overlay)
      .attrs({
        'aria-label': label,
        type: 'button',
        'aria-pressed': props.selected ? 'true' : undefined,
      });
    return props.onClick !== undefined ? button.on('click', props.onClick) : button;
  })();
  const rest = [...(props.leading ? [props.leading] : []), ...props.children];
  const root = h.div.key(props.key ?? String(group?.index ?? 'card'));
  return (props.style ? root.style(props.style) : root)
    .class(classes.root(props, group, clickable))
    .attrs({
      'data-slot': 'card',
      'data-card-index': String(group?.index ?? 0),
      'data-orientation': orientation,
      'data-clickable': String(clickable),
      'data-selected': String(!!props.selected),
      'data-size': props.size ?? 'default',
      'data-radius': props.radius ?? 'rounded',
      'data-grouped': String(!!group),
      'data-tile': String(!group || (group.separated && group.border === 'outlined')),
      'data-frame': String(
        group ? group.separated && group.border === 'outlined' : props.border === 'outlined',
      ),
      'data-image': String(!!props.image),
      'data-dismissible': String(!!props.dismissible),
      'data-dismiss-hover': String(props.dismissOnHover !== false),
      'data-divider-bottom': String(edges.bottom),
      'data-divider-right': String(edges.right),
      'aria-disabled': props.disabled ? 'true' : undefined,
    })
    .children(
      props.selected
        ? h.span
            .key('selected')
            .attr('data-slot', 'card-selected')
            .class(classes.selected(props.radius))
            .attr('aria-hidden', 'true')
        : null,
      h.span.key('divider-bottom').class(classes.dividerBottom).attr('aria-hidden', 'true'),
      h.span.key('divider-right').class(classes.dividerRight).attr('aria-hidden', 'true'),
      overlay,
      props.image ? CardImage(h, props.image).key('image') : null,
      inlineImage
        ? h.div
            .key('body')
            .class(classes.inlineImageBody(props.size === 'compact'))
            .children(rest)
        : rest,
      props.dismissible
        ? (() => {
            const dismiss = h.button
              .key('dismiss')
              .attr('data-slot', 'card-dismiss')
              .class(classes.dismiss(props))
              .attrs({ type: 'button', 'aria-label': 'Dismiss' });
            return (
              props.onDismiss !== undefined ? dismiss.on('click', props.onDismiss) : dismiss
            ).children(Icon<Msg>('x', props.icons));
          })()
        : null,
    );
}

export const Card = <Msg>(h: Html.H<Msg>, props: CardProps<Msg>) => render(h, props);

/** Hover and dividers that follow the selection across a card group. */
export const CardGroupBehaviour = domMount('CardGroupBehaviour', mountCardGroup);

export function CardGroup<Msg>(h: Html.H<Msg>, props: CardGroupProps<Msg>) {
  const width = columns(props.columns);
  const selected = props.cards.findIndex((card) => card.selected);
  return h.div
    .class(classes.group(props))
    .attrs({
      'data-slot': 'card-group',
      'data-orientation': props.orientation ?? 'card',
      'data-columns': String(width),
      'data-selected-index': String(selected),
      'data-border': props.border ?? 'none',
      'data-separated': String(!!props.separated),
      'data-fluid-hover': String(props.fluidHover !== false),
      'data-radius': props.radius ?? 'rounded',
    })
    .style({ gridTemplateColumns: `repeat(${width},minmax(0,1fr))` })
    .onMount(CardGroupBehaviour({}))
    .children(
      props.cards.map((card, index) =>
        render(
          h,
          {
            ...card,
            size: card.size ?? props.size,
            radius: card.radius ?? props.radius,
            icons: card.icons ?? props.icons,
          },
          {
            orientation: props.orientation ?? 'card',
            columns: width,
            count: props.cards.length,
            selected,
            index,
            separated: !!props.separated,
            border: props.border ?? 'none',
          },
        ),
      ),
    );
}

type Children<Msg> = View.Children<Msg, never>;
export const CardHeader = <Msg>(h: Html.H<Msg>, children: Children<Msg>) =>
  h.div.class(classes.header).attr('data-slot', 'card-header').children(children);
export const CardDescription = <Msg>(h: Html.H<Msg>, children: Children<Msg>) =>
  h.p.class(classes.description).attr('data-slot', 'card-description').children(children);
export const CardAction = <Msg>(h: Html.H<Msg>, children: Children<Msg>) =>
  h.div.class(classes.action).attr('data-slot', 'card-action').children(children);
export const CardContent = <Msg>(h: Html.H<Msg>, children: Children<Msg>) =>
  h.div.class(classes.content).attr('data-slot', 'card-content').children(children);
export const CardFooter = <Msg>(h: Html.H<Msg>, children: Children<Msg>) =>
  h.div.class(classes.footer).attr('data-slot', 'card-footer').children(children);
/** @deprecated The reference keeps this compatibility part but starts cards with a title. */
export const CardEyebrow = <Msg>(h: Html.H<Msg>, children: Children<Msg>) =>
  h.span.class(classes.eyebrow).attr('data-slot', 'card-eyebrow').children(children);

export function CardTitle<Msg>(h: Html.H<Msg>, children: Children<Msg>) {
  return h.span
    .class(classes.title)
    .attr('data-slot', 'card-title')
    .children(
      h.span.class(classes.titleReserve).attr('aria-hidden', 'true').children(children),
      h.span.class(classes.titleText).children(children),
    );
}

export interface MediaProps<Msg> {
  readonly logo?: string | readonly [string, string];
  readonly logoAlt?: string;
  readonly icon?: View.Content<Msg>;
  readonly size?: number;
}
export function CardMedia<Msg>(h: Html.H<Msg>, props: MediaProps<Msg>) {
  if (props.logo) {
    const logos = typeof props.logo === 'string' ? [props.logo] : props.logo;
    const size = props.size ?? 22;
    return h.span
      .class(classes.media)
      .attr('data-slot', 'card-media')
      .children(
        logos.map((src, index) =>
          h.span
            .key(src)
            .class(classes.logoPair)
            .children(
              index > 0 ? h.span.class(classes.logoConnector).attr('aria-hidden', 'true') : null,
              h.img
                .class(classes.logo)
                .attrs({ src, alt: props.logoAlt ?? '', width: String(size), height: String(size) })
                .style({ width: `${size}px`, height: `${size}px` }),
            ),
        ),
      );
  }
  return props.icon
    ? h.span
        .class(classes.mediaIcon)
        .attrs({ 'data-slot': 'card-media', 'aria-hidden': 'true' })
        .children(props.icon)
    : null;
}

export function CardFeature<Msg>(
  h: Html.H<Msg>,
  props: {
    readonly title: string;
    readonly description?: string;
    readonly icon?: View.Content<Msg>;
  },
) {
  return h.div
    .class(classes.feature)
    .attr('data-slot', 'card-feature')
    .children(
      props.icon
        ? h.span.class(classes.featureIcon).attr('aria-hidden', 'true').children(props.icon)
        : null,
      h.div
        .class(classes.featureCopy)
        .children(
          h.span.class(classes.featureTitle).children(props.title),
          props.description
            ? h.span.class(classes.featureDescription).children(props.description)
            : null,
        ),
    );
}

export type CardButtonVariant = 'primary' | 'secondary' | 'ghost' | 'link';
export interface CardButtonProps<Msg> {
  readonly children: Children<Msg>;
  readonly onClick?: Msg;
  readonly href?: string;
  readonly variant?: CardButtonVariant;
  readonly icon?: View.Content<Msg>;
  readonly iconPosition?: 'start' | 'end';
  readonly external?: boolean;
  readonly icons?: string;
  readonly disabled?: boolean;
}
export function CardButton<Msg>(h: Html.H<Msg>, props: CardButtonProps<Msg>) {
  const position = props.iconPosition ?? (props.external ? 'end' : 'start');
  const children = [
    position === 'start' ? (props.icon ?? null) : null,
    h.span.class(classes.buttonLabel).children(props.children),
    position === 'end' ? (props.icon ?? null) : null,
    props.external
      ? Icon<Msg>('arrow-right', props.icons)
          .attr('data-slot', 'card-external-icon')
          .class(classes.externalIcon)
          .attr('stroke-width', '1.5')
      : null,
  ];
  const variant = props.variant ?? 'ghost';
  if (props.href) {
    const link = h.a.class(classes.button(props.variant)).attrs({
      'data-variant': variant,
      href: props.href,
      target: props.external ? '_blank' : undefined,
      rel: props.external ? 'noopener noreferrer' : undefined,
    });
    return (props.onClick !== undefined ? link.on('click', props.onClick) : link).children(
      children,
    );
  }
  const button = h.button
    .class(classes.button(props.variant))
    .attrs({ type: 'button', 'data-variant': variant })
    .disabled(!!props.disabled);
  return (props.onClick !== undefined ? button.on('click', props.onClick) : button).children(
    children,
  );
}
