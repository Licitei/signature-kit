import type { TimeUnit } from "./format.js";

export const tickStep = (start: number, stop: number, count: number): number => {
  const raw = Math.abs(stop - start) / Math.max(1, count);
  if (!Number.isFinite(raw) || raw === 0) return 1;
  const power = 10 ** Math.floor(Math.log10(raw));
  const error = raw / power;
  const factor =
    error >= Math.sqrt(50) ? 10 : error >= Math.sqrt(10) ? 5 : error >= Math.sqrt(2) ? 2 : 1;
  return factor * power;
};

export interface LinearScale {
  readonly domain: readonly [number, number];
  readonly step: number;
  readonly ticks: readonly number[];
  readonly unit: (value: number) => number;
}

type NiceDomain = { readonly low: number; readonly high: number; readonly step: number };

const niceDomain = (
  low: number,
  high: number,
  step: number,
  count: number,
  round: number,
): NiceDomain => {
  if (round === 3) return { low, high, step };
  const nextLow = Math.floor(low / step) * step;
  const nextHigh = Math.ceil(high / step) * step;
  const nextStep = tickStep(nextLow, nextHigh, count);
  return nextStep === step
    ? { low: nextLow, high: nextHigh, step }
    : niceDomain(nextLow, nextHigh, nextStep, count, round + 1);
};

export const linearScale = (values: readonly number[], zero: boolean, count = 5): LinearScale => {
  const finite = values.filter(Number.isFinite);
  const minimum = Math.min(...finite, ...(zero ? [0] : []));
  const maximum = Math.max(...finite, ...(zero ? [0] : []));
  const [rawLow, rawHigh] =
    Number.isFinite(minimum) && Number.isFinite(maximum) ? [minimum, maximum] : [0, 1];
  const [startLow, startHigh] =
    rawLow !== rawHigh
      ? [rawLow, rawHigh]
      : rawLow === 0
        ? [0, 1]
        : [Math.min(0, rawLow), Math.max(0, rawHigh)];
  const { low, high, step } = niceDomain(
    startLow,
    startHigh,
    tickStep(startLow, startHigh, count),
    count,
    0,
  );
  const ticks = Array.from({ length: Math.round((high - low) / step) + 1 }, (_, index) =>
    Number((low + index * step).toPrecision(12)),
  );
  const span = high - low || 1;
  return { domain: [low, high], step, ticks, unit: (value) => (value - low) / span };
};

export interface BandScale {
  readonly bandwidth: number;
  readonly center: (index: number) => number;
  readonly start: (index: number) => number;
}

export const bandScale = (count: number, padding = 0.28): BandScale => {
  const step = 1 / Math.max(1, count);
  const bandwidth = step * (1 - padding);
  return {
    bandwidth,
    start: (index) => index * step + (step - bandwidth) / 2,
    center: (index) => index * step + step / 2,
  };
};

const day = 86400000;

export interface TimeTick {
  readonly time: number;
  readonly unit: TimeUnit;
}

const addMonths = (time: number, months: number): number => {
  const date = new Date(time);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1);
};

const MAX_TIME_TICKS = 64;

const tickSeries = (
  first: number,
  next: (previous: number) => number,
  within: (value: number) => boolean,
): number[] =>
  Array.from({ length: MAX_TIME_TICKS }).reduce<number[]>((values) => {
    const previous = values.at(-1);
    const value = previous === undefined ? first : next(previous);
    if (within(value)) values.push(value);
    return values;
  }, []);

export const timeTicks = (low: number, high: number, count = 6): readonly TimeTick[] => {
  const span = Math.max(high - low, day);
  if (span / day <= count * 7) {
    const every = Math.max(1, Math.ceil(span / day / count));
    return tickSeries(
      low,
      (time) => time + every * day,
      (time) => time <= high,
    ).map((time) => ({ time, unit: "day" }));
  }
  const months = span / (day * 30.44);
  if (months <= count * 12) {
    const every = [1, 2, 3, 6, 12].find((value) => months / value <= count) ?? 12;
    const start = new Date(low);
    const monthStart = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1);
    const opening = monthStart < low ? addMonths(monthStart, 1) : monthStart;
    const first = addMonths(opening, (every - (new Date(opening).getUTCMonth() % every)) % every);
    return tickSeries(
      first,
      (time) => addMonths(time, every),
      (time) => time <= high,
    ).map((time) => ({ time, unit: every === 12 ? "year" : "month" }));
  }
  const years = months / 12;
  const every = tickStep(0, years, count);
  const start = Math.ceil(new Date(low).getUTCFullYear() / every) * every;
  const first = Date.UTC(start, 0, 1) < low ? start + every : start;
  return tickSeries(
    first,
    (year) => year + every,
    (year) => Date.UTC(year, 0, 1) <= high,
  ).map((year) => ({ time: Date.UTC(year, 0, 1), unit: "year" }));
};
