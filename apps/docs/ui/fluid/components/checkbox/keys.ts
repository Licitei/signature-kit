/** A native button would activate on Enter. Checkboxes reserve that
 * activation for choice cards; Space stays the button's own. */
export function mountControlKeys(element: HTMLElement): () => void {
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (event.repeat) return;
    const card = element.closest('[data-slot=field-label]');
    if (card?.querySelector(':scope > [data-slot=field]')) element.click();
  };
  element.addEventListener('keydown', onKey);
  return () => element.removeEventListener('keydown', onKey);
}
