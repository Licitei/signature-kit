import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, layer } from "@effect/vitest";
import { Parsers, parsersFileLayer } from "@signature-kit/engine/parsers";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { WasmTraceMetricNameValue } from "@signature-kit/engine/wasm/config";
import { makeWasmTrace } from "@signature-kit/engine/wasm/trace";
import { makeWasmHost } from "../../dist/wasm/host.js";
import { isWasmTrap } from "../../dist/wasm/instance.js";
import { Traced } from "@signature-kit/engine/rpc";
import { Clock, Effect, Fiber, Layer, Metric, Option, References, Tracer } from "effect";
import { Digest } from "effect/crypto";
import { readFile } from "node:fs/promises";
import { Document, Page, Text, compose } from "../../dist/compose.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import {
  enclosingNamed,
  expectWasmSpanTree,
  recordSpans,
  spanNamed,
  wasmSpans,
} from "./trace-recording.js";

const toolsWasm = new URL("../../dist/wasm/signature-kit.wasm", import.meta.url);

const testLayer = Layer.mergeAll(pdfCoreFileLayer, composeFileLayer, parsersFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);

const composed = compose(Document(Page([Text("Observabilidade do núcleo WebAssembly.")])));

const composedLonger = compose(
  Document(Page([Text("Observabilidade do núcleo WebAssembly. ".repeat(40))]), Page([Text("2")])),
);

const interleaved = <A, E, R>(scenario: Effect.Effect<A, E, R>) =>
  Effect.forEach(
    Array.from({ length: 48 }, (_, index) => index + 1),
    (budget) => Effect.provideService(scenario, References.MaxOpsBeforeYield, budget),
    { discard: true },
  );

const expectOwnOpenBytes = (
  spans: ReadonlyArray<Tracer.Span>,
  sizes: ReadonlyMap<string, number>,
) => {
  const opens = spanNamed(expectWasmSpanTree(spans), "pdf.open");
  expect(opens.length).toBeGreaterThan(0);
  for (const open of opens) {
    const document = enclosingNamed(open, "doc.");
    expect(document).toBeDefined();
    expect(open.attributes.get("signature_kit.wasm.bytes")).toBe(sizes.get(document?.name ?? ""));
  }
};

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
  const host = makeWasmHost();
  return { core, counter, deflate, host, trace: makeWasmTrace(core, host) };
});

it.effect("records nothing and allocates no trace buffer without a tracing backend", () =>
  Effect.gen(function* () {
    const { core, counter, deflate, trace } = yield* rawCore;
    expect(yield* trace.run(deflate)).not.toBe(0);
    expect(counter.calls).toBe(0);
    expect(core.sk_trace_drain()).toBe(0);
  }),
);

it.effect("emits WASM phases under the calling span and discards a trapped call's records", () =>
  Effect.gen(function* () {
    const { core, counter, deflate, trace } = yield* rawCore;
    const { spans } = yield* recordSpans(trace.run(deflate));
    const [deflated] = spanNamed(expectWasmSpanTree(spans), "flate.deflate");
    expect(deflated?.attributes.get("signature_kit.wasm.bytes")).toBe(14 * 512);
    expect(counter.calls).toBeGreaterThan(0);
    const trapped = yield* recordSpans(
      trace.run(
        () => core.pdf_core_deflate(0xffff_fff0, 64),
        () => "trapped" as const,
      ),
    ).pipe(Effect.flip);
    expect(trapped).toBe("trapped");
    const resumed = makeWasmTrace(core);
    const after = yield* recordSpans(resumed.run(deflate));
    const wasm = expectWasmSpanTree(after.spans);
    expect(wasm.map((span) => span.name)).toEqual(["wasm.flate.deflate"]);
    expect(wasm[0]?.attributes.get("signature_kit.wasm.bytes")).toBe(14 * 512);
    expect(core.sk_trace_drain()).not.toBe(0);
    const before = counter.calls;
    expect(yield* resumed.run(deflate)).not.toBe(0);
    expect(counter.calls).toBe(before);
    expect(core.sk_trace_drain()).toBe(0);
  }),
);

it.effect("poisons the host before a trap is translated and refuses every later entry", () =>
  Effect.gen(function* () {
    const { core, counter, deflate, host, trace } = yield* rawCore;
    expect(Option.isSome(host.enter(() => 1))).toBe(true);
    const poisonedAtTranslation = yield* recordSpans(
      trace.run(
        () => core.pdf_core_deflate(0xffff_fff0, 64),
        () => host.poisoned(),
      ),
    ).pipe(Effect.flip);
    expect(poisonedAtTranslation).toBe(true);
    const entered: Array<number> = [];
    host.release(() => entered.push(1));
    expect(Option.isNone(host.enter(() => entered.push(2)))).toBe(true);
    expect(entered).toEqual([]);
    const before = counter.calls;
    const refused = yield* trace.run(deflate, (cause) => cause).pipe(Effect.flip);
    expect(isWasmTrap(refused)).toBe(true);
    expect(counter.calls).toBe(before);
    expect(host.poisoned()).toBe(true);
  }),
);

it.effect("reads trace records after the traced call grows WebAssembly memory", () =>
  Effect.gen(function* () {
    const { core, deflate, trace } = yield* rawCore;
    const before = core.memory.buffer.byteLength;
    const { spans } = yield* recordSpans(
      trace.run(() => {
        core.memory.grow(4);
        return deflate();
      }),
    );
    expect(core.memory.buffer.byteLength).toBeGreaterThan(before);
    expect(spanNamed(expectWasmSpanTree(spans), "flate.deflate")).toHaveLength(1);
  }),
);

it.effect("never records a native-tracer call that interleaves with a traced call", () =>
  Effect.gen(function* () {
    const { core, counter, trace } = yield* rawCore;
    const small = () => {
      const input = new TextEncoder().encode("signature-kit");
      const pointer = core.sk_alloc(input.length) >>> 0;
      new Uint8Array(core.memory.buffer, pointer, input.length).set(input);
      const block = core.pdf_core_deflate(pointer, input.length) >>> 0;
      core.sk_free(pointer, input.length);
      core.sk_free(block, new DataView(core.memory.buffer).getUint32(block, true));
      return block;
    };
    const forwarding = Tracer.make({ span: (options) => Tracer.nativeTracer.span(options) });
    const traced = trace
      .run(small)
      .pipe(Effect.withSpan("test.operation"), Effect.provideService(Tracer.Tracer, forwarding));
    const samples: number[] = [];
    for (const tracedFirst of [true, false]) {
      for (const budget of [1, 2, 3, 4]) {
        for (const delay of Array.from({ length: 16 }, (_, index) => index)) {
          counter.calls = 0;
          const native = Effect.andThen(
            Effect.forEach(Array.from({ length: delay }), () => Effect.void, { discard: true }),
            trace.run(small),
          );
          yield* Effect.all(tracedFirst ? [traced, native] : [native, traced], {
            concurrency: "unbounded",
          }).pipe(Effect.provideService(References.MaxOpsBeforeYield, budget));
          samples.push(counter.calls);
        }
      }
    }
    expect(new Set(samples)).toEqual(new Set([2]));
    yield* trace.run(small);
    expect(core.sk_trace_drain()).toBe(0);
  }),
);

it.effect("records nothing while the tracer is disabled for the calling fiber", () =>
  Effect.gen(function* () {
    const { core, counter, deflate, trace } = yield* rawCore;
    const { spans } = yield* recordSpans(
      trace.run(deflate).pipe(Effect.provideService(References.TracerEnabled, false)),
    );
    expect(wasmSpans(spans)).toHaveLength(0);
    expect(counter.calls).toBe(0);
    expect(core.sk_trace_drain()).toBe(0);
  }),
);

it.effect("resolves sanitizing and delegating tracers to the tracer that exports", () =>
  Effect.gen(function* () {
    const { core, counter, deflate, trace } = yield* rawCore;
    for (const wrapped of [
      Traced.sanitizingTracer(Tracer.nativeTracer),
      Traced.delegatingTracer(() => Traced.sanitizingTracer(Tracer.nativeTracer)),
    ]) {
      yield* trace
        .run(deflate)
        .pipe(Effect.withSpan("test.operation"), Effect.provideService(Tracer.Tracer, wrapped));
    }
    expect(counter.calls).toBe(0);
    expect(core.sk_trace_drain()).toBe(0);
    const spans: Tracer.Span[] = [];
    const recording = Tracer.make({
      span: (options) => {
        const span = Tracer.nativeTracer.span(options);
        spans.push(span);
        return span;
      },
    });
    yield* trace.run(deflate).pipe(
      Effect.withSpan("test.operation"),
      Effect.provideService(
        Tracer.Tracer,
        Traced.delegatingTracer(() => Traced.sanitizingTracer(recording)),
      ),
    );
    expect(spanNamed(expectWasmSpanTree(spans), "flate.deflate")).toHaveLength(1);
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
      expect(
        xref !== undefined &&
          Option.isSome(xref.parent) &&
          xref.parent.value.spanId === open?.spanId,
      ).toBe(true);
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

  test.effect("keeps each concurrent document's WASM spans under its own operation", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const first = yield* composed;
      const second = yield* composedLonger;
      expect(first.byteLength).not.toBe(second.byteLength);
      const sizes = new Map([
        ["doc.first", first.byteLength],
        ["doc.second", second.byteLength],
      ]);
      yield* interleaved(
        Effect.gen(function* () {
          const { spans } = yield* recordSpans(
            Effect.all(
              [
                core
                  .inspect(first, { text: true, links: false })
                  .pipe(Effect.withSpan("doc.first")),
                core
                  .inspect(second, { text: true, links: false })
                  .pipe(Effect.withSpan("doc.second")),
              ],
              { concurrency: 2 },
            ),
          );
          expectOwnOpenBytes(spans, sizes);
          expect(spanNamed(wasmSpans(spans), "pdf.open")).toHaveLength(2);
        }),
      );
    }),
  );

  test.effect("never carries an interrupted call's records into the next operation", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const first = yield* composed;
      const second = yield* composedLonger;
      const sizes = new Map([["doc.next", second.byteLength]]);
      yield* Effect.forEach(
        [1, 2, 4, 8, 16],
        (interruptAfter) =>
          interleaved(
            Effect.gen(function* () {
              const { spans } = yield* recordSpans(
                Effect.gen(function* () {
                  const fiber = yield* Effect.forkChild(
                    core
                      .inspect(first, { text: true, links: false })
                      .pipe(Effect.withSpan("doc.interrupted")),
                  );
                  for (const _yields of Array.from({ length: interruptAfter }, (_, index) => index))
                    yield* Effect.yieldNow;
                  yield* Fiber.interrupt(fiber);
                  yield* core
                    .inspect(second, { text: true, links: false })
                    .pipe(Effect.withSpan("doc.next"));
                }),
              );
              const next = wasmSpans(spans).filter(
                (span) => enclosingNamed(span, "doc.")?.name === "doc.next",
              );
              expect(spanNamed(next, "pdf.open")).toHaveLength(1);
              expectOwnOpenBytes(next, sizes);
            }),
          ),
        { discard: true },
      );
    }),
  );

  test.effect("keeps a native-tracer revision check out of the next traced operation", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const first = yield* composed;
      const second = yield* composedLonger;
      yield* recordSpans(core.inspect(first, { text: true, links: false }));
      expect(yield* core.revisionComplete(second, second.byteLength)).toBe(true);
      const { spans } = yield* recordSpans(
        core.inspect(first, { text: true, links: false }).pipe(Effect.withSpan("doc.first")),
      );
      expectOwnOpenBytes(spans, new Map([["doc.first", first.byteLength]]));
      expect(spanNamed(wasmSpans(spans), "pdf.open")).toHaveLength(1);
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
