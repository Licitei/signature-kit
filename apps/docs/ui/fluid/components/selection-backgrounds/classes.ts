// Upstream's SelectionBackgrounds draws the fill. Restoring an existing
// selection after a view change uses the port's 120ms opacity transition.
export const fillClass =
  'absolute bg-active pointer-events-none data-[selection-restored]:transition-opacity data-[selection-restored]:duration-120 data-[selection-restored]:ease-out starting:data-[selection-restored]:opacity-0!';
