import { Component, Mount, type View } from '@effect/ui';
import { Effect, Schema } from 'effect';
import type { Html } from '@effect/ui/html';
import { Dialog as KitDialog, type ButtonElement } from '@effect/ui-kit';
import { Button, type Variant } from '../button';
import { Icon } from '../icons';
import * as styles from './classes';

type DialogParts = Parameters<Parameters<typeof KitDialog>[1]['view']>[0];

export interface DialogProps<Msg, R = never> {
  readonly key?: string;
  /** The caller owns this, from `onRequestOpen` and `onRequestClose`. */
  readonly open: boolean;
  readonly onRequestOpen: Msg;
  readonly onRequestClose: Msg;
  readonly title: string;
  readonly description?: string;
  readonly triggerLabel?: string;
  readonly triggerSize?: 'default' | 'compact';
  readonly triggerVariant?: Variant;
  readonly hideTrigger?: boolean;
  readonly width?: 'sm' | 'lg' | 'xl';
  readonly size?: 'default' | 'compact';
  readonly radius?: 'rounded' | 'pill' | 'sharp';
  readonly icons?: string;
  readonly position?: 'center' | 'top';
  readonly surfaceLevel?: number;
  readonly showCloseButton?: boolean;
  readonly hideHeader?: boolean;
  readonly className?: string;
  /** ID of a positioned element to contain the dialog and its backdrop. */
  readonly container?: string;
  /** Draws the trigger on the dialog's trigger builder. */
  readonly trigger?: (element: ButtonElement<Msg>) => View.Content<Msg>;
  /** The body and footer get the dialog's parts, such as `close`. */
  readonly content?: (dialog: DialogParts) => View.Content<Msg, R>;
  readonly footer?: (dialog: DialogParts) => View.Content<Msg, R>;
}

export const DialogContainer = Mount.make(
  'DialogContainer',
  { args: { id: Schema.String } },
  (element: HTMLElement, { id }) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const root = element.getRootNode();
        const container = (
          root instanceof ShadowRoot ? root : element.ownerDocument
        ).getElementById(id);
        if (!container || element.contains(container)) return false;
        container.append(element);
        return true;
      }),
      (moved) =>
        Effect.sync(() => {
          if (moved) element.remove();
        }),
    ).pipe(Effect.andThen(Effect.never), Effect.as(Component.noop)),
);

/** A modal Fluid dialog. Focus, dismissal, the top layer and the exit
 * transition belong to the kit Dialog. */
export function Dialog<Msg, R = never>(h: Html.H<Msg>, props: DialogProps<Msg, R>) {
  return KitDialog(h, {
    key: props.key,
    props: { open: props.open, topLayer: props.container ? false : undefined },
    onEmit: {
      RequestedOpen: () => props.onRequestOpen,
      RequestedClose: () => props.onRequestClose,
      Settled: () => undefined,
    },
    view: (dialog) => {
      const fixed = !props.container;
      const trigger = props.hideTrigger
        ? null
        : props.trigger
          ? props.trigger(dialog.trigger(h.button))
          : Button(h, {
              element: dialog.trigger(h.button),
              children: props.triggerLabel ?? 'Open dialog',
              variant: props.triggerVariant ?? 'tertiary',
              size: props.triggerSize ?? props.size,
              radius: props.radius,
            });
      const portal = dialog.portal(h.div.attr('data-slot', 'dialog').class(styles.portal));
      return h.div
        .attr('data-slot', 'dialog-root')
        .class('contents')
        .children(
          trigger,
          (props.container ? h.div.onMount(DialogContainer({ id: props.container })) : h.div)
            .attr('data-slot', 'dialog-portal')
            .class('contents')
            .children(
              portal
                ? portal.children(
                    dialog.backdrop(
                      h.div.attr('data-slot', 'dialog-backdrop').class(styles.backdrop(fixed)),
                    ) ?? null,
                    dialog
                      .popup(
                        h.div
                          .attr('data-slot', 'dialog-content')
                          .class(styles.panel(props, fixed))
                          .attrs({
                            tabindex: '-1',
                            'data-width': props.width ?? 'sm',
                            'data-size': props.size ?? 'default',
                            'data-radius': props.radius ?? 'rounded',
                            'data-position': props.position ?? 'center',
                            'data-surface-level': String(
                              Math.min(8, Math.max(1, Math.round(props.surfaceLevel ?? 5))),
                            ),
                          }),
                      )
                      .children(
                        h.div
                          .class(styles.header(props.hideHeader))
                          .children(
                            dialog
                              .title(
                                h.h2.attr('data-slot', 'dialog-title').class(styles.title(props)),
                              )
                              .children(props.title),
                            props.description
                              ? dialog
                                  .description(
                                    h.p
                                      .attr('data-slot', 'dialog-description')
                                      .class(styles.description(props)),
                                  )
                                  .children(props.description)
                              : null,
                          ),
                        props.content?.(dialog) ?? null,
                        props.footer
                          ? h.div
                              .attr('data-slot', 'dialog-footer')
                              .class(styles.footer)
                              .children(props.footer(dialog))
                          : null,
                        props.showCloseButton !== false
                          ? Button(h, {
                              element: dialog.close(h.button),
                              children: Icon<Msg>('x', props.icons),
                              label: 'Close',
                              variant: 'ghost',
                              size: 'icon-compact',
                              radius: props.radius,
                              className: styles.close,
                            })
                          : null,
                      ),
                  )
                : null,
            ),
        );
    },
  });
}
