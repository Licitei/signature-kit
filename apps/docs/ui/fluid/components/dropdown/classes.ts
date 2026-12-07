import { cn } from '../../lib/utils';
import * as popup from '../popup/classes';
export const triggerContent = 'contents rounded-[inherit] gap-[inherit]';
export const panel = (name?: string) =>
  cn(popup.panel, 'relative flex flex-col w-72 max-w-full select-none min-w-0 z-auto', name);
export const panelViewport = cn(
  popup.viewport,
  'flex flex-col gap-0.5 max-h-none [&_[data-popup-row]]:text-left',
);
export const menu = (sub = false, className?: string) =>
  cn(
    popup.panel,
    'flex flex-col',
    sub ? 'w-56 min-w-0' : 'w-72 min-w-[var(--button-width,0px)]',
    'max-w-full max-h-[min(480px,var(--available-height,calc(100vh_-_16px)))] overflow-hidden select-none outline-none',
    'data-[menu-pinned]:max-h-[min(480px,calc(100vh_-_16px))] data-[surface-level=4]:bg-surface-4 data-[surface-level=5]:bg-surface-5 data-[surface-level=6]:bg-surface-6 data-[surface-level=7]:bg-surface-7 data-[surface-level=8]:bg-surface-8',
    'data-[search-space]:[&>[data-popup-viewport]]:flex data-[search-space]:[&>[data-popup-viewport]]:flex-col data-[search-space]:[&_[role=group]]:shrink-0 data-[search-space]:[&_[role=separator]]:shrink-0',
    className,
  );
export const search =
  'group/search sticky top-0 z-20 -mx-1 -mt-1 mb-1 box-content flex shrink-0 items-center border-b border-border/60 py-1 bg-surface-3 h-9 gap-2 px-3 group-data-[size=compact]/popup:h-7 group-data-[size=compact]/popup:gap-1 group-data-[size=compact]/popup:px-2.5 cursor-text [&>svg]:shrink-0 [&>svg]:text-muted-foreground [&>svg]:size-4 group-data-[size=compact]/popup:[&>svg]:size-3.5 focus-within:[&>svg]:text-foreground focus-within:[&>svg]:stroke-2';
export const input =
  'min-w-0 flex-1 rounded-none bg-transparent text-foreground placeholder:text-muted-foreground outline-none font-[inherit] text-[length:var(--fs-body,13px)] leading-6 group-data-[size=compact]/popup:text-[length:var(--fs-body-compact,12px)] group-data-[size=compact]/popup:leading-5';
export const empty =
  'my-auto px-2 py-6 text-center text-muted-foreground text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)] group-data-[size=compact]/popup:text-[length:var(--fs-body-compact,12px)] group-data-[size=compact]/popup:leading-[var(--lh-body-compact,18px)] flex items-center justify-center shrink-0 min-h-[var(--dropdown-empty-height,0px)]';
export const leadingRow = cn(
  popup.row,
  'grid grid-cols-[8px_max-content_8px_minmax(0,1fr)_8px] gap-0 p-0 group-data-[size=compact]/popup:grid-cols-[6px_max-content_4px_minmax(0,1fr)_6px] group-data-[size=compact]/popup:gap-0 group-data-[size=compact]/popup:px-0 [&>[data-popup-row-leading]]:col-start-2 [&>[data-popup-row-leading]]:row-start-1 [&>[data-popup-row-leading]]:z-1',
);
export const action =
  'grid grid-cols-subgrid col-span-full row-start-1 items-center w-full h-full min-w-0 p-0 border-0 rounded-[inherit] bg-transparent outline-none font-[inherit] text-inherit text-left cursor-[inherit] [&>[data-popup-row-content]]:col-start-4 [&>[data-popup-row-content]]:row-start-1 [&>[data-popup-row-content]]:flex [&>[data-popup-row-content]]:items-center [&>[data-popup-row-content]]:min-w-0 [&>[data-popup-row-content]]:gap-2 group-data-[size=compact]/popup:[&>[data-popup-row-content]]:gap-1';
