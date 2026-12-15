import type { PdfCoreBookRange } from "../dist/wasm/tool-schemas.js";

const HEADER = 24;
const XREF_RECORD = 8;
const PAGE_RECORD = 52;
const ABSENT = 0xffff_ffff;
const REMOVED = 0x7fff_ffff;
const TAIL = 4096;

export type BookProjection = {
  readonly segments: Uint32Array;
  readonly index: Uint8Array;
  readonly bytes: number;
};

export function bookProjection(index: Uint8Array) {
  const view = new DataView(index.buffer, index.byteOffset, index.byteLength);
  const entries = view.getUint32(12, true);
  const pages = view.getUint32(16, true);
  const window = view.getUint32(20, true);
  const contentStart = HEADER + entries * XREF_RECORD + 48;
  const contentRefs = Array.from({ length: pages }, (_, page) =>
    view.getUint32(contentStart + page * PAGE_RECORD, true),
  );
  const slots = Array.from({ length: entries }, (_, number) => ({
    number,
    offset: view.getUint32(HEADER + number * XREF_RECORD, true),
  }))
    .filter(({ offset }) => offset < REMOVED)
    .sort((left, right) => left.offset - right.offset);

  const owned = new Set(contentRefs);
  owned.delete(ABSENT);
  return (pdf: Uint8Array, range: PdfCoreBookRange) => {
    const previous = Math.floor(Math.max(0, range.start - 1) / window) * window;
    const partial = range.start % window !== 0 && previous + window > pages;
    const from = partial ? Math.max(0, previous - window) : previous;
    const through = Math.floor((range.end + window) / window) * window;
    const selected = new Set(contentRefs.slice(from, through));
    const segments: number[] = [];
    const nextIndex = index.slice();
    const rewritten = new DataView(nextIndex.buffer, nextIndex.byteOffset, nextIndex.byteLength);
    const { sourceCursor, skipped } = slots.reduce(
      (state, { number, offset }, ordinal) => {
        const following = slots[ordinal + 1]?.offset ?? pdf.length;
        const cut =
          owned.has(number) &&
          !selected.has(number) &&
          offset >= state.sourceCursor &&
          slots[ordinal - 1]?.offset !== offset &&
          following > offset &&
          following <= pdf.length - TAIL;
        rewritten.setUint32(
          HEADER + number * XREF_RECORD,
          cut ? REMOVED : offset - state.skipped,
          true,
        );
        if (!cut) return state;
        if (state.sourceCursor < offset) segments.push(state.sourceCursor, offset);
        return { sourceCursor: following, skipped: state.skipped + (following - offset) };
      },
      { sourceCursor: 0, skipped: 0 },
    );
    segments.push(sourceCursor, pdf.length);
    rewritten.setUint32(4, pdf.length - skipped, true);
    return { segments: Uint32Array.from(segments), index: nextIndex, bytes: pdf.length - skipped };
  };
}

export function bookParts(pdf: Uint8Array, segments: Uint32Array): ReadonlyArray<Uint8Array> {
  return Array.from({ length: Math.ceil(segments.length / 2) }, (_, pair) =>
    pdf.subarray(segments[pair * 2], segments[pair * 2 + 1]),
  );
}
