/** Source search-space retention, scoped to the actual field/viewport.
 * Only an input event samples layout. Commits count rows and update the empty
 * footer; they never measure geometry or retain references to row elements. */
export function mountSearchSpace(input: HTMLInputElement): () => void {
  const viewport = input.closest<HTMLElement>('[data-popup-viewport]');
  const header = input.closest<HTMLElement>('[data-dropdown-search]');
  if (!viewport || !header) return () => {};
  const property = '--dropdown-empty-height';
  const previous = viewport.style.getPropertyValue(property);
  const state = { shown: 0, held: false, disposed: false };
  const hasRows = () => viewport.querySelector('[data-dropdown-index]') !== null;
  const record = (event: Event) => {
    if (
      state.disposed ||
      event.target !== input ||
      state.held ||
      !hasRows() ||
      !input.isConnected
    )
      return;
    const viewportStyle = getComputedStyle(viewport);
    const headerStyle = getComputedStyle(header);
    const number = (value: string) => parseFloat(value) || 0;
    // Foldkit's Menu puts its header, groups and footer in one viewport. Hold
    // the remaining space in the footer so the viewport keeps its scroll cap.
    state.shown = Math.max(
      0,
      Math.min(viewport.offsetHeight, viewport.clientHeight) -
        header.offsetHeight -
        number(headerStyle.marginTop) -
        number(headerStyle.marginBottom) -
        number(viewportStyle.paddingTop) -
        number(viewportStyle.paddingBottom),
    );
  };
  const sync = () => {
    if (state.disposed || !input.isConnected) return;
    const empty = !hasRows();
    if (empty === state.held) return;
    if (!empty) {
      viewport.style.removeProperty(property);
      state.held = false;
    } else if (state.shown > 0) {
      viewport.style.setProperty(property, `${state.shown}px`);
      state.held = true;
    }
  };
  const observer = new MutationObserver(sync);
  observer.observe(viewport, { childList: true, subtree: true });
  // Capture before the field's Foldkit input handler dispatches its Message.
  viewport.addEventListener('input', record, true);
  return () => {
    state.disposed = true;
    observer.disconnect();
    viewport.removeEventListener('input', record, true);
    if (previous) viewport.style.setProperty(property, previous);
    else viewport.style.removeProperty(property);
  };
}
