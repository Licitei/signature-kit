import { MutableRef } from "effect";
import { byteParts } from "../dist/byte-input.js";
import { bookParts } from "./book-projection.ts";
import type { BookProjection } from "./book-projection.ts";

type Exports = {
  readonly memory: WebAssembly.Memory;
  readonly sk_alloc: (length: number) => number;
  readonly sk_free: (pointer: number, length: number) => void;
  readonly pdf_core_text: (
    pointer: number,
    length: number,
    flags: number,
    selection: number,
    count: number,
  ) => number;
  readonly pdf_core_book:
    | ((pointer: number, length: number, start: number, end: number) => number)
    | undefined;
  readonly pdf_core_book_plan: ((pointer: number, length: number) => number) | undefined;
  readonly pdf_core_book_planned:
    | ((
        pointer: number,
        length: number,
        plan: number,
        planLength: number,
        start: number,
        end: number,
      ) => number)
    | undefined;
};

function isBookExports(value: WebAssembly.Exports): value is WebAssembly.Exports & Exports {
  const {
    memory,
    sk_alloc,
    sk_free,
    pdf_core_text,
    pdf_core_book,
    pdf_core_book_plan,
    pdf_core_book_planned,
  } = value;
  return (
    memory instanceof WebAssembly.Memory &&
    typeof sk_alloc === "function" &&
    typeof sk_free === "function" &&
    typeof pdf_core_text === "function" &&
    (pdf_core_book === undefined || typeof pdf_core_book === "function") &&
    (pdf_core_book_plan === undefined || typeof pdf_core_book_plan === "function") &&
    (pdf_core_book_planned === undefined || typeof pdf_core_book_planned === "function")
  );
}

function coreExports(instance: WebAssembly.Instance): Exports {
  if (!isBookExports(instance.exports)) throw new Error("Missing PDF ABI exports");
  return instance.exports;
}

export function openWasm(
  module: WebAssembly.Module,
  pdf: Uint8Array | ReadonlyArray<Uint8Array>,
  index?: Uint8Array,
) {
  const core = coreExports(
    new WebAssembly.Instance(module, {
      env: { sk_trace_now: () => BigInt(Math.round(performance.now() * 1e6)) },
    }),
  );
  const uploadStart = performance.now();
  const { totalLength: length, write } = byteParts(pdf instanceof Uint8Array ? [pdf] : pdf);
  const bookIndex = index === undefined ? undefined : byteParts([index]);
  const planLength = bookIndex?.totalLength ?? 0;
  if (Math.max(length, planLength) > 0xffff_ffff)
    throw new Error("Book input exceeds the WASM address space");
  const input = core.sk_alloc(length) >>> 0;
  if (input === 0) throw new Error("Could not allocate PDF input");
  const plan = bookIndex === undefined ? 0 : core.sk_alloc(planLength) >>> 0;
  const close = () => {
    if (plan !== 0) core.sk_free(plan, planLength);
    core.sk_free(input, length);
  };
  try {
    if (!write(new Uint8Array(core.memory.buffer, input, length)))
      throw new Error("PDF input size changed");
    if (bookIndex !== undefined) {
      if (plan === 0) throw new Error("Could not allocate book index");
      if (!bookIndex.write(new Uint8Array(core.memory.buffer, plan, planLength)))
        throw new Error("Book index size changed");
    }
  } catch (error) {
    close();
    throw error;
  }
  const uploadMs = performance.now() - uploadStart;
  const read = (mode: string, start: number, end: number) => {
    const output =
      (mode === "baseline"
        ? core.pdf_core_text(input, length, 8 | 16, 0, 0)
        : plan === 0
          ? (core.pdf_core_book?.(input, length, start, end) ?? 0)
          : (core.pdf_core_book_planned?.(input, length, plan, planLength, start, end) ?? 0)) >>> 0;
    if (output === 0) throw new Error("Could not allocate book output or missing book ABI export");
    const downloadStart = performance.now();
    const view = new DataView(core.memory.buffer, output);
    const resultLength = view.getUint32(0, true);
    try {
      if (view.getUint32(4, true) !== 0) {
        const reason = new TextDecoder().decode(
          new Uint8Array(core.memory.buffer, output + 8, resultLength - 8),
        );
        throw new Error(reason);
      }
      const utf8 = new TextDecoder();
      const pages = view.getUint32(mode === "baseline" ? 16 : 8, true);
      const wasmBytes = core.memory.buffer.byteLength;
      if (mode !== "baseline") {
        const markdown = utf8.decode(
          new Uint8Array(core.memory.buffer, output + 16, resultLength - 16),
        );
        return {
          markdown,
          pages,
          wasmBytes,
          uploadMs,
          downloadMs: performance.now() - downloadStart,
          emptyPages: pages - view.getUint32(12, true),
        };
      }
      const pageOffsets = 24;
      const blob = Math.ceil((pageOffsets + (pages + 1) * 4) / 8) * 8;
      const texts = Array.from({ length: pages }, (_, index) => {
        const from = view.getUint32(pageOffsets + index * 4, true);
        const to = view.getUint32(pageOffsets + (index + 1) * 4, true);
        return utf8.decode(new Uint8Array(core.memory.buffer, output + blob + from, to - from));
      });
      const markdown = texts.filter(Boolean).join("\n\n");
      return {
        markdown,
        pages,
        wasmBytes,
        uploadMs,
        downloadMs: performance.now() - downloadStart,
        emptyPages: texts.filter((page) => page.trim() === "").length,
      };
    } finally {
      core.sk_free(output, resultLength);
    }
  };
  return {
    read,
    prepare: () => {
      const output = (core.pdf_core_book_plan?.(input, length) ?? 0) >>> 0;
      if (output === 0) throw new Error("Could not allocate the book index");
      const result = new DataView(core.memory.buffer, output);
      const resultLength = result.getUint32(0, true);
      try {
        const payload = new Uint8Array(core.memory.buffer, output + 8, resultLength - 8);
        if (result.getUint32(4, true) !== 0) throw new Error(new TextDecoder().decode(payload));
        return payload.slice();
      } finally {
        core.sk_free(output, resultLength);
      }
    },
    uploadMs,
    close,
  };
}

export function openSlicedWasm(
  module: WebAssembly.Module,
  pdf: Uint8Array,
  index?: Uint8Array,
  projection?: BookProjection,
) {
  const session = MutableRef.make(
    openWasm(
      module,
      projection === undefined ? pdf : bookParts(pdf, projection.segments),
      projection?.index ?? index,
    ),
  );
  const uploadMs = MutableRef.get(session).uploadMs;
  return {
    uploadMs,
    read: (start: number, end: number) => {
      try {
        return { ...MutableRef.get(session).read("wasm", start, end), fallback: false };
      } catch (error) {
        if (projection === undefined || String(error) !== "Error: book index needs omitted data") {
          throw error;
        }
        MutableRef.get(session).close();
        const reopened = MutableRef.setAndGet(session, openWasm(module, pdf, index));
        return { ...reopened.read("wasm", start, end), fallback: true };
      }
    },
  };
}
