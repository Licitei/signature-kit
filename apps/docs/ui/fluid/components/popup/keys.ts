/** Keyboard fixes over a kit select or menu, keeping its highlight the source of
 * truth:
 * - On a pointer open the kit focuses the highlighted row from a mount, and
 *   the browser's mousedown default can focus the trigger after it, which
 *   leaves the open list without a keyboard. Focus goes back to the row.
 * - The kit stops arrows on disabled rows; Radix and Foldkit skip them. After
 *   an arrow, Home or End lands on one, the same direction goes back to the
 *   kit until an enabled row is highlighted. */
export function mountPopupKeys(
  field: HTMLElement,
  options: { readonly trigger: string; readonly rows: string },
): () => void {
  const owner = field.ownerDocument;
  const popup = () => field.querySelector<HTMLElement>('[data-popup]');
  const onward: Record<string, string> = {
    ArrowDown: 'ArrowDown',
    ArrowUp: 'ArrowUp',
    Home: 'ArrowDown',
    End: 'ArrowUp',
  };
  const trigger = () => field.querySelector<HTMLElement>(options.trigger);
  const state = {
    stepping: 0,
    frame: 0,
    pressedAt: -Infinity,
    wasExpanded: trigger()?.getAttribute('aria-expanded') === 'true',
  };
  const pressed = (event: PointerEvent) => {
    if (event.target instanceof Node && trigger()?.contains(event.target))
      state.pressedAt = event.timeStamp;
  };
  /** The popup's search field, else the highlighted row, else the list. */
  const reclaim = () => {
    const list = popup();
    (
      list?.querySelector<HTMLElement>('input:not([type=hidden])') ??
      list?.querySelector<HTMLElement>('[data-highlighted]') ??
      list
    )?.focus({
      preventScroll: true,
    });
  };
  const focused = (event: FocusEvent) => {
    const button = trigger();
    if (event.target !== button || button?.getAttribute('aria-expanded') !== 'true') return;
    if (event.timeStamp - state.pressedAt > 500) return;
    reclaim();
  };
  // The trigger can take focus before the list reports itself open: catch
  // the opening too.
  const opened = new MutationObserver(() => {
    const button = trigger();
    // The kit doesn't always hand focus back after a pointer pick: once the
    // list has closed, focus left in it (or dropped to <body>) returns to
    // the trigger, as Radix and Foldkit do.
    const expanded = button?.getAttribute('aria-expanded') === 'true';
    const closed = state.wasExpanded && !expanded;
    state.wasExpanded = expanded;
    if (closed && button) {
      const restore = () => {
        const focus = owner.activeElement;
        if (focus === owner.body || (focus && popup()?.contains(focus))) button.focus();
      };
      requestAnimationFrame(restore);
      setTimeout(restore, 250);
      return;
    }
    if (
      button?.getAttribute('aria-expanded') === 'true' &&
      owner.activeElement === button &&
      performance.now() - state.pressedAt < 500
    )
      requestAnimationFrame(() => {
        if (owner.activeElement === button) reclaim();
      });
  });
  opened.observe(field, { attributes: true, subtree: true, attributeFilter: ['aria-expanded'] });
  const key = (event: KeyboardEvent) => {
    const list = popup();
    const next = onward[event.key];
    if (!next || !list || !(event.target instanceof Node) || !list.contains(event.target)) return;
    cancelAnimationFrame(state.frame);
    state.frame = requestAnimationFrame(() => {
      const highlighted = list.querySelector<HTMLElement>('[data-highlighted]');
      if (!highlighted?.hasAttribute('data-disabled')) {
        state.stepping = 0;
        return;
      }
      // Bounded by the row count, so an all-disabled list can't loop.
      if (++state.stepping > list.querySelectorAll(options.rows).length) return;
      (owner.activeElement ?? list).dispatchEvent(
        new KeyboardEvent('keydown', { key: next, bubbles: true, cancelable: true }),
      );
    });
  };
  owner.addEventListener('keydown', key);
  owner.addEventListener('pointerdown', pressed, true);
  field.addEventListener('focusin', focused);
  return () => {
    opened.disconnect();
    cancelAnimationFrame(state.frame);
    owner.removeEventListener('keydown', key);
    owner.removeEventListener('pointerdown', pressed, true);
    field.removeEventListener('focusin', focused);
  };
}
