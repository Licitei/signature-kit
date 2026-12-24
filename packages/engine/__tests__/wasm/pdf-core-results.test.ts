import { expect, it } from "@effect/vitest";
import binaryen from "binaryen";
import { Cause, Effect, Exit, MutableRef, References, Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe } from "vitest";
import { PdfCoreErrorCodeValue, pdfCoreErrorMessages } from "../../dist/wasm/config.js";
import type { PdfCoreError } from "../../dist/wasm/config.js";
import type { PdfCoreService } from "../../dist/wasm/pdf-core.js";
import { isWasmTrap } from "./wasm-trap.js";
import { pdfCoreBytesSource, pooledPdfCore } from "../../dist/wasm/pdf-core.js";
import { ResultReader, align8 } from "../../dist/wasm/result-reader.js";

const RESULT_BASE = 1024;
const INPUT_POINTER = 32768;

const arities = {
  pdf_core_inspect: 5,
  pdf_core_text: 5,
  pdf_core_tables: 5,
  pdf_core_render: 6,
  pdf_core_document: 7,
  pdf_core_find_text: 8,
  pdf_core_signatures: 3,
  pdf_core_optimize: 4,
  pdf_core_split: 4,
  pdf_core_png_size: 2,
  pdf_core_book: 4,
  pdf_core_diff: 6,
} as const;
type ResultExport = keyof typeof arities;
const resultExports: ReadonlyArray<ResultExport> = [
  "pdf_core_inspect",
  "pdf_core_text",
  "pdf_core_tables",
  "pdf_core_render",
  "pdf_core_document",
  "pdf_core_find_text",
  "pdf_core_signatures",
  "pdf_core_optimize",
  "pdf_core_split",
  "pdf_core_png_size",
  "pdf_core_book",
  "pdf_core_diff",
];

class Bytes {
  readonly #bytes: Array<number> = [];
  u32(value: number): this {
    const view = new DataView(new ArrayBuffer(4));
    view.setUint32(0, value >>> 0, true);
    this.#bytes.push(...new Uint8Array(view.buffer));
    return this;
  }
  f64(value: number): this {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, true);
    this.#bytes.push(...new Uint8Array(view.buffer));
    return this;
  }
  text(value: string): this {
    this.#bytes.push(...new TextEncoder().encode(value));
    return this;
  }
  zeros(count: number): this {
    this.#bytes.push(...Array.from({ length: count }, () => 0));
    return this;
  }
  get length(): number {
    return this.#bytes.length;
  }
  finish(): Uint8Array {
    return new Uint8Array(this.#bytes);
  }
}

const withPayload = (status: number, payload: Bytes): Uint8Array => {
  const body = payload.finish();
  const header = new Bytes()
    .u32(8 + body.byteLength)
    .u32(status)
    .finish();
  const out = new Uint8Array(header.byteLength + body.byteLength);
  out.set(header);
  out.set(body, header.byteLength);
  return out;
};

const escape = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => `\\${byte.toString(16).padStart(2, "0")}`).join("");

const params = (count: number) => Array.from({ length: count }, () => "i32").join(" ");

type ModuleOptions = {
  readonly results?: Partial<Record<ResultExport, Uint8Array>>;
  readonly sha2?: string;
  readonly allocation?: number;
  readonly signingOpen?: number;
  readonly signingBuffer?: number;
  readonly signingClose?: string;
  readonly lazyFallback?: boolean;
  readonly lazyFullBytes?: number;
};

const LAZY_PLAN_POINTER = 3072;
const LAZY_INSPECT_POINTER = 3088;

const lazyFallbackData = [
  `(data (i32.const ${LAZY_PLAN_POINTER}) "\\0c\\00\\00\\00\\00\\00\\00\\00\\02\\00\\00\\00")`,
  `(data (i32.const ${LAZY_INSPECT_POINTER}) "\\08\\00\\00\\00\\01\\00\\00\\00")`,
].join("\n");

const resultModule = ({
  results = {},
  sha2,
  allocation = INPUT_POINTER,
  signingOpen = 1,
  signingBuffer = INPUT_POINTER,
  signingClose,
  lazyFallback = false,
  lazyFullBytes = INPUT_POINTER,
}: ModuleOptions) => {
  const live = lazyFallback ? "(call $live)" : "";
  const entries = resultExports.flatMap((name) => {
    const bytes = results[name];
    return bytes === undefined ? [] : [[name, bytes] as const];
  });
  const placed = entries.reduce<{
    readonly at: number;
    readonly items: ReadonlyArray<{ name: ResultExport; at: number; bytes: Uint8Array }>;
  }>(
    (state, [name, bytes]) => ({
      at: align8(state.at + bytes.byteLength) + 8,
      items: [...state.items, { name, at: state.at, bytes }],
    }),
    { at: RESULT_BASE, items: [] },
  );
  const data = placed.items
    .map(({ at, bytes }) => `(data (i32.const ${at}) "${escape(bytes)}")`)
    .join("\n");
  const functions = placed.items
    .map(
      ({ name, at }) =>
        `(func (export "${name}") (param ${params(arities[name])}) (result i32) (i32.const ${at}))`,
    )
    .join("\n");
  const module = binaryen.parseText(`
    (module
      (memory (export "memory") 1)
      (global $closed (mut i32) (i32.const 0))
      (func $live (if (global.get $closed) (then (unreachable))))
      ${data}
      ${lazyFallback ? lazyFallbackData : ""}
      (func (export "sk_alloc") (param i32) (result i32) (i32.const ${allocation}))
      (func (export "sk_free") (param i32 i32))
      (func (export "pdf_core_sha2") (param i32 i32 i32 i32) (result i32)
        ${sha2 ?? ""} (i32.const 1))
      ${results.pdf_core_inspect === undefined ? `(func (export "pdf_core_inspect") (param i32 i32 i32 i32 i32) (result i32) ${live} (i32.const ${lazyFallback ? LAZY_INSPECT_POINTER : 0}))` : ""}
      ${results.pdf_core_signatures === undefined ? `(func (export "pdf_core_signatures") (param i32 i32 i32) (result i32) (i32.const 0))` : ""}
      (func (export "pdf_core_signing_open") (param i32 i32) (result i32) (i32.const ${signingOpen}))
      (func (export "pdf_core_signing_extend") (param i32 i32) (result i32) (i32.const 0))
      (func (export "pdf_core_signing_buffer") (param i32) (result i32) (i32.const ${signingBuffer}))
      (func (export "pdf_core_signing_close") (param i32) ${signingClose ?? ""})
      (func (export "pdf_core_revision_complete") (param i32 i32 i32) (result i32) (i32.const 1))
      (func (export "pdf_core_lazy_open") (param i32 i32 i32 i32) (result i32)
        (global.set $closed (i32.const 0)) (i32.const 1))
      (func (export "pdf_core_lazy_close") (param i32) (global.set $closed (i32.const 1)))
      (func (export "pdf_core_lazy_full_bytes") (param i32) (result i32)
        ${live} (i32.const ${lazyFullBytes}))
      (func (export "pdf_core_lazy_feed") (param i32 i32 i32 i32) (result i32) ${live} (i32.const 1))
      (func (export "pdf_core_lazy_plan") (param i32 i32 i32 i32 i32) (result i32)
        ${live} (i32.const ${lazyFallback ? LAZY_PLAN_POINTER : 0}))
      (func (export "pdf_core_lazy_run") (param i32 i32 i32 i32) (result i32) ${live} (i32.const 0))
      (func (export "pdf_core_lazy_trim") (param i32 i32) (result i32) ${live} (i32.const 0))
      ${functions})
  `);
  const binary = module.emitBinary();
  module.dispose();
  return new WebAssembly.Module(new Uint8Array(binary));
};

const coreWith = (options: ModuleOptions) => {
  const module = resultModule(options);
  const loads = MutableRef.make(0);
  return pooledPdfCore(
    Effect.sync(() => {
      MutableRef.increment(loads);
      return module;
    }),
  ).pipe(Effect.map((core) => ({ core, loads: () => MutableRef.get(loads) })));
};

const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

const expectInvalidResult = <A>(effect: Effect.Effect<A, PdfCoreError>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(false);
    const error = yield* Effect.flip(effect);
    expect(error.code).toBe(PdfCoreErrorCodeValue.invalidResult);
    return error;
  });

const INSPECT_MAGIC = 0x4346_4450;
const TEXT_MAGIC = 0x5854_4450;
const TABLES_MAGIC = 0x4254_4450;
const RENDER_MAGIC = 0x4c52_4450;
const DOCUMENT_MAGIC = 0x4944_4450;
const DIFF_MAGIC = 0x4644_4450;
const FIND_TEXT_MAGIC = 0x5446_4450;
const SIGNATURES_MAGIC = 0x4753_4450;
const OPTIMIZE_RESULT_MAGIC = 0x4f50_4450;
const SPLIT_MAGIC = 0x5453_4450;

const inspectHeader = (pages: number, links: number, texts: number) =>
  new Bytes().u32(INSPECT_MAGIC).u32(4).u32(pages).u32(links).u32(texts).u32(32).u32(32).u32(32);

describe("align8", () => {
  it("aligns past the signed 32-bit boundary without wrapping", () => {
    expect(align8(0)).toBe(0);
    expect(align8(1)).toBe(8);
    expect(align8(0x7fff_ffff)).toBe(0x8000_0000);
    expect(align8(0x8000_0000)).toBe(0x8000_0000);
    expect(align8(0x8000_0001)).toBe(0x8000_0008);
    expect(align8(0xffff_fff9)).toBe(0x1_0000_0000);
  });

  it("rejects aligned offsets beyond the block instead of forming a view", () => {
    const reader = new ResultReader(new ArrayBuffer(64), 0, 64);
    expect(reader.copy(align8(0x7fff_ffff), 1).byteLength).toBe(0);
    expect(reader.valid).toBe(false);
    const ceiling = new ResultReader(new ArrayBuffer(64), 0, 64);
    expect(ceiling.f64s(align8(0xffff_ffff), 1).length).toBe(0);
    expect(ceiling.valid).toBe(false);
  });
});

describe("PDF core result blocks", () => {
  it.effect("decodes a well-formed text block", () =>
    Effect.gen(function* () {
      const payload = new Bytes()
        .u32(TEXT_MAGIC)
        .u32(1)
        .u32(1)
        .u32(2)
        .u32(0)
        .u32(2)
        .text("hi")
        .zeros(6);
      const { core } = yield* coreWith({
        results: { pdf_core_text: withPayload(0, payload) },
      });
      expect(yield* core.text(pdf)).toEqual(["hi"]);
    }),
  );

  it.effect("rejects a page count that does not fit the inspect block", () =>
    Effect.gen(function* () {
      const { core } = yield* coreWith({
        results: { pdf_core_inspect: withPayload(0, inspectHeader(0xffff_ffff, 0, 0)) },
      });
      yield* expectInvalidResult(core.inspect(pdf, { text: false, links: false }));
    }),
  );

  it.effect("rejects an inspect link URI outside the block", () =>
    Effect.gen(function* () {
      const payload = inspectHeader(0, 1, 0)
        .zeros(32)
        .u32(0)
        .u32(1_000_000)
        .u32(4)
        .u32(0)
        .u32(0)
        .u32(0);
      const { core } = yield* coreWith({ results: { pdf_core_inspect: withPayload(0, payload) } });
      yield* expectInvalidResult(core.inspect(pdf, { text: false, links: true }));
    }),
  );

  it.effect("rejects overlapping text offsets and truncated text blocks", () =>
    Effect.gen(function* () {
      const overlapping = new Bytes()
        .u32(TEXT_MAGIC)
        .u32(1)
        .u32(1)
        .u32(0)
        .u32(4)
        .u32(2)
        .text("abcd");
      const truncated = new Bytes().u32(TEXT_MAGIC).u32(1).u32(4).u32(0).u32(0);
      const first = yield* coreWith({ results: { pdf_core_text: withPayload(0, overlapping) } });
      yield* expectInvalidResult(first.core.text(pdf));
      const second = yield* coreWith({ results: { pdf_core_text: withPayload(0, truncated) } });
      yield* expectInvalidResult(second.core.text(pdf));
    }),
  );

  it.effect("rejects a table cell whose text lies outside the blob", () =>
    Effect.gen(function* () {
      const payload = new Bytes()
        .u32(TABLES_MAGIC)
        .u32(2)
        .u32(1)
        .u32(1)
        .u32(0)
        .u32(1)
        .u32(1)
        .u32(1)
        .zeros(32)
        .u32(0)
        .u32(0)
        .u32(0)
        .u32(0)
        .u32(1)
        .u32(1)
        .zeros(32)
        .u32(64)
        .u32(4)
        .u32(0)
        .u32(0)
        .text("cell");
      const { core } = yield* coreWith({ results: { pdf_core_tables: withPayload(0, payload) } });
      yield* expectInvalidResult(core.tables(pdf));
    }),
  );

  it.effect("rejects document annotations that overrun the block", () =>
    Effect.gen(function* () {
      const payload = new Bytes()
        .u32(DOCUMENT_MAGIC)
        .u32(3)
        .u32(0)
        .u32(1000)
        .u32(1)
        .u32(0)
        .u32(0)
        .u32(0);
      const { core } = yield* coreWith({
        results: { pdf_core_document: withPayload(0, payload) },
      });
      yield* expectInvalidResult(core.document(pdf));
    }),
  );

  it.effect("rejects a render blob that escapes its page record", () =>
    Effect.gen(function* () {
      const payload = new Bytes()
        .u32(RENDER_MAGIC)
        .u32(2)
        .u32(1)
        .u32(0)
        .u32(0)
        .u32(0)
        .u32(0)
        .u32(1)
        .f64(0)
        .f64(0)
        .f64(10)
        .f64(10)
        .u32(80)
        .u32(0)
        .u32(0)
        .u32(0)
        .u32(4096)
        .u32(16)
        .zeros(8);
      const { core } = yield* coreWith({ results: { pdf_core_render: withPayload(0, payload) } });
      yield* expectInvalidResult(core.renderPages(pdf));
    }),
  );

  it.effect("rejects find-text quads beyond the block", () =>
    Effect.gen(function* () {
      const payload = new Bytes()
        .u32(FIND_TEXT_MAGIC)
        .u32(3)
        .u32(1)
        .u32(1)
        .u32(0)
        .u32(32)
        .u32(32)
        .u32(0)
        .u32(0)
        .u32(0x10_0000)
        .u32(0)
        .u32(0);
      const { core } = yield* coreWith({
        results: { pdf_core_find_text: withPayload(0, payload) },
      });
      yield* expectInvalidResult(sessionFindText(core));
    }),
  );

  it.effect("rejects a signature subfilter outside the block", () =>
    Effect.gen(function* () {
      const payload = new Bytes()
        .u32(SIGNATURES_MAGIC)
        .u32(2)
        .u32(0)
        .u32(0)
        .u32(1)
        .u32(0)
        .u32(7)
        .u32(0)
        .u32(0)
        .u32(0)
        .zeros(56)
        .u32(4096)
        .u32(8);
      const { core } = yield* coreWith({
        results: { pdf_core_signatures: withPayload(0, payload) },
      });
      yield* expectInvalidResult(core.signatures(pdf, "dictionaries"));
    }),
  );

  it.effect("rejects a table page range that does not fit the page limit", () =>
    Effect.gen(function* () {
      const payload = new Bytes()
        .u32(TABLES_MAGIC)
        .u32(2)
        .u32(1)
        .u32(0)
        .u32(0)
        .u32(0)
        .u32(0)
        .u32(0)
        .zeros(32)
        .u32(0xffff_ffff)
        .u32(0);
      const { core } = yield* coreWith({ results: { pdf_core_tables: withPayload(0, payload) } });
      yield* expectInvalidResult(core.tables(pdf));
    }),
  );

  it.effect("rejects unknown signature failures and subfilters inside the header", () =>
    Effect.gen(function* () {
      const failure = new Bytes().u32(SIGNATURES_MAGIC).u32(2).u32(99).u32(0).u32(0).u32(0);
      const unknown = yield* coreWith({
        results: { pdf_core_signatures: withPayload(0, failure) },
      });
      yield* expectInvalidResult(unknown.core.signatures(pdf, "dictionaries"));
      const header = new Bytes()
        .u32(SIGNATURES_MAGIC)
        .u32(2)
        .u32(0)
        .u32(0)
        .u32(1)
        .u32(0)
        .u32(7)
        .u32(0)
        .u32(0)
        .u32(0)
        .zeros(56)
        .u32(4)
        .u32(4);
      const inside = yield* coreWith({ results: { pdf_core_signatures: withPayload(0, header) } });
      yield* expectInvalidResult(inside.core.signatures(pdf, "dictionaries"));
    }),
  );

  it.effect("rejects a text block without its offset table", () =>
    Effect.gen(function* () {
      const payload = new Bytes().u32(TEXT_MAGIC).u32(1).u32(0).u32(0);
      const { core } = yield* coreWith({ results: { pdf_core_text: withPayload(0, payload) } });
      yield* expectInvalidResult(core.text(pdf));
    }),
  );

  it.effect("rejects inspect sections that start outside the block", () =>
    Effect.gen(function* () {
      const payload = new Bytes()
        .u32(INSPECT_MAGIC)
        .u32(4)
        .u32(0)
        .u32(0)
        .u32(0)
        .u32(32)
        .u32(32)
        .u32(4096);
      const { core } = yield* coreWith({ results: { pdf_core_inspect: withPayload(0, payload) } });
      yield* expectInvalidResult(core.inspect(pdf, { text: false, links: false }));
    }),
  );

  it.effect("rejects overlapping render blobs", () =>
    Effect.gen(function* () {
      const payload = new Bytes()
        .u32(RENDER_MAGIC)
        .u32(2)
        .u32(1)
        .u32(0)
        .u32(0)
        .u32(0)
        .u32(0)
        .u32(2)
        .f64(0)
        .f64(0)
        .f64(10)
        .f64(10)
        .u32(88)
        .u32(0)
        .u32(0)
        .u32(0)
        .u32(0)
        .u32(4)
        .u32(0)
        .u32(4)
        .zeros(8);
      const { core } = yield* coreWith({ results: { pdf_core_render: withPayload(0, payload) } });
      yield* expectInvalidResult(core.renderPages(pdf));
    }),
  );

  it.effect("maps unknown statuses and format versions to INVALID_RESULT", () =>
    Effect.gen(function* () {
      const unknown = yield* coreWith({
        results: { pdf_core_text: withPayload(99, new Bytes().text("unknown")) },
      });
      const error = yield* expectInvalidResult(unknown.core.text(pdf));
      expect(error.status).toBe(99);
      expect(error.message).toBe(pdfCoreErrorMessages["en-US"]["pdfCore.INVALID_RESULT"]);
      const version = yield* coreWith({
        results: { pdf_core_text: withPayload(0, new Bytes().u32(TEXT_MAGIC).u32(9).u32(0)) },
      });
      yield* expectInvalidResult(version.core.text(pdf));
    }),
  );

  it.effect("replaces an instance whose result header claims more bytes than memory holds", () =>
    Effect.gen(function* () {
      const header = new Bytes().u32(0x10_0000).u32(0).finish();
      const { core, loads } = yield* coreWith({ results: { pdf_core_text: header } });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* core.openSigningDocument([pdf], 16);
          yield* expectInvalidResult(core.text(pdf));
          expect((yield* Effect.flip(session.signatures("scan"))).code).toBe(
            PdfCoreErrorCodeValue.documentClosed,
          );
        }),
      );
      expect(yield* core.revisionComplete(pdf, pdf.byteLength)).toBe(true);
      expect(loads()).toBe(3);
    }),
  );

  it.effect("rejects inspect results that do not end with their last section", () =>
    Effect.gen(function* () {
      const whole = yield* coreWith({
        results: { pdf_core_inspect: withPayload(0, inspectHeader(0, 0, 0)) },
      });
      const empty = { text: true, links: false };
      expect((yield* whole.core.inspect(pdf, empty)).pages).toEqual([]);
      for (const extra of [4, 8, 12, 16]) {
        const { core } = yield* coreWith({
          results: { pdf_core_inspect: withPayload(0, inspectHeader(0, 0, 0).zeros(extra)) },
        });
        yield* expectInvalidResult(core.inspect(pdf, empty));
      }
    }),
  );

  it.effect("rejects table results with bytes after the cell text", () =>
    Effect.gen(function* () {
      const header = () => new Bytes().u32(TABLES_MAGIC).u32(2).u32(0).u32(0);
      const whole = yield* coreWith({ results: { pdf_core_tables: withPayload(0, header()) } });
      expect(yield* whole.core.tables(pdf)).toEqual([]);
      const trailing = yield* coreWith({
        results: { pdf_core_tables: withPayload(0, header().zeros(8)) },
      });
      yield* expectInvalidResult(trailing.core.tables(pdf));
      const unclaimed = new Bytes().u32(TABLES_MAGIC).u32(2).u32(0).u32(1).zeros(64);
      const orphan = yield* coreWith({ results: { pdf_core_tables: withPayload(0, unclaimed) } });
      yield* expectInvalidResult(orphan.core.tables(pdf));
    }),
  );

  it.effect("reads table cell text only in the order it was written", () =>
    Effect.gen(function* () {
      const cell = (column: number, textAt: number) => (payload: Bytes) =>
        payload.u32(0).u32(column).u32(1).u32(1).zeros(32).u32(textAt).u32(4).u32(0).u32(0);
      const table = (secondAt: number) => {
        const payload = new Bytes().u32(TABLES_MAGIC).u32(2).u32(1).u32(2);
        payload.u32(0).u32(1).u32(2).u32(2).zeros(32).u32(0).u32(0);
        return cell(1, secondAt)(cell(0, 0)(payload)).text("AAAABBBB");
      };
      const whole = yield* coreWith({ results: { pdf_core_tables: withPayload(0, table(4)) } });
      expect((yield* whole.core.tables(pdf))[0]?.cells.map((item) => item.text)).toEqual([
        "AAAA",
        "BBBB",
      ]);
      const repeated = yield* coreWith({ results: { pdf_core_tables: withPayload(0, table(0)) } });
      yield* expectInvalidResult(repeated.core.tables(pdf));
    }),
  );

  it.effect("rejects text results with bytes after the last page", () =>
    Effect.gen(function* () {
      const header = () => new Bytes().u32(TEXT_MAGIC).u32(1).u32(0).u32(0).u32(0).u32(0);
      const whole = yield* coreWith({ results: { pdf_core_text: withPayload(0, header()) } });
      expect(yield* whole.core.text(pdf)).toEqual([]);
      const trailing = yield* coreWith({
        results: { pdf_core_text: withPayload(0, header().zeros(8)) },
      });
      yield* expectInvalidResult(trailing.core.text(pdf));
    }),
  );

  it.effect("rejects signature reports that overlap names or leave bytes unread", () =>
    Effect.gen(function* () {
      const report = (count: number) =>
        new Bytes().u32(SIGNATURES_MAGIC).u32(2).u32(0).u32(0).u32(count).u32(0);
      const named = (secondAt: number) =>
        report(2)
          .u32(7)
          .zeros(68)
          .u32(184)
          .u32(3)
          .u32(8)
          .zeros(68)
          .u32(secondAt)
          .u32(3)
          .text("onetwo")
          .zeros(2);
      const read = (payload: Bytes) =>
        coreWith({ results: { pdf_core_signatures: withPayload(0, payload) } }).pipe(
          Effect.map(({ core }) => core.signatures(pdf, "dictionaries")),
        );
      expect((yield* yield* read(report(0))).dictionaries).toEqual([]);
      expect((yield* yield* read(named(187))).dictionaries.map((item) => item.subFilter)).toEqual([
        "one",
        "two",
      ]);
      for (const payload of [report(0).zeros(8), named(184), named(187).zeros(8)]) {
        yield* expectInvalidResult(yield* read(payload));
      }
    }),
  );

  it.effect("rejects find-text sections that overlap or leave bytes unread", () =>
    Effect.gen(function* () {
      const header = (pagesAt: number, matchesAt: number) =>
        new Bytes()
          .u32(FIND_TEXT_MAGIC)
          .u32(3)
          .u32(1)
          .u32(0)
          .u32(0)
          .u32(pagesAt)
          .u32(matchesAt)
          .u32(0);
      const whole = yield* coreWith({
        results: { pdf_core_find_text: withPayload(0, header(32, 32)) },
      });
      expect((yield* sessionFindText(whole.core)).matches).toEqual([]);
      for (const payload of [header(0, 32), header(32, 0), header(32, 32).zeros(8)]) {
        const { core } = yield* coreWith({
          results: { pdf_core_find_text: withPayload(0, payload) },
        });
        yield* expectInvalidResult(sessionFindText(core));
      }
    }),
  );

  it.effect("rejects diff reports with bytes after the last page", () =>
    Effect.gen(function* () {
      const header = () => new Bytes().u32(DIFF_MAGIC).u32(2).u32(1).u32(0).u32(0).u32(0).u32(0);
      const whole = yield* coreWith({ results: { pdf_core_diff: withPayload(0, header()) } });
      expect((yield* whole.core.diffPdfs(pdf, pdf)).pages).toEqual([]);
      const trailing = yield* coreWith({
        results: { pdf_core_diff: withPayload(0, header().zeros(4)) },
      });
      yield* expectInvalidResult(trailing.core.diffPdfs(pdf, pdf));
    }),
  );

  it.effect("rejects optimize statistics above 2^53", () =>
    Effect.gen(function* () {
      const payload = new Bytes().u32(OPTIMIZE_RESULT_MAGIC).u32(1);
      Array.from({ length: 24 }, (_, index) =>
        index === 0 ? payload.u32(0).u32(0x20_0000) : payload.u32(0).u32(0),
      );
      const { core } = yield* coreWith({
        results: { pdf_core_optimize: withPayload(0, payload.text("%PDF")) },
      });
      yield* expectInvalidResult(core.optimize(pdf));
    }),
  );

  it.effect("fails a truncated split bundle with a typed error", () =>
    Effect.gen(function* () {
      const payload = new Bytes().u32(SPLIT_MAGIC).u32(2).u32(2).u32(4).text("%PDF");
      const { core } = yield* coreWith({ results: { pdf_core_split: withPayload(0, payload) } });
      yield* expectInvalidResult(core.split(pdf, { kind: "everyPages", pages: 1 }));
    }),
  );

  it.effect("rejects a zero-dimension PNG size", () =>
    Effect.gen(function* () {
      const { core } = yield* coreWith({
        results: { pdf_core_png_size: withPayload(0, new Bytes().u32(0).u32(16)) },
      });
      yield* expectInvalidResult(core.pngSize(pdf));
    }),
  );

  it.effect("rejects book page counts that contradict each other", () =>
    Effect.gen(function* () {
      const { core } = yield* coreWith({
        results: { pdf_core_book: withPayload(0, new Bytes().u32(1).u32(2).text("# x")) },
      });
      yield* expectInvalidResult(core.book(pdf));
    }),
  );
});

describe("PDF core guest pointers", () => {
  const outside = 0xffff_fff0;

  it.effect.each([0, outside, 65_536 - 16])(
    "never writes a signing document through the buffer pointer %i",
    (signingBuffer) =>
      Effect.gen(function* () {
        const { core, loads } = yield* coreWith({ signingBuffer });
        yield* expectInvalidResult(Effect.scoped(core.openSigningDocument([pdf], 16)));
        expect(yield* core.revisionComplete(pdf, pdf.byteLength)).toBe(true);
        expect(loads()).toBe(3);
      }),
  );

  it.effect("replaces an instance that allocates outside its memory", () =>
    Effect.gen(function* () {
      const { core, loads } = yield* coreWith({ allocation: outside });
      yield* expectInvalidResult(core.inspect(pdf, { text: false, links: false }));
      yield* expectInvalidResult(core.sha2("sha256", undefined, new Uint8Array(64)));
      expect(loads()).toBe(4);
    }),
  );

  it.effect.each([0, outside, 65_535])(
    "replaces an instance whose whole-file pointer is %i",
    (lazyFullBytes) =>
      Effect.gen(function* () {
        const { core, loads } = yield* coreWith({ lazyFallback: true, lazyFullBytes });
        yield* expectInvalidResult(
          Effect.scoped(
            Effect.flatMap(core.openLazy(pdfCoreBytesSource(pdf)), (document) =>
              document.inspect({ text: false, links: false }),
            ),
          ),
        );
        expect(loads()).toBe(2);
      }),
  );

  it.effect("keeps the instance when the guest reports exhausted memory", () =>
    Effect.gen(function* () {
      const { core, loads } = yield* coreWith({ allocation: 0 });
      const inspect = Effect.flip(core.inspect(pdf, { text: false, links: false }));
      expect((yield* inspect).code).toBe(PdfCoreErrorCodeValue.memoryExhausted);
      expect((yield* inspect).code).toBe(PdfCoreErrorCodeValue.memoryExhausted);
      expect(loads()).toBe(1);
    }),
  );
});

describe("PDF core memory growth", () => {
  it.effect("reads SHA-2 output from memory the guest grew during the call", () =>
    Effect.gen(function* () {
      const grown = yield* coreWith({ sha2: "(drop (memory.grow (i32.const 1)))" });
      const fixed = yield* coreWith({});
      const input = new Uint8Array(64).fill(7);
      const before = yield* fixed.core.wasmMemoryBytes();
      const expected = yield* fixed.core.sha2("sha256", undefined, input, undefined, false);
      const actual = yield* grown.core.sha2("sha256", undefined, input, undefined, false);
      expect(yield* grown.core.wasmMemoryBytes()).toBeGreaterThan(before);
      expect(actual).toEqual(expected);
    }),
  );
});

describe("PDF core borrows", () => {
  it.effect("never closes a zero signing handle", () =>
    Effect.gen(function* () {
      const { core } = yield* coreWith({ signingOpen: 0, signingClose: "(unreachable)" });
      const exit = yield* Effect.exit(Effect.scoped(core.openSigningDocument([pdf], 16)));
      expect(
        Exit.isFailure(exit) &&
          exit.cause.reasons.some(
            (reason) => Cause.isDieReason(reason) && isWasmTrap(reason.defect),
          ),
      ).toBe(false);
      const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
      expect(error?._tag === "Some" && error.value.code).toBe(
        PdfCoreErrorCodeValue.memoryExhausted,
      );
    }),
  );

  it.effect("reports an empty signing input as an invalid PDF, not exhausted memory", () =>
    Effect.gen(function* () {
      const { core } = yield* coreWith({ signingOpen: 0, signingClose: "(unreachable)" });
      const error = yield* Effect.flip(Effect.scoped(core.openSigningDocument([], 16)));
      expect(error.code).toBe(PdfCoreErrorCodeValue.invalidPdf);
    }),
  );

  it.effect("never enters the guest after a lazy document closes during a fallback read", () =>
    Effect.gen(function* () {
      const { core } = yield* coreWith({ lazyFallback: true });
      const exits = yield* Effect.forEach(
        Array.from({ length: 160 }, (_, delay) => delay),
        (delay) =>
          Effect.gen(function* () {
            const scope = yield* Scope.make();
            const document = yield* core
              .openLazy(pdfCoreBytesSource(pdf))
              .pipe(Scope.provide(scope));
            const [exit] = yield* Effect.all(
              [
                Effect.exit(document.inspect({ text: false, links: false })),
                Effect.andThen(
                  Effect.replicateEffect(Effect.yieldNow, delay, { discard: true }),
                  Scope.close(scope, Exit.void),
                ),
              ],
              { concurrency: "unbounded" },
            ).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1));
            return exit;
          }),
      );
      expect(exits.some(Exit.isSuccess) || exits.some(Exit.isFailure)).toBe(true);
      expect(exits.filter((exit) => Exit.isFailure(exit) && Cause.hasDies(exit.cause))).toEqual([]);
      expect(yield* core.revisionComplete(pdf, pdf.byteLength)).toBe(true);
    }),
  );

  it.effect("releases the instance borrow of failed scoped opens", () =>
    Effect.gen(function* () {
      const { core, loads } = yield* coreWith({});
      const oversized = { size: 1024 * 1024 * 1024, read: () => Effect.die("unused") };
      const failedOpens = Effect.forEach(
        Array.from({ length: 4 }),
        () => Effect.flip(core.openLazy(oversized)),
        { discard: true },
      );
      yield* Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const sibling = yield* core.openLazy(pdfCoreBytesSource(pdf));
          yield* failedOpens;
          expect((yield* sibling.stats).bytesRead).toBe(0);
        }).pipe(Effect.scoped);
        yield* failedOpens;
        yield* TestClock.adjust("31 seconds");
        expect(yield* core.revisionComplete(pdf, pdf.byteLength)).toBe(true);
        expect(loads()).toBe(2);
      }).pipe(Effect.scoped);
    }),
  );
});

const sessionFindText = (core: PdfCoreService) =>
  Effect.scoped(
    Effect.flatMap(core.openSigningDocument([pdf], 0), (session) =>
      session.findText({ query: "a" }),
    ),
  );
