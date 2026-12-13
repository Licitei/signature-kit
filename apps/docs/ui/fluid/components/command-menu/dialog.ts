import * as commandStyle from './classes';
// The Effect UI counterpart of components/command-menu/dialog.ts: a command
// menu in a top-anchored dialog, with the hidden anchor the shortcut runtime
// reads to let an open palette answer its own combo. The caller owns whether
// it is open; each opening should pass a new `generation` so the menu starts
// clean, as Foldkit's content unmounted on close.
import { Mount } from '@effect/ui';
import type { Html } from '@effect/ui/html';
import { Schema, Stream } from 'effect';
import { Dialog } from '../dialog';
import { CommandMenu, type CommandMenuOptions } from './index';
import { shortcut } from './shortcut-runtime';

export interface CommandDialogOptions<Msg> extends Omit<CommandMenuOptions<Msg>, 'key'> {
  /** Names the shortcut anchor (`<id>-shortcut-anchor`), as Foldkit's id did. */
  readonly id: string;
  readonly open: boolean;
  readonly generation: number;
  readonly onRequestOpen: Msg;
  readonly onRequestClose: Msg;
  readonly title?: string;
  readonly description?: string;
}

export function CommandDialog<Msg>(h: Html.H<Msg>, options: CommandDialogOptions<Msg>) {
  const { id, open, generation, onRequestOpen, onRequestClose, title, description, ...menu } =
    options;
  return h.div
    .key(id)
    .class('contents')
    .children(
      h.span.id(`${id}-shortcut-anchor`).attrs({
        hidden: '',
        'data-command-menu-open': String(open),
      }),
      Dialog(h, {
        key: `${id}-dialog`,
        open,
        onRequestOpen,
        onRequestClose,
        title: title ?? 'Command menu',
        description: description ?? 'Search for a command to run.',
        hideTrigger: true,
        hideHeader: true,
        showCloseButton: false,
        width: 'lg',
        position: 'top',
        className: commandStyle.dialog,
        size: menu.size,
        radius: menu.radius,
        icons: menu.icons,
        content: () =>
          CommandMenu(h, {
            ...menu,
            key: `${id}-${generation}`,
            props: { ...menu.props, inDialog: true },
          }),
      }),
    );
}

/** A trigger combo as a mount on any element: emits each press the shortcut
 * runtime routes to this palette (`id`). With `scope`, it opens only while
 * focus is inside an element matching that selector; an open palette answers
 * from anywhere. */
export const CommandShortcut = Mount.makeStream(
  'CommandShortcut',
  { args: { combo: Schema.String, id: Schema.String, scope: Schema.String } },
  (_element: HTMLElement, { combo, id, scope }) =>
    shortcut(combo, {
      id,
      ...(scope ? { inScope: () => !!document.activeElement?.closest(scope) } : {}),
    }).pipe(Stream.map(() => undefined)),
);
