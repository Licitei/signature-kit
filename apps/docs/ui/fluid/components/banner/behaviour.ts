import { Schema } from 'effect';
import { animate, type AnimationPlaybackControls } from 'motion';

export const MotionConfig = Schema.Struct({
  rowDuration: Schema.Number,
  bannerDuration: Schema.Number,
  bannerDelay: Schema.Number,
  bounce: Schema.Number,
  fromScale: Schema.Number,
  dismissDuration: Schema.Number,
  shrinkTo: Schema.Number,
});
export type MotionConfig = typeof MotionConfig.Type;
export const defaultMotion: MotionConfig = {
  rowDuration: 0.32,
  bannerDuration: 0.24,
  bannerDelay: 0.08,
  bounce: 0.12,
  fromScale: 0.4,
  dismissDuration: 0.24,
  shrinkTo: 0.6,
};
const focusable =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
function focusNeighbour(root: HTMLElement) {
  if (!root.contains(document.activeElement)) return;
  const candidates = [...document.querySelectorAll<HTMLElement>(focusable)].filter(
    (node) => !root.contains(node) && !node.closest('[inert]') && node.checkVisibility(),
  );
  const after = candidates.find(
    (node) => root.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const before = candidates
    .filter((node) => root.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING)
    .at(-1);
  (after ?? before)?.focus({ preventScroll: true });
}

/** The banner's row, opacity and scale motion for the phase in
 * `data-banner-phase`; calls `settled` with the generation it finished. */
export function mountBanner(
  element: HTMLElement,
  { config, fixed }: { readonly config: MotionConfig; readonly fixed: boolean },
  settled: (generation: number) => void,
): () => void {
  const root = element,
    body = root.querySelector<HTMLElement>('[data-slot=banner-motion]');
  if (!body) return () => {};
  const reduce = matchMedia('(prefers-reduced-motion:reduce)');
  const parent = root.parentElement,
    parentStyle = parent && getComputedStyle(parent);
  const gap =
    parent &&
    parent.children.length > 1 &&
    parentStyle?.display.endsWith('flex') &&
    parentStyle.flexDirection.startsWith('column')
      ? parseFloat(parentStyle.rowGap) || 0
      : 0;
  const entering = root.dataset.bannerPhase === 'EnterStart';
  const state: {
    row: number;
    shown: number;
    scale: number;
    disposed: boolean;
    generation: number;
    phase: string;
    motions: AnimationPlaybackControls[];
  } = {
    row: entering ? 0 : 1,
    shown: entering ? 0 : 1,
    scale: entering && !fixed && !reduce.matches ? config.fromScale : 1,
    disposed: false,
    generation: -1,
    phase: '',
    motions: [],
  };
  const paint = () => {
    root.style.gridTemplateRows = `${state.row}fr`;
    root.style.marginBottom = `${(state.row - 1) * gap}px`;
    root.style.overflow = fixed || state.phase.startsWith('Leave') ? 'hidden' : 'visible';
    body.style.opacity = String(state.shown);
    body.style.transform = `translateY(${fixed && !reduce.matches ? (state.row - 1) * 100 : 0}%) scale(${state.scale})`;
    body.style.pointerEvents = state.shown > 0.5 ? 'auto' : 'none';
  };
  const stop = () => {
    state.motions.forEach((motion) => motion.stop());
    state.motions = [];
  };
  const settle = (version: number) => {
    if (!state.disposed && version === state.generation) settled(version);
  };
  const sync = () => {
    const nextPhase = root.dataset.bannerPhase ?? 'Idle',
      version = Number(root.dataset.bannerGeneration);
    if (nextPhase === state.phase && version === state.generation) return;
    state.phase = nextPhase;
    state.generation = version;
    if (state.phase === 'LeaveStart') {
      stop();
      focusNeighbour(root);
      root.inert = true;
      return;
    }
    if (state.phase.startsWith('Enter')) root.inert = false;
    if (state.phase === 'EnterStart') {
      stop();
      state.row = 0;
      state.shown = 0;
      state.scale = fixed || reduce.matches ? 1 : config.fromScale;
      paint();
      return;
    }
    if (!['EnterAnimating', 'LeaveAnimating'].includes(state.phase)) return;
    stop();
    if (state.phase === 'EnterAnimating') {
      if (reduce.matches) {
        state.row = 1;
        state.scale = 1;
      }
      const opening = animate(state.row, 1, {
        type: 'spring',
        duration: reduce.matches ? 0 : config.rowDuration,
        bounce: 0,
        onUpdate: (value) => {
          state.row = value;
          if (fixed && !reduce.matches) state.shown = value;
          paint();
        },
      });
      state.motions.push(opening);
      if (fixed && !reduce.matches) opening.finished.then(() => settle(version));
      else {
        const appearing = animate(state.shown, 1, {
          type: 'spring',
          duration: reduce.matches ? 0.08 : config.bannerDuration,
          bounce: reduce.matches ? 0 : config.bounce,
          delay: reduce.matches ? 0 : config.bannerDelay,
          onUpdate: (value) => {
            state.shown = value;
            paint();
          },
        });
        state.motions.push(appearing);
        if (!reduce.matches)
          state.motions.push(
            animate(state.scale, 1, {
              type: 'spring',
              duration: config.bannerDuration,
              bounce: config.bounce,
              delay: config.bannerDelay,
              onUpdate: (value) => {
                state.scale = value;
                paint();
              },
            }),
          );
        Promise.all(state.motions.map((motion) => motion.finished)).then(() => settle(version));
      }
    } else {
      focusNeighbour(root);
      if (reduce.matches) {
        state.motions.push(
          animate(state.shown, 0, {
            duration: 0.06,
            onUpdate: (value) => {
              state.shown = value;
              paint();
            },
          }),
        );
      } else {
        const fromRow = state.row,
          fromShown = state.shown,
          fromScale = state.scale,
          end = fixed ? 0 : Math.min(config.shrinkTo, 0.99);
        state.motions.push(
          animate(state.row, 0, {
            duration: config.dismissDuration,
            ease: 'easeInOut',
            onUpdate: (value) => {
              state.row = value;
              const left =
                fromRow > end ? (value - end) / (fromRow - end) : fromRow > 0 ? value / fromRow : 0;
              state.shown = fromShown * Math.min(1, Math.max(0, left));
              if (!fixed) state.scale = Math.min(fromScale, Math.max(value, end));
              paint();
            },
          }),
        );
      }
      Promise.all(state.motions.map((motion) => motion.finished)).then(() => settle(version));
    }
    paint();
  };
  const observer = new MutationObserver(sync);
  observer.observe(root, {
    attributes: true,
    attributeFilter: ['data-banner-phase', 'data-banner-generation'],
  });
  paint();
  sync();
  return () => {
    state.disposed = true;
    observer.disconnect();
    stop();
  };
}
