import type { PdfCoreBookRange } from "../dist/wasm/tool-schemas.js";

export function bookRanges(
  pages: number,
  partitions: number,
  pageCosts?: ReadonlyArray<number>,
): ReadonlyArray<PdfCoreBookRange> {
  const count = Math.min(pages, partitions);
  if (pageCosts === undefined) {
    return Array.from({ length: count }, (_, index) => ({
      start: Math.floor((pages * index) / count),
      end: Math.floor((pages * (index + 1)) / count),
    }));
  }
  const total = pageCosts.reduce((sum, cost) => sum + Math.max(1, cost), 0);
  const consumedBefore = Array.from({ length: Math.max(0, pages) }).reduce<number[]>(
    (sums, _, page) => {
      sums.push((sums.at(-1) ?? 0) + Math.max(1, pageCosts[page] ?? 1));
      return sums;
    },
    [0],
  );
  const advance = (from: number, start: number, limit: number, target: number): number => {
    if (from >= limit) return from;
    const stop = consumedBefore.findIndex(
      (consumed, page) => page >= from && page < limit && page !== start && consumed >= target,
    );
    return stop < 0 ? limit : stop;
  };
  return Array.from({ length: count }).reduce<{
    readonly ranges: PdfCoreBookRange[];
    readonly cursor: number;
  }>(
    ({ ranges, cursor }, _, index) => {
      const remaining = count - index - 1;
      const start = ranges.at(-1)?.end ?? 0;
      const next = advance(cursor, start, pages - remaining, (total * (index + 1)) / count);
      ranges.push({ start, end: remaining === 0 ? pages : next });
      return { ranges, cursor: next };
    },
    { ranges: [], cursor: 0 },
  ).ranges;
}

export function sharedBookBytes(bytes: Uint8Array, requested: boolean): Uint8Array {
  if (!requested || typeof SharedArrayBuffer === "undefined") return bytes;
  const shared = new Uint8Array(new SharedArrayBuffer(bytes.byteLength));
  shared.set(bytes);
  return shared;
}
