import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import {
  classifyUnsupportedFeature,
  createEventEmitter,
  ENGINE_VERSION,
  eventsLayer,
  observeParser,
  SignatureKitEventSchema,
  toByteBucket,
  toEventErrorCode,
  toPageBucket,
} from "../src/events.js";
import type { SignatureKitEvent, SignatureKitEventInput } from "../src/events.js";

type Input<Type extends SignatureKitEventInput["type"]> = Extract<
  SignatureKitEventInput,
  { readonly type: Type }
>;

const parsed = (operationId: string, timestamp = 1_000): Input<"parser.parsed"> => ({
  type: "parser.parsed",
  operationId,
  timestamp,
  durationMs: 12,
  format: "pdf",
  byteBucket: "<100KB",
  diagnosticCodes: [],
});

const failed = (operationId: string, timestamp = 1_000): Input<"pdf.signFailed"> => ({
  type: "pdf.signFailed",
  operationId,
  timestamp,
  durationMs: 40,
  format: "pades",
  code: "wrongPassword",
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const collect = (config: Omit<Parameters<typeof createEventEmitter>[0], "onEvent"> = {}) => {
  const events: SignatureKitEvent[] = [];
  const emitter = createEventEmitter({ ...config, onEvent: (event) => events.push(event) });
  return { events, emitter };
};

describe("privacy-preserving events", () => {
  it("buckets parser input before the worker transfer detaches it", async () => {
    const bytes = new Uint8Array(256 * 1024);
    const events: SignatureKitEvent[] = [];
    const transfer = Effect.sync(() => {
      structuredClone(bytes, { transfer: [bytes.buffer] });
    });
    await Effect.runPromise(
      observeParser(transfer, "pdf", bytes).pipe(
        Effect.provide(eventsLayer({ sampleRate: 1, onEvent: (event) => events.push(event) })),
      ),
    );
    expect(bytes.byteLength).toBe(0);
    expect(events).toMatchObject([{ type: "parser.parsed", byteBucket: "100KB-1MB" }]);
  });

  it("rejects events that carry anything outside the closed contract", () => {
    const decode = Schema.decodeUnknownOption(SignatureKitEventSchema, {
      onExcessProperty: "error",
    });
    const event = {
      ...parsed("op-1"),
      schemaVersion: 1,
      engineVersion: ENGINE_VERSION,
    };
    expect(decode(event)._tag).toBe("Some");
    for (const leak of [
      { fileName: "contrato-joao-silva.pdf" },
      { reason: "senha incorreta para 123.456.789-09" },
      { sha256: "a".repeat(64) },
      { issuer: "AC Certisign RFB G5" },
      { url: "https://ocsp.example/check" },
      { stack: "Error: at parse (file.ts:1)" },
      { query: "proposta preço" },
      { byteLength: 18_231 },
      { pageCount: 7 },
    ]) {
      expect(decode({ ...event, ...leak })._tag, JSON.stringify(leak)).toBe("None");
    }
    expect(decode({ ...event, format: "contrato.pdf" })._tag).toBe("None");
    expect(decode({ ...event, byteBucket: "18231" })._tag).toBe("None");
    expect(decode({ ...event, operationId: "João Silva" })._tag).toBe("None");
    expect(decode({ ...event, appVersion: "build for joao@example.com" })._tag).toBe("None");
    expect(
      decode({ ...failed("op-2"), schemaVersion: 1, engineVersion: ENGINE_VERSION, code: "boom" })
        ._tag,
    ).toBe("None");
  });

  it("buckets sizes and page counts instead of reporting exact values", () => {
    expect(
      [0, 102_399, 102_400, 1_048_575, 1_048_576, 5_242_880, 20_971_519, 20_971_520].map(
        toByteBucket,
      ),
    ).toEqual(["<100KB", "<100KB", "100KB-1MB", "100KB-1MB", "1-5MB", "5-20MB", "5-20MB", ">20MB"]);
    expect([0, 1, 2, 5, 6, 20, 21, 100, 101].map(toPageBucket)).toEqual([
      "1",
      "1",
      "2-5",
      "2-5",
      "6-20",
      "6-20",
      "21-100",
      "21-100",
      ">100",
    ]);
  });

  it("maps raw PDF feature strings to closed codes", () => {
    expect(classifyUnsupportedFeature("XFA form (dynamic)")).toBe("xfa");
    expect(classifyUnsupportedFeature("/JBIG2Decode filter")).toBe("jbig2");
    expect(classifyUnsupportedFeature("JPXDecode")).toBe("jpx");
    expect(classifyUnsupportedFeature("Type3 font 'Contrato João'")).toBe("type3Font");
    expect(classifyUnsupportedFeature("RichMedia annotation")).toBe("multimedia");
    expect(classifyUnsupportedFeature("Standard security handler (encrypted)")).toBe("encryption");
    expect(classifyUnsupportedFeature("Proposta de Maria, CPF 123.456.789-09")).toBe("other");
    expect(classifyUnsupportedFeature("")).toBe("other");
  });

  it("maps typed failures to closed error codes", () => {
    expect(toEventErrorCode({ _tag: "LocalError", code: "wrongPassword" })).toBe("wrongPassword");
    expect(toEventErrorCode({ _tag: "ComposeError", code: "invalidDocument" })).toBe(
      "invalidDocument",
    );
    expect(toEventErrorCode({ code: "a secret reason" })).toBe("unexpected");
    expect(toEventErrorCode(new Error("boom"))).toBe("unexpected");
  });

  it("injects versions, drops invalid events and samples successes by operation", async () => {
    const all = collect({ sampleRate: 1, appVersion: "4.2.0" });
    expect(all.emitter.emit(parsed("op-a"))).toBe(true);
    await tick();
    expect(all.events[0]).toMatchObject({
      schemaVersion: 1,
      engineVersion: ENGINE_VERSION,
      appVersion: "4.2.0",
      type: "parser.parsed",
    });
    expect(
      Reflect.apply(all.emitter.emit, all.emitter, [{ ...parsed("op-b"), format: "contrato.pdf" }]),
    ).toBe(false);

    const unsafeApp = collect({ sampleRate: 1, appVersion: "joao@example.com" });
    unsafeApp.emitter.emit(parsed("op-c"));
    await tick();
    expect(unsafeApp.events).toHaveLength(1);
    expect(unsafeApp.events[0]?.appVersion).toBeUndefined();

    const none = collect({ sampleRate: 0 });
    expect(none.emitter.emit(parsed("op-d"))).toBe(false);
    expect(none.emitter.emit(failed("op-d"))).toBe(true);

    const ids = Array.from({ length: 2000 }, (_, index) => `op-${index}`);
    const half = collect({ sampleRate: 0.5, maxEventsPerMinute: 10_000 });
    const kept = ids.filter((id, index) => half.emitter.emit(parsed(id, index * 10)));
    expect(kept.length).toBeGreaterThan(850);
    expect(kept.length).toBeLessThan(1150);
    const again = collect({ sampleRate: 0.5, maxEventsPerMinute: 10_000 });
    expect(ids.filter((id, index) => again.emitter.emit(parsed(id, index * 10)))).toEqual(kept);

    const defaults = collect({ maxEventsPerMinute: 10_000 });
    const sampled = ids.filter((id, index) => defaults.emitter.emit(parsed(id, index * 10)));
    expect(sampled.length).toBeGreaterThan(50);
    expect(sampled.length).toBeLessThan(160);
    expect(
      ids.slice(0, 200).every((id, index) => defaults.emitter.emit(failed(id, index * 10_000))),
    ).toBe(true);
  });

  it("deduplicates repeated failures within the window", async () => {
    const { events, emitter } = collect({ dedupeWindowMs: 5_000 });
    expect(emitter.emit(failed("op-1", 1_000))).toBe(true);
    expect(emitter.emit(failed("op-2", 3_000))).toBe(false);
    expect(emitter.emit({ ...failed("op-3", 3_500), code: "invalidPkcs12" })).toBe(true);
    expect(emitter.emit(failed("op-4", 6_500))).toBe(true);
    const success = collect({ sampleRate: 1, dedupeWindowMs: 5_000 });
    expect(success.emitter.emit(parsed("op-5", 1_000))).toBe(true);
    expect(success.emitter.emit(parsed("op-5", 1_100))).toBe(false);
    expect(success.emitter.emit(parsed("op-6", 1_200))).toBe(true);
    await tick();
    expect(events.map(({ operationId }) => operationId)).toEqual(["op-1", "op-3", "op-4"]);
  });

  it("limits events per minute and keeps headroom for failures", async () => {
    const { events, emitter } = collect({ sampleRate: 1, maxEventsPerMinute: 10 });
    const successes = Array.from({ length: 12 }, (_, index) =>
      emitter.emit(parsed(`ok-${index}`, 1_000 + index)),
    );
    expect(successes.filter(Boolean)).toHaveLength(8);
    const failures = Array.from({ length: 4 }, (_, index) =>
      emitter.emit({ ...failed(`ko-${index}`, 2_000 + index), code: "invalidPkcs12" }),
    );
    expect(failures).toEqual([true, false, false, false]);
    expect(emitter.emit({ ...failed("ko-x", 2_100), code: "sessionClosed" })).toBe(true);
    expect(emitter.emit({ ...failed("ko-y", 2_200), code: "signFailed" })).toBe(false);
    expect(emitter.emit(parsed("ok-later", 61_000))).toBe(true);
    await tick();
    expect(events).toHaveLength(11);
  });

  it("isolates listener failures", async () => {
    const thrown = createEventEmitter({
      sampleRate: 1,
      onEvent: () => {
        throw new Error("listener");
      },
    });
    expect(thrown.emit(parsed("op-1"))).toBe(true);
    const later: SignatureKitEvent[] = [];
    const steady = createEventEmitter({ sampleRate: 1, onEvent: (event) => later.push(event) });
    expect(steady.emit(parsed("op-2"))).toBe(true);
    await tick();
    expect(later.map(({ operationId }) => operationId)).toEqual(["op-2"]);
  });
});
