import { cn } from '../../lib/utils';
import { shapeClass } from '../shape';
type Look = {
  size?: string;
  radius?: string;
  disabled?: boolean;
  dismissible?: boolean;
  dismissOnHover?: boolean;
  image?: unknown;
  border?: string;
};
type Group = { separated?: boolean; border?: string; orientation?: string };
const container = (radius?: string) => shapeClass(radius, 'rounded-xl', 'rounded-3xl');
export const group = (props: Group & Look) =>
  cn(
    'relative grid',
    props.border === 'outlined' &&
      !props.separated &&
      `border border-border/60 overflow-hidden ${container(props.radius)}`,
    props.separated ? 'gap-2' : 'gap-0',
  );
export function root(props: Look, group: Group | undefined, clickable: boolean) {
  const isInline = group?.orientation === 'inline',
    inlineImage = isInline && !!props.image,
    compact = props.size === 'compact';
  const { disabled, dismissible } = props,
    dismissOnHover = props.dismissOnHover !== false;
  const tileShape = !group
    ? cn(
        container(props.radius),
        'overflow-hidden',
        props.border === 'outlined' && 'border border-border/60',
      )
    : group.separated && group.border === 'outlined'
      ? cn(container(props.radius), 'overflow-hidden border border-border/60')
      : '';
  return cn(
    'group/card relative z-10 min-w-0 min-h-[60px]',
    inlineImage
      ? cn('flex flex-row items-center', compact ? 'gap-2.5' : 'gap-3')
      : isInline
        ? cn('flex flex-row items-center', compact ? 'gap-2.5 pl-3' : 'gap-3 pl-4')
        : cn('flex flex-col', compact ? 'pb-3' : 'pb-4'),
    !group && clickable && !disabled && 'transition-colors duration-80 hover:bg-hover',
    dismissible &&
      isInline &&
      (dismissOnHover
        ? '[&:hover_[data-slot=card-header]]:pr-10 [&:focus-within_[data-slot=card-header]]:pr-10'
        : '[&_[data-slot=card-header]]:pr-10'),
    tileShape,
    disabled && 'opacity-50 pointer-events-none',
  );
}
export const overlay =
  'absolute inset-0 z-20 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[color:var(--focus-ring,#6B97FF)] rounded-[inherit]';
export const inlineImageBody = (compact: boolean) =>
  cn('flex min-w-0 flex-1 flex-col justify-center gap-2', compact ? 'py-2.5 pr-3' : 'py-3.5 pr-4');
export const selected = (radius?: string) =>
  cn('absolute inset-0 -z-10 bg-active pointer-events-none', container(radius));
export const dismiss = (props: Look) =>
  cn(
    'absolute right-2 top-2 z-30 flex h-7 w-7 items-center justify-center text-muted-foreground hover:text-foreground cursor-pointer outline-none transition-colors duration-80 focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]',
    props.image !== undefined ? 'bg-card/70 backdrop-blur-sm hover:bg-card' : 'hover:bg-hover',
    props.dismissOnHover !== false &&
      'pointer-events-none opacity-0 transition-opacity duration-80 group-hover/card:pointer-events-auto group-hover/card:opacity-100 group-focus-within/card:pointer-events-auto group-focus-within/card:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100',
    shapeClass(props.radius),
    props.size === 'compact' ? '[&_svg]:size-[13px]' : '[&_svg]:size-[15px]',
  );
export const dividerBottom =
  'absolute inset-x-0 bottom-0 h-px bg-border/60 pointer-events-none -z-10 hidden group-data-[divider-bottom=true]/card:block';
export const dividerRight =
  'absolute top-0 right-0 w-px bg-border/60 pointer-events-none -z-10 bottom-0 group-data-[divider-bottom=true]/card:bottom-px hidden group-data-[divider-right=true]/card:block';
// Compound parts may be assembled before the card chooses its size or orientation.
const subtitle =
  'text-[length:var(--fs-subtitle,14px)] leading-[var(--lh-subtitle,20px)] group-data-[size=compact]/card:text-[length:var(--fs-subtitle-compact,13px)] group-data-[size=compact]/card:leading-[var(--lh-subtitle-compact,18px)]';
const caption =
  'text-[length:var(--fs-caption,12px)] leading-[var(--lh-caption,16px)] group-data-[size=compact]/card:text-[length:var(--fs-caption-compact,11px)] group-data-[size=compact]/card:leading-[var(--lh-caption-compact,14px)]';
const shape =
  'rounded-lg group-data-[radius=pill]/card:rounded-[20px] group-data-[radius=sharp]/card:rounded-[1px]';
const bold = "[font-variation-settings:'wght'_550,'opsz'_18]";
const normal = "[font-variation-settings:'wght'_400,'opsz'_14]";
const stackedPadding =
  'group-data-[orientation=card]/card:px-4 group-data-[orientation=card]/card:pt-3 group-[[data-orientation=card][data-size=compact]]/card:px-3 group-[[data-orientation=card][data-size=compact]]/card:pt-2.5';
const trim = 'group-data-[orientation=inline]/card:[text-box:trim-both_cap_alphabetic]';
export const header =
  'grid auto-rows-min items-start gap-1 has-data-[slot=card-action]:grid-cols-[1fr_auto] group-data-[orientation=card]/card:px-4 group-data-[orientation=card]/card:pt-4 group-[[data-orientation=card][data-size=compact]]/card:px-3 group-[[data-orientation=card][data-size=compact]]/card:pt-3 group-data-[orientation=inline]/card:min-w-0 group-[[data-orientation=inline][data-image=false]]/card:flex-1 group-[[data-orientation=inline][data-image=false]]/card:py-3.5 group-[[data-orientation=inline][data-size=compact][data-image=false]]/card:py-2.5';
export const title = cn('inline-grid grid-cols-[minmax(0,1fr)]', subtitle);
export const titleReserve = cn(
  'col-start-1 row-start-1 invisible min-w-0 overflow-x-clip text-ellipsis',
  trim,
  bold,
);
export const titleText = cn(
  'col-start-1 row-start-1 min-w-0 overflow-x-clip text-ellipsis text-foreground transition-[font-variation-settings] duration-80',
  trim,
  normal,
  "group-data-[selected=true]/card:[font-variation-settings:'wght'_550,'opsz'_18]",
);
export const description = cn('text-muted-foreground', subtitle);
export const action =
  'relative z-30 col-start-2 row-span-2 row-start-1 self-start justify-self-end';
export const content = stackedPadding;
export const footer = cn(
  'relative z-30 flex items-center gap-1 flex-wrap group-[[data-orientation=inline][data-image=false]]/card:shrink-0 group-[[data-orientation=inline][data-image=false]]/card:ml-auto group-[[data-orientation=inline][data-image=false]]/card:pr-4 group-[[data-orientation=inline][data-size=compact][data-image=false]]/card:pr-3',
  stackedPadding,
);
export const image =
  'object-cover rounded-[2px] outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10 group-data-[orientation=inline]/card:size-40 group-data-[orientation=inline]/card:shrink-0 group-data-[orientation=card]/card:w-full group-data-[orientation=card]/card:aspect-[16/9]';
export const eyebrow = cn(caption, 'text-muted-foreground', bold);
export const media =
  'inline-flex items-center gap-1.5 shrink-0 group-data-[orientation=card]/card:mb-2';
export const mediaIcon = cn(
  'inline-flex items-center justify-center shrink-0 size-8 bg-hover [&_svg]:text-muted-foreground [&_svg]:size-[18px] group-data-[size=compact]/card:[&_svg]:size-4 group-data-[orientation=card]/card:mb-2',
  shape,
);
export const logoPair = 'inline-flex items-center gap-1.5';
export const logoConnector = 'w-2 h-px bg-border';
export const logo = cn(
  'object-contain outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10',
  shape,
);
export const feature = 'flex items-start gap-2 group-data-[size=compact]/card:gap-1';
export const featureIcon =
  'mt-0.5 shrink-0 text-muted-foreground [&_svg]:size-4 group-data-[size=compact]/card:[&_svg]:size-3.5';
export const featureCopy = 'flex flex-col gap-0.5 min-w-0';
export const featureTitle = cn(
  'text-foreground [text-box:trim-both_cap_alphabetic]',
  'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)] group-data-[size=compact]/card:text-[length:var(--fs-body-compact,12px)] group-data-[size=compact]/card:leading-[var(--lh-body-compact,18px)]',
  bold,
);
export const featureDescription = cn('text-muted-foreground', caption);
export const buttonLabel = '[text-box:trim-both_cap_alphabetic]';
export const externalIcon =
  'shrink-0 -rotate-45 transition-[stroke-width] duration-80 group-hover/action:stroke-[2]';
const variants = {
  primary: 'bg-foreground text-background hover:bg-foreground/90 active:bg-foreground/80',
  secondary: 'bg-accent text-foreground hover:bg-accent/80 active:bg-accent',
  ghost: 'text-muted-foreground hover:text-foreground hover:bg-hover active:bg-active',
  link: 'text-foreground underline-offset-4 hover:underline !px-0 !h-auto',
};
export const button = (variant: keyof typeof variants = 'ghost') =>
  cn(
    'group/action relative z-30 inline-flex items-center justify-center gap-1.5 h-7 px-2.5 cursor-pointer outline-none',
    caption,
    'transition-colors duration-80',
    'focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]',
    'disabled:opacity-50 disabled:pointer-events-none',
    shape,
    variants[variant],
    normal,
    '[&_svg]:size-3.5 group-data-[size=compact]/card:[&_svg]:size-3',
  );
