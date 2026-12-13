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
  let start = 0;
  let cursor = 0;
  let consumed = 0;
  return Array.from({ length: count }, (_, index) => {
    const remaining = count - index - 1;
    const target = (total * (index + 1)) / count;
    while (cursor < pages - remaining && (cursor === start || consumed < target)) {
      consumed += Math.max(1, pageCosts[cursor] ?? 1);
      cursor++;
    }
    const end = remaining === 0 ? pages : cursor;
    const range = { start, end };
    start = end;
    return range;
  });
}

export function sharedBookBytes(bytes: Uint8Array, requested: boolean): Uint8Array {
  if (!requested || typeof SharedArrayBuffer === "undefined") return bytes;
  const shared = new Uint8Array(new SharedArrayBuffer(bytes.byteLength));
  shared.set(bytes);
  return shared;
}
