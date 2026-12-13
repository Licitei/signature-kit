/** Fluid resolves equal distances toward the earlier (lower) list entry. */
export function nearestIndex(value: number, steps: readonly number[]): number {
  let index = 0;
  for (let i = 1; i < steps.length; i++)
    if (Math.abs(steps[i]! - value) < Math.abs(steps[index]! - value)) index = i;
  return index;
}
export function normalizedSteps(steps: readonly number[] = []): readonly number[] {
  const sorted = [...new Set(steps)].sort((a, b) => a - b);
  return sorted.length > 1 ? sorted : [];
}
export function pointerIndex(value: number, steps: readonly number[]): number {
  const min = steps[0]!,
    max = steps.at(-1)!;
  return nearestIndex(min + (value / (steps.length - 1)) * (max - min), steps);
}

/** Where a value sits between `min` and `max`, from 0 to 1. */
export function fractionOfValue(value: number, min: number, max: number): number {
  return max <= min ? 0 : Math.max(0, Math.min(1, (value - min) / (max - min)));
}
/** Snaps a value to the nearest step from `min` and clamps it into range,
 * rounded to the step's decimals. */
export function snapAndClamp(value: number, min: number, max: number, step: number): number {
  const snapped = Math.max(min, Math.min(max, min + Math.round((value - min) / step) * step));
  const dot = String(step).indexOf('.');
  return Number(snapped.toFixed(dot < 0 ? 0 : String(step).length - dot - 1));
}

/** The `steps` entry a pointer at `fraction` (0 to 1) of the usable travel
 * selects: the steps sit along the track by value, and the pointer snaps to
 * the nearest one by value (upstream's numeric snapping). */
export function stepAtFraction(fraction: number, steps: readonly number[]): number {
  const min = steps[0]!,
    max = steps.at(-1)!;
  return steps[nearestIndex(min + Math.max(0, Math.min(1, fraction)) * (max - min), steps)]!;
}

/** The value a key step leaves when the given value sits off the step grid
 * or out of range. The kit steps from its own snapped copy (`moved` is that
 * copy plus a step); Radix adds the step to the value as given, then snaps
 * and clamps, so 50 on a 200–8000 slider steps up to 200, not 300. A value
 * the kit left alone (`moved` equals the snapped copy) stays as given. */
export function keyStepFrom(
  given: number,
  moved: number,
  min: number,
  max: number,
  step: number,
): number {
  const snapped = snapAndClamp(given, min, max, step);
  if (moved === snapped) return given;
  if (snapped === given) return moved;
  return snapAndClamp(given + (moved - snapped), min, max, step);
}
