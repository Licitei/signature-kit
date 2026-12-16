import { expect, it } from "@effect/vitest";
import binaryen from "binaryen";
import { Context, Effect, Layer } from "effect";
import { describe } from "vitest";
import { Parsers, parsersModuleLayer } from "../../dist/wasm/parsers.js";
import { parsersErrorMessages } from "../../dist/wasm/config.js";

const CSV = 1;
const DOCX = 3;
const RTF = 4;
const SCAN_XML = 9;
const ZIP_LIST = 10;
const PROBE = 512;
const XML_UNKNOWN = 3072;
const RTF_FAILED = 3584;
const UNKNOWN_STATUS = 3840;

const u32 = (value: number) => [
  value & 0xff,
  (value >>> 8) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 24) & 0xff,
];
const text = (value: string) => {
  const bytes = [...new TextEncoder().encode(value)];
  return [...u32(bytes.length), ...bytes];
};
const block = (status: number, payload: ReadonlyArray<number>) => [
  ...u32(8 + payload.length),
  ...u32(status),
  ...payload,
];
const escape = (data: ReadonlyArray<number>) =>
  data.map((byte) => `\\${byte.toString(16).padStart(2, "0")}`).join("");

const parsersModule = (
  arity = 3,
  { allocation = 1024, trapOnFree = false }: { allocation?: number; trapOnFree?: boolean } = {},
) => {
  const parameters = Array.from({ length: arity }, () => "i32").join(" ");
  const module = binaryen.parseText(`
    (module
      (memory (export "memory") 1)
      (global $calls (mut i32) (i32.const 0))
      (global $frees (mut i32) (i32.const 0))
      (global $trapped (mut i32) (i32.const 0))
      (data (i32.const ${PROBE}) "${escape(block(0, [...u32(0), ...u32(0)]))}")
      (data (i32.const ${XML_UNKNOWN}) "${escape(block(0, [...u32(1), ...u32(9), ...u32(0)]))}")
      (data (i32.const ${RTF_FAILED}) "${escape(block(1, text("rtf.INVALID_HEADER")))}")
      (data (i32.const ${UNKNOWN_STATUS}) "${escape(block(7, []))}")
      (func $live (if (global.get $trapped) (then (unreachable))))
      (func (export "sk_alloc") (param i32) (result i32) (call $live) (i32.const ${allocation}))
      (func (export "sk_free") (param i32 i32)
        (call $live)
        ${trapOnFree ? "(global.set $trapped (i32.const 1)) (unreachable)" : ""}
        (global.set $frees (i32.add (global.get $frees) (i32.const 1))))
      (func (export "parsers_run") (param ${parameters}) (result i32)
        (call $live)
        (global.set $calls (i32.add (global.get $calls) (i32.const 1)))
        (if (i32.eq (local.get 0) (i32.const ${CSV}))
          (then (global.set $trapped (i32.const 1)) (unreachable)))
        (if (i32.eq (local.get 0) (i32.const ${ZIP_LIST}))
          (then (return (i32.const 0xfffc))))
        (if (i32.eq (local.get 0) (i32.const ${SCAN_XML}))
          (then (return (i32.const ${XML_UNKNOWN}))))
        (if (i32.eq (local.get 0) (i32.const ${DOCX}))
          (then (return (i32.const ${UNKNOWN_STATUS}))))
        (if (i32.eq (local.get 0) (i32.const ${RTF}))
          (then (return (i32.const ${RTF_FAILED}))))
        (i32.store (i32.const ${PROBE + 8}) (global.get $calls))
        (i32.store (i32.const ${PROBE + 12}) (global.get $frees))
        (i32.const ${PROBE})))
  `);
  const binary = module.emitBinary();
  module.dispose();
  return new WebAssembly.Module(new Uint8Array(binary));
};

const build = (module: WebAssembly.Module) =>
  Effect.map(Layer.build(parsersModuleLayer(module)), (context) => Context.get(context, Parsers));

const fixture = Effect.gen(function* () {
  const api = yield* build(parsersModule());
  const probe = api.writeCsv([]).pipe(
    Effect.map((value) => {
      const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
      return { calls: view.getUint32(0, true), frees: view.getUint32(4, true) };
    }),
  );
  return { api, probe };
});

const document = new Uint8Array([1, 2, 3]);

describe("parsers WebAssembly host", () => {
  it.effect("fails a trap with a typed error and continues on a fresh instance", () =>
    Effect.gen(function* () {
      const { api, probe } = yield* fixture;
      expect(yield* probe).toMatchObject({ calls: 1, frees: 0 });
      const error = yield* Effect.flip(api.parseCsv(document));
      expect(error.code).toBe("invalidResult");
      expect(yield* probe).toMatchObject({ calls: 1, frees: 0 });
    }).pipe(Effect.scoped),
  );

  it.effect("quarantines an out-of-bounds result header and discards the instance", () =>
    Effect.gen(function* () {
      const { api, probe } = yield* fixture;
      expect((yield* probe).calls).toBe(1);
      expect((yield* Effect.flip(api.zipList(document))).code).toBe("invalidResult");
      expect(yield* probe).toMatchObject({ calls: 1, frees: 0 });
    }).pipe(Effect.scoped),
  );

  it.effect("rejects an unknown wire tag without discarding a healthy instance", () =>
    Effect.gen(function* () {
      const { api, probe } = yield* fixture;
      expect((yield* probe).calls).toBe(1);
      expect((yield* Effect.flip(api.scanXml(document))).code).toBe("invalidResult");
      expect(yield* probe).toMatchObject({ calls: 3, frees: 4 });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the instance and frees both blocks on a parser failure code", () =>
    Effect.gen(function* () {
      const { api, probe } = yield* fixture;
      expect((yield* probe).calls).toBe(1);
      expect((yield* Effect.flip(api.parseRtf(document))).code).toBe("rtf.INVALID_HEADER");
      expect(yield* probe).toMatchObject({ calls: 3, frees: 4 });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the instance and frees both blocks on an unknown status", () =>
    Effect.gen(function* () {
      const { api, probe } = yield* fixture;
      expect((yield* probe).calls).toBe(1);
      expect((yield* Effect.flip(api.parseDocx(document))).code).toBe("invalidResult");
      expect(yield* probe).toMatchObject({ calls: 3, frees: 4 });
    }).pipe(Effect.scoped),
  );

  it.effect("fails with a typed error when releasing a block traps", () =>
    Effect.gen(function* () {
      const api = yield* build(parsersModule(3, { trapOnFree: true }));
      expect((yield* Effect.flip(api.writeCsv([]))).code).toBe("invalidResult");
      expect((yield* Effect.flip(api.writeCsv([]))).code).toBe("invalidResult");
    }).pipe(Effect.scoped),
  );

  it.effect("poisons the instance when the allocator returns memory out of bounds", () =>
    Effect.gen(function* () {
      const api = yield* build(parsersModule(3, { allocation: 0xffff }));
      expect((yield* Effect.flip(api.parseRtf(document))).code).toBe("invalidResult");
    }).pipe(Effect.scoped),
  );

  it.effect("names the rejected schema and keeps the localized message", () =>
    Effect.gen(function* () {
      const { api } = yield* fixture;
      const cases = [
        [Effect.flip(api.parseCsv(document, JSON.parse('{ "delimiter": "x" }'))), "CsvOptions"],
        [Effect.flip(api.parseCsv(JSON.parse('"text"'))), "ParserBytes"],
        [Effect.flip(api.zipReadEntry(document, JSON.parse("7"))), "ZipEntryName"],
        [Effect.flip(api.zipCreate(JSON.parse('[{ "name": 1 }]'))), "ZipCreateEntries"],
        [Effect.flip(api.writeCsv(JSON.parse("[[1]]"))), "CsvWriteRows"],
      ] as const;
      for (const [effect, schemaName] of cases) {
        const error = yield* effect;
        expect(error).toMatchObject({ code: "invalidOptions", schemaName });
        expect(error.issueMessage).toEqual(expect.any(String));
        expect(error.issueMessage).not.toContain("[object Object]");
        expect(error.message).toBe(parsersErrorMessages["en-US"].invalidOptions);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a wrong-arity export with the typed load error", () =>
    Effect.gen(function* () {
      const api = yield* build(parsersModule(2));
      expect((yield* Effect.flip(api.writeCsv([]))).code).toBe("wasmLoadFailed");
    }).pipe(Effect.scoped),
  );
});
