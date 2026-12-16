import { expect, it } from "@effect/vitest";
import binaryen from "binaryen";
import { Cause, Effect, Exit, Fiber, Redacted, References } from "effect";
import { TestClock } from "effect/testing";
import { setFlagsFromString } from "node:v8";
import { describe } from "vitest";
import { codecsModule as realCodecsModule } from "../fixtures/codecs.js";
import { makeCodecs } from "../../dist/wasm/codecs.js";
import type { CertificateError } from "../../dist/certificates/config.js";
import type { CmsError } from "../../dist/cms/config.js";
import type { RevocationError } from "../../dist/validation/config.js";
import { PdfCoreErrorCodeValue } from "../../dist/wasm/config.js";
import type { PdfCoreError } from "../../dist/wasm/config.js";

type CodecsCallError = PdfCoreError | CmsError | CertificateError | RevocationError;

const STATUS_OK = 0;
const STATUS_FAILED = 1;
const PROBE = 512;
const TRAP_ON_RELEASE = 0xee;
const TRAP_ON_RELEASE_AT = 1028;

const u32 = (value: number) => [
  value & 0xff,
  (value >>> 8) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 24) & 0xff,
];
const i64 = (value: bigint) =>
  Array.from({ length: 8 }, (_, index) => Number((value >> BigInt(index * 8)) & 0xffn));
const bytes = (value: ReadonlyArray<number>) => [...u32(value.length), ...value];
const text = (value: string) => bytes([...new TextEncoder().encode(value)]);
const block = (status: number, payload: ReadonlyArray<number>) => [
  ...u32(8 + payload.length),
  ...u32(status),
  ...payload,
];
const check = (scheme: number) => [
  ...u32(scheme),
  ...u32(2),
  ...u32(2048),
  ...u32(0),
  ...bytes([1]),
  ...bytes([2]),
  ...u32(0),
];
const verdict = (kind: number, at: bigint) => [...u32(kind), ...i64(at), ...u32(0), ...u32(0)];

type Behavior = "trap" | ReadonlyArray<number>;

const behaviors: Record<string, Behavior> = {
  codecs_cms_finish: "trap",
  codecs_cms_attach_timestamp: [...u32(0xffff_fff0), ...u32(STATUS_OK)],
  codecs_unpad: block(STATUS_OK, [...u32(3), ...u32(0)]),
  codecs_timestamp_request: block(STATUS_OK, [...u32(100), 1, 2, 3, 4]),
  codecs_timestamp_response: block(7, []),
  codecs_x509: block(STATUS_FAILED, [
    ...text("x509.UNKNOWN"),
    ...text(""),
    ...text(""),
    ...text(""),
  ]),
  codecs_crl: block(STATUS_OK, [...check(9), ...verdict(0, 0n)]),
  codecs_ocsp: block(STATUS_OK, [...u32(0), ...verdict(2, 1n << 62n)]),
  codecs_signed_data: block(STATUS_OK, [...text("1.2.840.113549.1.7.1"), ...u32(2)]),
  codecs_cms_detached: block(STATUS_OK, [
    ...bytes(Array.from({ length: 12 }, (_, index) => index)),
    ...bytes([2]),
    ...u32(5),
    ...u32(6),
  ]),
  codecs_pkcs12_open: block(STATUS_OK, [...bytes([1, 2, 3]), ...u32(0), ...bytes([9, 8, 7, 6])]),
};

const escape = (data: ReadonlyArray<number>) =>
  data.map((byte) => `\\${byte.toString(16).padStart(2, "0")}`).join("");

const codecsModule = (arity = 2, overrides: Record<string, Behavior> = {}) => {
  const functions = Object.entries({ ...behaviors, ...overrides }).map(
    ([name, behavior], index) => {
      const address = 4096 + index * 1024;
      return behavior === "trap"
        ? { data: "", body: `(export "${name}" (func $trap))` }
        : {
            data: `(data (i32.const ${address}) "${escape(behavior)}")`,
            body: `(func (export "${name}") (param i32 i32) (result i32)
              (call $live) (global.set $calls (i32.add (global.get $calls) (i32.const 1)))
              (i32.const ${address}))`,
          };
    },
  );
  const parameters = Array.from({ length: arity }, () => "i32").join(" ");
  const module = binaryen.parseText(`
    (module
      (memory (export "memory") 1)
      (global $calls (mut i32) (i32.const 0))
      (global $frees (mut i32) (i32.const 0))
      (global $allocs (mut i32) (i32.const 0))
      (global $trapped (mut i32) (i32.const 0))
      (data (i32.const ${PROBE}) "${escape(block(STATUS_OK, [...u32(12), ...u32(0), ...u32(0), ...u32(0)]))}")
      ${functions.map(({ data }) => data).join("\n")}
      (func $live (if (global.get $trapped) (then (unreachable))))
      (func $trap (param i32 i32) (result i32) (global.set $trapped (i32.const 1)) (unreachable))
      (func $release (param i32 i32)
        (call $live)
        (if (i32.eq (i32.load8_u (i32.const ${TRAP_ON_RELEASE_AT})) (i32.const ${TRAP_ON_RELEASE}))
          (then (global.set $trapped (i32.const 1)) (unreachable)))
        (global.set $frees (i32.add (global.get $frees) (i32.const 1))))
      (func (export "sk_alloc") (param i32) (result i32)
        (call $live) (global.set $allocs (i32.add (global.get $allocs) (i32.const 1)))
        (i32.const 1024))
      (export "sk_free" (func $release))
      (export "codecs_wipe" (func $release))
      (func (export "codecs_ocsp_request") (param ${parameters}) (result i32)
        (call $live)
        (global.set $calls (i32.add (global.get $calls) (i32.const 1)))
        (i32.store (i32.const ${PROBE + 12}) (global.get $calls))
        (i32.store (i32.const ${PROBE + 16}) (global.get $frees))
        (i32.store (i32.const ${PROBE + 20}) (global.get $allocs))
        (i32.const ${PROBE}))
      ${functions.map(({ body }) => body).join("\n")})
  `);
  const binary = module.emitBinary();
  module.dispose();
  return new WebAssembly.Module(new Uint8Array(binary));
};

const derLength = (length: number): number[] =>
  length < 0x80
    ? [length]
    : length < 0x10000
      ? [0x82, length >>> 8, length & 0xff]
      : [0x83, length >>> 16, (length >>> 8) & 0xff, length & 0xff];
const tlv = (tag: number, ...parts: ReadonlyArray<Uint8Array>) => {
  const body = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  parts.reduce((offset, part) => {
    body.set(part, offset);
    return offset + part.byteLength;
  }, 0);
  return new Uint8Array([tag, ...derLength(body.byteLength), ...body]);
};
const pkcs7 = (type: number) =>
  tlv(0x06, new Uint8Array([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, type]));
const signedData = (content: Uint8Array) =>
  tlv(
    0x30,
    pkcs7(2),
    tlv(
      0xa0,
      tlv(
        0x30,
        tlv(0x02, new Uint8Array([1])),
        tlv(0x31),
        tlv(0x30, pkcs7(1), tlv(0xa0, tlv(0x04, content))),
        tlv(0x31),
      ),
    ),
  );
const hostMemoryLimit = (pages: number) =>
  Effect.acquireRelease(
    Effect.sync(() => setFlagsFromString(`--wasm-max-mem-pages=${pages}`)),
    () => Effect.sync(() => setFlagsFromString("--wasm-max-mem-pages=65536")),
  );

const der = new Uint8Array([0x30, 0x00]);
const evidence = { evidence: der, signer: der, issuer: der, at: new Date(0) };

const counters = (value: Uint8Array) => {
  const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
  return {
    calls: view.getUint32(0, true),
    frees: view.getUint32(4, true),
    allocs: view.getUint32(8, true),
  };
};

const makeFixture = (overrides: Record<string, Behavior> = {}) =>
  Effect.gen(function* () {
    const codecs = yield* makeCodecs(Effect.succeed(codecsModule(2, overrides)));
    const probe = codecs.ocspRequest(der, der).pipe(Effect.map(counters));
    return { codecs, probe };
  });

const fixture = makeFixture();

const expectInvalidResult = <A, E>(exit: Exit.Exit<A, E>) => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isSuccess(exit)) return;
  expect(exit.cause.reasons.some(Cause.isDieReason)).toBe(false);
  const error = Cause.squash(exit.cause);
  expect(error).toMatchObject({ _tag: "PdfCoreError", code: PdfCoreErrorCodeValue.invalidResult });
};

describe("codecs WebAssembly host", () => {
  it.effect("fails a trap with a typed error, skips releases and uses a fresh instance", () =>
    Effect.gen(function* () {
      const { codecs, probe } = yield* fixture;
      expect(yield* probe).toMatchObject({ calls: 1, frees: 0 });
      expectInvalidResult(yield* Effect.exit(codecs.cmsFinish(der, der, "cms.sign")));
      expect(yield* probe).toMatchObject({ calls: 1, frees: 0 });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the replacement instance when a trapped borrower overlaps it", () =>
    Effect.gen(function* () {
      const { codecs, probe } = yield* fixture;
      const [trapped, replacement] = yield* Effect.all(
        [Effect.exit(codecs.cmsFinish(der, der, "cms.sign")), probe],
        { concurrency: "unbounded" },
      );
      expectInvalidResult(trapped);
      expect(replacement.calls).toBe(1);
      expect((yield* probe).calls).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("quarantines an out-of-bounds result header and discards the instance", () =>
    Effect.gen(function* () {
      const { codecs, probe } = yield* fixture;
      expect((yield* probe).calls).toBe(1);
      expectInvalidResult(yield* Effect.exit(codecs.attachSignatureTimestamp(der, der)));
      expect(yield* probe).toMatchObject({ calls: 1, frees: 0 });
    }).pipe(Effect.scoped),
  );

  it.effect("frees request and result blocks on valid and rejected payloads", () =>
    Effect.gen(function* () {
      const { codecs, probe } = yield* fixture;
      expect(yield* probe).toMatchObject({ calls: 1, frees: 0 });
      expect(yield* probe).toMatchObject({ calls: 2, frees: 2 });
      expectInvalidResult(yield* Effect.exit(codecs.unpad(new Uint8Array(8), "cms.verify")));
      expect(yield* probe).toMatchObject({ calls: 4, frees: 6 });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects truncated, trailing, unknown and out-of-range payloads without poisoning",
    () =>
      Effect.gen(function* () {
        const { codecs, probe } = yield* fixture;
        const rejected: ReadonlyArray<Effect.Effect<unknown, CodecsCallError>> = [
          codecs.unpad(new Uint8Array(8), "cms.verify"),
          codecs.timestampRequest("sha256", new Uint8Array(32), new Uint8Array(8)),
          codecs.timestampResponse(der),
          codecs.certificate(der),
          codecs.crl(evidence),
          codecs.ocsp(evidence),
          codecs.signedData({ cms: der, at: new Date(0) }, "cms.verify"),
        ];
        for (const effect of rejected) {
          expectInvalidResult(yield* Effect.exit(effect));
        }
        expect((yield* probe).calls).toBe(rejected.length + 1);
      }).pipe(Effect.scoped),
  );

  it.effect("decodes an exactly consumed payload with an in-range signature slot", () =>
    Effect.gen(function* () {
      const { codecs } = yield* fixture;
      const template = yield* codecs.detached(
        {
          certificate: der,
          chain: [],
          hash: "sha256",
          messageDigest: new Uint8Array(32),
          signingTime: undefined,
          policy: undefined,
        },
        "cms.sign",
      );
      expect(template).toEqual({
        template: new Uint8Array(Array.from({ length: 12 }, (_, index) => index)),
        signedAttributes: new Uint8Array([2]),
        signatureOffset: 5,
        signatureLength: 6,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a signature slot outside the CMS template", () =>
    Effect.gen(function* () {
      const { codecs } = yield* makeFixture({
        codecs_cms_detached: block(STATUS_OK, [...bytes([1]), ...bytes([2]), ...u32(5), ...u32(6)]),
      });
      expectInvalidResult(
        yield* Effect.exit(
          codecs.detached(
            {
              certificate: der,
              chain: [],
              hash: "sha256",
              messageDigest: new Uint8Array(32),
              signingTime: undefined,
              policy: undefined,
            },
            "cms.sign",
          ),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a list count larger than its payload before allocating records", () =>
    Effect.gen(function* () {
      const { codecs, probe } = yield* makeFixture({
        codecs_ocsp: block(STATUS_OK, [...u32(1_000_000), ...u32(0), ...verdict(0, 0n)]),
      });
      expectInvalidResult(yield* Effect.exit(codecs.ocsp(evidence)));
      expect((yield* probe).calls).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("returns owned secret bytes decoded in place and wipes through codecs_wipe", () =>
    Effect.gen(function* () {
      const { codecs } = yield* fixture;
      const opened = yield* codecs.pkcs12(new Uint8Array([0x30]), Redacted.make("changeit"));
      expect(opened.certificate).toEqual(new Uint8Array([1, 2, 3]));
      expect(opened.chain).toEqual([]);
      expect(opened.privateKey).toEqual(new Uint8Array([9, 8, 7, 6]));
      expect(opened.privateKey.buffer.byteLength).toBe(4);
      const wipeTrap = yield* Effect.exit(
        codecs.pkcs12(new Uint8Array([TRAP_ON_RELEASE]), Redacted.make("changeit")),
      );
      expectInvalidResult(wipeTrap);
    }).pipe(Effect.scoped),
  );

  it.effect("fails a trap inside a release with a typed error and discards the instance", () =>
    Effect.gen(function* () {
      const { codecs, probe } = yield* fixture;
      expect((yield* probe).calls).toBe(1);
      expectInvalidResult(
        yield* Effect.exit(codecs.ocspRequest(new Uint8Array([TRAP_ON_RELEASE]), der)),
      );
      expect((yield* probe).calls).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("frees every block when a call is interrupted at any step", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture;
      for (const budget of Array.from({ length: 128 }, (_, index) => index + 1)) {
        const fiber = yield* Effect.forkChild(
          probe.pipe(Effect.provideService(References.MaxOpsBeforeYield, budget)),
        );
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
      }
      const { calls, frees, allocs } = yield* probe;
      expect(calls).toBeGreaterThan(1);
      expect(frees).toBe(allocs - 1 + (calls - 1));
    }).pipe(Effect.scoped),
  );

  it.effect("releases an idle instance once, without waking per idle window", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture;
      expect((yield* probe).calls).toBe(1);
      yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00Z"));
      expect((yield* probe).calls).toBe(1);
      expect((yield* probe).calls).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects an export with the wrong arity as a load failure", () =>
    Effect.gen(function* () {
      const codecs = yield* makeCodecs(Effect.succeed(codecsModule(3)));
      const error = yield* Effect.flip(codecs.load);
      expect(error).toMatchObject({
        _tag: "PdfCoreError",
        code: PdfCoreErrorCodeValue.wasmLoadFailed,
      });
    }).pipe(Effect.scoped),
  );
  it.effect(
    "fails request and result allocation under memory pressure, then recovers for the same input",
    () =>
      Effect.gen(function* () {
        const codecs = yield* makeCodecs(realCodecsModule);
        const cms = signedData(new Uint8Array(2 * 1024 * 1024).fill(7));
        const certificate = new Uint8Array(4 * 1024 * 1024);
        const parse = codecs.signedData({ cms, at: new Date(0) }, "cms.parse");
        expect((yield* Effect.flip(codecs.certificate(der)))._tag).toBe("CertificateError");
        const pressured = yield* Effect.scoped(
          Effect.andThen(
            hostMemoryLimit(60),
            Effect.all([Effect.flip(parse), Effect.flip(codecs.certificate(certificate))]),
          ),
        );
        expect(pressured).toMatchObject([
          {
            _tag: "PdfCoreError",
            code: PdfCoreErrorCodeValue.memoryExhausted,
            reason: "The codecs module ran out of memory writing the result.",
          },
          {
            _tag: "PdfCoreError",
            code: PdfCoreErrorCodeValue.memoryExhausted,
            reason: "The codecs module could not allocate the request.",
          },
        ]);
        const recovered = (yield* parse).content;
        expect(recovered?.byteLength).toBe(2 * 1024 * 1024);
        expect(recovered?.every((byte) => byte === 7)).toBe(true);
        expect((yield* Effect.flip(codecs.certificate(certificate)))._tag).toBe("CertificateError");
      }).pipe(Effect.scoped),
  );
});
