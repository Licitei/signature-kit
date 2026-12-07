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

export const linearScale = (values: readonly number[], zero: boolean, count = 5): LinearScale => {
  const finite = values.filter(Number.isFinite);
  let low = Math.min(...finite, ...(zero ? [0] : []));
  let high = Math.max(...finite, ...(zero ? [0] : []));
  if (!Number.isFinite(low) || !Number.isFinite(high)) [low, high] = [0, 1];
  if (low === high) [low, high] = low === 0 ? [0, 1] : [Math.min(0, low), Math.max(0, high)];
  let step = tickStep(low, high, count);
  for (let round = 0; round < 3; round++) {
    const nextLow = Math.floor(low / step) * step;
    const nextHigh = Math.ceil(high / step) * step;
    const nextStep = tickStep(nextLow, nextHigh, count);
    [low, high] = [nextLow, nextHigh];
    if (nextStep === step) break;
    step = nextStep;
  }
  const ticks: number[] = [];
  const total = Math.round((high - low) / step);
  for (let index = 0; index <= total; index++)
    ticks.push(Number((low + index * step).toPrecision(12)));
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

export const timeTicks = (low: number, high: number, count = 6): readonly TimeTick[] => {
  const span = Math.max(high - low, day);
  if (span / day <= count * 7) {
    const every = Math.max(1, Math.ceil(span / day / count));
    const ticks: TimeTick[] = [];
    for (let time = low; time <= high && ticks.length < 64; time += every * day)
      ticks.push({ time, unit: "day" });
    return ticks;
  }
  const months = span / (day * 30.44);
  if (months <= count * 12) {
    const every = [1, 2, 3, 6, 12].find((value) => months / value <= count) ?? 12;
    const start = new Date(low);
    let time = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1);
    if (time < low) time = addMonths(time, 1);
    while (new Date(time).getUTCMonth() % every !== 0) time = addMonths(time, 1);
    const ticks: TimeTick[] = [];
    for (; time <= high && ticks.length < 64; time = addMonths(time, every))
      ticks.push({ time, unit: every === 12 ? "year" : "month" });
    return ticks;
  }
  const years = months / 12;
  const every = tickStep(0, years, count);
  const first = Math.ceil(new Date(low).getUTCFullYear() / every) * every;
  const ticks: TimeTick[] = [];
  for (let year = first; Date.UTC(year, 0, 1) <= high && ticks.length < 64; year += every)
    ticks.push({ time: Date.UTC(year, 0, 1), unit: "year" });
  return ticks;
};
