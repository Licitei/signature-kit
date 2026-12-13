import { cn } from '../../lib/utils';
export const root = (compact: boolean, position: string) =>
  cn(
    'group/slider relative min-w-0 text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)] text-muted-foreground data-disabled:opacity-50 data-disabled:pointer-events-none',
    compact
      ? cn(
          'flex flex-col gap-0 w-full select-none touch-none overflow-visible',
          position === 'left' || position === 'right'
            ? 'flex-row items-center gap-2 mb-2'
            : 'flex-col items-stretch',
          position === 'tooltip' && 'pt-4',
        )
      : 'flex w-full items-center gap-2 select-none touch-none',
  );
const normal = "[font-variation-settings:'wght'_400,'opsz'_14]";
const strong = "[font-variation-settings:'wght'_550,'opsz'_18]";
export const value = cn(
  'inline-grid shrink-0 text-[length:var(--fs-body,13px)] leading-none tabular-nums whitespace-nowrap transition-[font-variation-settings] duration-100 [&>span]:col-start-1 [&>span]:row-start-1',
  normal,
  "group-data-[hovering=true]/slider:[font-variation-settings:'wght'_550,'opsz'_18] group-data-dragging/slider:[font-variation-settings:'wght'_550,'opsz'_18]",
);
export const valueSizer = cn('col-start-1 row-start-1 invisible whitespace-nowrap', strong);
export const valueLabel = 'text-muted-foreground';
export const track =
  'group/track relative flex-1 min-w-0 h-8 cursor-ew-resize border border-border overflow-hidden outline-offset-2 rounded-lg group-data-[radius=pill]/slider:rounded-[20px] group-data-[radius=sharp]/slider:rounded-[1px] group-data-[engine=compact]/slider:h-9 group-data-[engine=compact]/slider:border-0 group-data-[engine=compact]/slider:rounded-none group-data-[engine=compact]/slider:overflow-visible group-data-[value-position=top]/slider:flex-auto group-data-[value-position=bottom]/slider:flex-auto group-data-[value-position=tooltip]/slider:flex-auto [--display-fraction:var(--slider-visual-fraction,var(--slider-fraction))] [--pip-fill:calc(var(--display-fraction)*100%+20px-20px*var(--display-fraction))] group-data-[at-min=true]/slider:[--pip-fill:0px] has-[:focus-visible]:outline-1 has-[:focus-visible]:outline-[color:var(--focus-ring,#6B97FF)] group-data-[engine=compact]/slider:has-[:focus-visible]:outline-none';
export const control = 'touch-none group-data-[engine=compact]/slider:px-2.5';
export const input =
  'absolute! top-0 size-5! opacity-0 outline-none pointer-events-none data-index:left-[var(--slider-thumb-position)] data-index:-translate-x-1/2 group-data-[engine=compact]/slider:data-index:translate-x-[calc(-1*var(--slider-thumb-position))]';
export const pill =
  'group/pill absolute top-[9px] inset-x-px h-[18px] border border-border overflow-hidden pointer-events-none rounded-full group-data-[radius=sharp]/slider:rounded-none';
export const fill =
  'absolute h-full bg-selected/50 dark:bg-accent/40 w-[calc(9px+var(--display-fraction)*(100%-16px))] group-data-[range=true]/slider:left-[calc(9px+var(--display-fraction)*(100%-16px))] group-data-[range=true]/slider:w-[calc((var(--slider-high-fraction)-var(--display-fraction))*(100%-16px))]';
export const rowFill =
  'absolute left-0 top-0 bottom-0 pointer-events-none z-[3] bg-active w-[calc(var(--display-fraction)*100%)] group-data-[engine=pips]/slider:w-[var(--pip-fill)]';
export const rowLabels =
  'absolute inset-0 flex items-center justify-between px-4 z-[4] pointer-events-none [&>span:last-child]:text-right [&>span:last-child]:tabular-nums group-hover/slider:text-foreground group-focus-within/slider:text-foreground';
export const rowMask =
  'absolute inset-0 flex items-center justify-between px-2 z-[2] pointer-events-none [&>span]:bg-background [&>span]:text-transparent [&>span]:px-2 [&>span]:tabular-nums';
export const handle =
  'absolute left-0 inset-y-2 w-0.5 rounded-full pointer-events-none z-[3] bg-foreground/25 group-hover/slider:inset-y-[7px] group-focus-within/slider:inset-y-[7px] group-hover/slider:bg-foreground/50 group-focus-within/slider:bg-foreground group-data-[engine=compact]/slider:top-2 group-data-[engine=compact]/slider:bottom-auto group-data-[engine=compact]/slider:size-5 group-data-[engine=compact]/slider:flex group-data-[engine=compact]/slider:items-center group-data-[engine=compact]/slider:justify-center group-data-[engine=compact]/slider:bg-transparent';
export const knob =
  'block size-4 bg-white shadow-[0_1px_2px_rgb(0_0_0/0.1)] rounded-full group-data-[radius=sharp]/slider:rounded-none group-has-[:focus-visible]/track:after:absolute group-has-[:focus-visible]/track:after:-inset-0.5 group-has-[:focus-visible]/track:after:border group-has-[:focus-visible]/track:after:border-[color:var(--focus-ring,#6B97FF)] group-has-[:focus-visible]/track:after:rounded-[inherit] group-data-[range=true]/slider:after:content-none group-has-[[data-slot=range-semantic-track]:first-child_:focus-visible]/track:in-[[data-thumb=\"0\"]]:after:content-[\'\'] group-has-[[data-slot=range-semantic-track]:nth-child(2)_:focus-visible]/track:in-[[data-thumb=\"1\"]]:after:content-[\'\']';
export const pips =
  'absolute inset-0 flex justify-between items-center px-3 pointer-events-none z-[1] [mask-image:linear-gradient(to_right,transparent_var(--pip-fill),black_calc(var(--pip-fill)+2px))] [&>span]:size-[5px] [&>span]:rounded-full [&>span]:bg-muted-foreground [&>span]:opacity-30 [&>[data-current=true]]:bg-foreground [&>[data-current=true]]:opacity-100';
export const stepDots =
  'absolute left-0 right-0 top-[9px] h-[18px] pointer-events-none [mask-image:linear-gradient(to_right,transparent_calc(10px+var(--display-fraction)*(100%-20px)),black_calc(12px+var(--display-fraction)*(100%-20px)))] group-data-[range=true]/slider:[mask-image:linear-gradient(to_right,black_calc(8px+var(--display-fraction)*(100%-20px)),transparent_calc(10px+var(--display-fraction)*(100%-20px)),transparent_calc(10px+var(--slider-high-fraction)*(100%-20px)),black_calc(12px+var(--slider-high-fraction)*(100%-20px)))] [&>span]:absolute [&>span]:left-[calc(10px+var(--dot-fraction)*(100%-20px))] [&>span]:top-1/2 [&>span]:size-1 [&>span]:rounded-full [&>span]:bg-muted-foreground [&>span]:opacity-30 [&>span]:-mt-0.5 [&>span]:-ml-0.5 group-hover/slider:[&>span]:size-[5px] group-hover/slider:[&>span]:-mt-[2.5px] group-hover/slider:[&>span]:-ml-[2.5px]';
export const editSlot = 'inline-flex w-[5ch] shrink-0';
export const editTrigger = 'cursor-text select-none';
export const edit =
  'w-full min-w-0 bg-transparent text-foreground border-0 border-b border-border p-0 outline-none text-center rounded-lg group-data-[radius=pill]/slider:rounded-[20px] group-data-[radius=sharp]/slider:rounded-[1px] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none pointer-coarse:text-[16px]';
export const hoverBar =
  'absolute inset-y-0 pointer-events-none z-[3] left-[var(--slider-hover-left,0px)] w-[var(--slider-hover-width,0px)] bg-accent/40 opacity-0 transition-opacity duration-150 group-[[data-hovering=true]:not([data-dragging])]/slider:opacity-100 group-[]/pill:left-[calc(var(--slider-hover-left,0px)-1px)] group-[]/pill:rounded-l-full group-data-[hover-direction=right]/slider:rounded-l-none group-data-[hover-direction=right]/slider:rounded-r-full group-data-[radius=sharp]/slider:rounded-none motion-reduce:transition-none';
const tooltip =
  'absolute -translate-x-1/2 pointer-events-none z-20 text-base leading-6 whitespace-nowrap text-background opacity-0 translate-y-1 transition-[opacity,translate] duration-[60ms] motion-reduce:transition-none';
export const hoverTooltip = cn(
  tooltip,
  'top-[var(--slider-tooltip-y,-20px)] left-[var(--slider-tooltip-x,0px)] group-[:not([data-engine=compact])]/slider:-mt-2.5 group-data-[hover-tooltip=true]/slider:opacity-100 group-data-[hover-tooltip=true]/slider:translate-y-0',
);
export const thumbTooltip = cn(
  tooltip,
  'left-2.5 -top-10 group-[[data-value-position=tooltip][data-hovering=true]]/slider:opacity-100 group-[[data-value-position=tooltip][data-dragging]]/slider:opacity-100 group-[[data-value-position=tooltip][data-hovering=true]]/slider:translate-y-0 group-[[data-value-position=tooltip][data-dragging]]/slider:translate-y-0',
);
export const tooltipBubble = cn(
  'text-[length:var(--fs-caption,12px)] leading-[var(--lh-caption,16px)] text-background tabular-nums whitespace-nowrap bg-foreground px-2 py-1 rounded-lg group-data-[radius=pill]/slider:rounded-[20px] group-data-[radius=sharp]/slider:rounded-[1px]',
  normal,
);
export const rangeSeparator = 'mx-1 text-muted-foreground';

export const rangeValuesContent = 'whitespace-nowrap [&_[data-slot=slider-value-sizer]]:hidden';
export const semanticTrack = 'absolute! inset-0 pointer-events-none';
