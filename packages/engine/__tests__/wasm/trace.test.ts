import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, layer } from "@effect/vitest";
import { Parsers, parsersFileLayer } from "@signature-kit/engine/parsers";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { WasmTraceMetricNameValue } from "@signature-kit/engine/wasm/config";
import { makeWasmTrace } from "@signature-kit/engine/wasm/trace";
import { Clock, Effect, Layer, Metric, Option, Tracer } from "effect";
import { Digest } from "effect/crypto";
import { readFile } from "node:fs/promises";
import { Document, Page, Text, compose } from "../../dist/compose.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { expectWasmSpanTree, recordSpans, spanNamed, wasmSpans } from "./trace-recording.js";

const toolsWasm = new URL("../../dist/wasm/signature-kit.wasm", import.meta.url);

const testLayer = Layer.mergeAll(pdfCoreFileLayer, composeFileLayer, parsersFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);

const composed = compose(Document(Page([Text("Observabilidade do núcleo WebAssembly.")])));

interface DeflateExports {
  readonly memory: WebAssembly.Memory;
  readonly sk_alloc: (length: number) => number;
  readonly sk_free: (pointer: number, length: number) => void;
  readonly sk_trace_enable: (level: number) => void;
  readonly sk_trace_drain: () => number;
  readonly pdf_core_deflate: (pointer: number, length: number) => number;
}

const isDeflateExports = (
  value: WebAssembly.Exports,
): value is WebAssembly.Exports & DeflateExports =>
  value.memory instanceof WebAssembly.Memory &&
  ["sk_alloc", "sk_free", "sk_trace_enable", "sk_trace_drain", "pdf_core_deflate"].every(
    (name) => typeof value[name] === "function",
  );

const deflateExports = (instance: WebAssembly.Instance): DeflateExports => {
  const exports = instance.exports;
  if (!isDeflateExports(exports)) return expect.unreachable("tools wasm lacks the trace ABI");
  return exports;
};

const rawCore = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const counter = { calls: 0 };
  const module = yield* Effect.promise(async () => WebAssembly.compile(await readFile(toolsWasm)));
  const instance = yield* Effect.promise(() =>
    WebAssembly.instantiate(module, {
      env: {
        sk_trace_now: () => {
          counter.calls++;
          return clock.currentTimeNanosUnsafe();
        },
      },
    }),
  );
  const core = deflateExports(instance);
  const deflate = () => {
    const input = new TextEncoder().encode("signature-kit ".repeat(512));
    const pointer = core.sk_alloc(input.length) >>> 0;
    new Uint8Array(core.memory.buffer, pointer, input.length).set(input);
    const block = core.pdf_core_deflate(pointer, input.length) >>> 0;
    core.sk_free(pointer, input.length);
    core.sk_free(block, new DataView(core.memory.buffer).getUint32(block, true));
    return block;
  };
  return { core, counter, deflate, trace: makeWasmTrace(core) };
});

it.effect("records nothing and allocates no trace buffer without a tracing backend", () =>
  Effect.gen(function* () {
    const { core, counter, deflate, trace } = yield* rawCore;
    expect(yield* trace.run(Effect.sync(deflate))).not.toBe(0);
    expect(counter.calls).toBe(0);
    expect(core.sk_trace_drain()).toBe(0);
  }),
);

it.effect("emits WASM phases under the calling span and stops recording after a real trap", () =>
  Effect.gen(function* () {
    const { core, counter, deflate, trace } = yield* rawCore;
    const { spans } = yield* recordSpans(trace.run(Effect.sync(deflate)));
    const [deflated] = spanNamed(expectWasmSpanTree(spans), "flate.deflate");
    expect(deflated?.attributes.get("signature_kit.wasm.bytes")).toBe(14 * 512);
    expect(counter.calls).toBeGreaterThan(0);
    const trapped = yield* recordSpans(
      trace.run(
        Effect.try({
          try: () => core.pdf_core_deflate(0xffff_fff0, 64),
          catch: () => "trapped" as const,
        }),
      ),
    ).pipe(Effect.flip);
    expect(trapped).toBe("trapped");
    const before = counter.calls;
    const after = yield* recordSpans(trace.run(Effect.sync(deflate)));
    expect(wasmSpans(after.spans)).toHaveLength(0);
    expect(counter.calls).toBe(before);
    expect(core.sk_trace_drain()).toBe(0);
  }),
);

layer(testLayer)("WASM interior telemetry", (test) => {
  test.effect("nests PDF core phases under the operation span with counters and metrics", () =>
    Effect.gen(function* () {
      const pdf = yield* composed;
      const core = yield* PdfCore;
      const { spans } = yield* recordSpans(core.inspect(pdf, { text: true, links: false }));
      const wasm = expectWasmSpanTree(spans);
      const [open] = spanNamed(wasm, "pdf.open");
      expect(open?.attributes.get("signature_kit.wasm.bytes")).toBe(pdf.byteLength);
      const [xref] = spanNamed(wasm, "pdf.xref");
      expect(xref !== undefined && Option.isSome(xref.parent) && xref.parent.value === open).toBe(
        true,
      );
      expect(spanNamed(wasm, "pdf.inspect")[0]?.attributes.get("signature_kit.wasm.pages")).toBe(1);
      expect(spanNamed(wasm, "flate.inflate").length).toBeGreaterThan(0);
      const snapshot = yield* Metric.snapshot;
      expect(
        snapshot.some(
          (metric) =>
            metric.id === WasmTraceMetricNameValue.spanDuration &&
            metric.attributes?.["wasm.span"] === "pdf.open",
        ),
      ).toBe(true);
    }),
  );

  test.effect("keeps detail spans out at the Info trace level", () =>
    Effect.gen(function* () {
      const pdf = yield* composed;
      const core = yield* PdfCore;
      const { spans } = yield* recordSpans(core.inspect(pdf, { text: true, links: false })).pipe(
        Effect.provideService(Tracer.MinimumTraceLevel, "Info"),
      );
      const names = new Set(expectWasmSpanTree(spans).map((span) => span.name));
      expect(names.has("wasm.pdf.open")).toBe(true);
      expect(names.has("wasm.flate.inflate")).toBe(false);
      expect(names.has("wasm.crypto.digest")).toBe(false);
    }),
  );

  test.effect("traces compose layout, paint and font subsetting", () =>
    Effect.gen(function* () {
      const { spans } = yield* recordSpans(composed);
      const names = new Set(expectWasmSpanTree(spans).map((span) => span.name));
      for (const name of ["wasm.compose.layout", "wasm.compose.paint", "wasm.font.subset"]) {
        expect(names.has(name)).toBe(true);
      }
    }),
  );

  test.effect("traces ZIP writing and reading in the parsers engine", () =>
    Effect.gen(function* () {
      const parsers = yield* Parsers;
      const csv = new TextEncoder().encode("name,amount\nAlice,42");
      const { spans } = yield* recordSpans(
        Effect.flatMap(parsers.zipCreate([{ name: "items.csv", parts: [csv] }]), (bundle) =>
          parsers.zipExtract(bundle),
        ),
      );
      const wasm = expectWasmSpanTree(spans);
      expect(spanNamed(wasm, "zip.write")[0]?.attributes.get("signature_kit.wasm.entries")).toBe(1);
      expect(spanNamed(wasm, "zip.read")[0]?.attributes.get("signature_kit.wasm.entries")).toBe(1);
    }),
  );
});
