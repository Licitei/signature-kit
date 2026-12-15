import { WasmSpanSchema } from "@signature-kit/engine/wasm/trace";
import { Effect, Option, Tracer } from "effect";
import { expect } from "vitest";

export const recordSpans = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const spans: Tracer.Span[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = Tracer.nativeTracer.span(options);
      spans.push(span);
      return span;
    },
  });
  return effect.pipe(
    Effect.withSpan("test.operation"),
    Effect.provideService(Tracer.Tracer, tracer),
    Effect.map((value) => ({ value, spans })),
  );
};

const wasmNames = new Set(WasmSpanSchema.literals.map((name) => `wasm.${name}`));

const ended = (span: Tracer.Span) => {
  expect(span.status._tag).toBe("Ended");
  return span.status._tag === "Ended" ? span.status : { startTime: 0n, endTime: 0n };
};

export const parentOf = (span: Tracer.Span): Tracer.Span | undefined =>
  Option.isSome(span.parent) && span.parent.value._tag === "Span" ? span.parent.value : undefined;

export const wasmSpans = (spans: ReadonlyArray<Tracer.Span>) =>
  spans.filter((span) => span.name.startsWith("wasm."));

export const expectWasmSpanTree = (spans: ReadonlyArray<Tracer.Span>) => {
  const wasm = wasmSpans(spans);
  expect(wasm.length).toBeGreaterThan(0);
  for (const span of wasm) {
    expect(wasmNames.has(span.name)).toBe(true);
    const own = ended(span);
    expect(own.endTime).toBeGreaterThanOrEqual(own.startTime);
    for (const [key, value] of span.attributes) {
      expect(key).toMatch(/^signature_kit\.wasm\.[a-z_]+$/);
      expect(typeof value).toBe("number");
    }
    const parent = parentOf(span);
    expect(parent).toBeDefined();
    if (parent?.name.startsWith("wasm.") === true) {
      const outer = ended(parent);
      expect(own.startTime).toBeGreaterThanOrEqual(outer.startTime);
      expect(own.endTime).toBeLessThanOrEqual(outer.endTime);
    }
    let ancestor = parent;
    while (ancestor !== undefined && ancestor.name !== "test.operation") {
      ancestor = parentOf(ancestor);
    }
    expect(ancestor?.name).toBe("test.operation");
  }
  return wasm;
};

export const spanNamed = (spans: ReadonlyArray<Tracer.Span>, name: string) =>
  spans.filter((span) => span.name === `wasm.${name}`);

export const enclosingNamed = (span: Tracer.Span, prefix: string) => {
  let ancestor = parentOf(span);
  while (ancestor !== undefined && !ancestor.name.startsWith(prefix)) {
    ancestor = parentOf(ancestor);
  }
  return ancestor;
};
