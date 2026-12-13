import { cn } from '../../lib/utils';
import { weightClass } from '../icons/classes';
type Look = {
  size?: 'default' | 'compact';
  radius?: 'pill' | 'sharp' | 'rounded';
  orientation?: 'vertical' | 'horizontal' | 'responsive';
  variant?: 'legend' | 'label';
};
const body = (p: Look) =>
  p.size === 'compact'
    ? 'text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)]'
    : 'text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]';
const caption = (p: Look) =>
  p.size === 'compact'
    ? 'text-[length:var(--fs-caption-compact,11px)] leading-[var(--lh-caption-compact,14px)]'
    : 'text-[length:var(--fs-caption,12px)] leading-[var(--lh-caption,16px)]';
const gap = (p: Look) => (p.size === 'compact' ? 'gap-1' : 'gap-2');
export const normal = "'wght' 400, 'opsz' 14";
export const semibold = "'wght' 550, 'opsz' 18";
const orientations = {
  vertical: 'flex-col gap-1',
  horizontal:
    'flex-row items-center has-[>[data-slot=field-content]]:items-start has-[>[data-slot=field-content]]:[&>[data-slot=checkbox]]:mt-0.5 has-[>[data-slot=field-content]]:[&>[data-slot=checkbox-control-root]>[data-slot=checkbox]]:mt-0.5',
  responsive:
    'flex-col gap-1 @md/field-group:flex-row @md/field-group:items-center @md/field-group:*:w-auto @md/field-group:has-[>[data-slot=field-content]]:items-start @md/field-group:has-[>[data-slot=field-content]]:[&>[data-slot=checkbox]]:mt-0.5 @md/field-group:has-[>[data-slot=field-content]]:[&>[data-slot=checkbox-control-root]>[data-slot=checkbox]]:mt-0.5',
};
export const root = (p: Look) =>
  cn(
    'group/field flex w-full',
    orientations[p.orientation ?? 'vertical'],
    p.orientation === 'horizontal' && gap(p),
    p.orientation === 'responsive' &&
      (p.size === 'compact' ? '@md/field-group:gap-1' : '@md/field-group:gap-2'),
  );
export const set = 'm-0 flex min-w-0 flex-col gap-3 border-0 p-0';
export const group = '@container/field-group flex w-full flex-col gap-3';
export const content = 'flex min-w-0 flex-1 flex-col gap-1';
export const title = (p: Look) => cn(body(p), 'text-foreground');
export const description = (p: Look) => cn(caption(p), 'text-pretty text-muted-foreground');
export const legend = (p: Look) =>
  cn(
    'mb-1 p-0',
    p.variant === 'label'
      ? cn(body(p), 'text-muted-foreground')
      : cn(
          p.size === 'compact'
            ? 'text-[length:var(--fs-subtitle-compact,13px)] leading-[var(--lh-subtitle-compact,18px)]'
            : 'text-[length:var(--fs-subtitle,14px)] leading-[var(--lh-subtitle,20px)]',
          'text-foreground',
        ),
  );
export const label = (p: Look) =>
  cn(
    'w-fit',
    body(p),
    'text-muted-foreground group-data-[orientation=horizontal]/field:text-foreground',
    'group-data-[invalid=true]/field:text-destructive',
    'has-[>[data-slot=field]]:block has-[>[data-slot=field]]:w-full has-[>[data-slot=field]]:border has-[>[data-slot=field]]:border-border',
    p.radius === 'pill'
      ? 'has-[>[data-slot=field]]:rounded-3xl'
      : p.radius === 'sharp'
        ? 'has-[>[data-slot=field]]:rounded-[1px]'
        : 'has-[>[data-slot=field]]:rounded-xl',
    p.size === 'compact' ? 'has-[>[data-slot=field]]:p-2.5' : 'has-[>[data-slot=field]]:p-3',
    'has-[>[data-slot=field]]:transition-[background-color,border-color] has-[>[data-slot=field]]:duration-80 has-[>[data-slot=field]]:hover:bg-hover',
    'has-[>[data-slot=field]]:hover:[&_[data-slot=checkbox]:not([data-disabled]):not(:disabled):not([aria-invalid=true])]:border-foreground/40',
    'has-[>[data-slot=field]]:has-focus-visible:ring-1 has-[>[data-slot=field]]:has-focus-visible:ring-[color:var(--focus-ring,#6B97FF)]',
    'has-[>[data-slot=field]]:[&_[data-slot=checkbox]:focus-visible]:ring-0',
  );
export const error = (p: Look) => cn('flex items-start text-destructive', gap(p), caption(p));
export const errorIcon = (p: Look) =>
  cn(
    'mt-px shrink-0',
    p.size === 'compact' ? '[&_svg]:size-3' : '[&_svg]:size-3.5',
    '[&_svg]:stroke-[1.75]',
    weightClass.regular,
  );
export const separator = 'relative flex h-5 items-center';
export const line = 'absolute inset-x-0 top-1/2 h-px bg-border';
export const separatorText = (p: Look) =>
  cn('relative mx-auto bg-background px-2 text-muted-foreground', caption(p));
