import { pdfBackendTestLayer } from "./fixtures/pdf-backend.js";
import { A1Keys, PdfRevisions } from "../src/engine-internals.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { describe, expect, it } from "@effect/vitest";
import { TestClock } from "effect/testing";
import { Deferred, Effect, Exit, Fiber, Layer, Option, Redacted, Schema, Scope } from "effect";
import { PdfCoreErrorCodeValue } from "../src/wasm/config.js";
import { SigningPdfCore } from "../src/wasm/pdf-signing-core.js";
import { createHash, verify, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readSigningFixture } from "../../../tooling/testing/fixtures.ts";
import { recordSpans } from "../../../tooling/testing/tracing.ts";
import { readA1Certificate } from "../src/a1-raw.js";
import { importA1SigningKey } from "../src/a1-certificate.js";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  pdfEngineLayer,
  webCryptoLayer,
} from "../src/engine.js";
import { codecsTestLayer } from "./fixtures/codecs.js";
import { Codecs } from "../src/wasm/codecs.js";

const openPkcs12 = (pfx: Uint8Array, secret: Redacted.Redacted<string>) =>
  Codecs.use((codecs) => codecs.pkcs12(pfx, secret)).pipe(Effect.provide(codecsTestLayer));

const password = Redacted.make("changeit");
const readSanFixture = (name: "ecpf" | "ecnpj") =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(
          new URL(`../../../tooling/testing/fixtures/local/${name}.p12`, import.meta.url),
        ),
      ),
  );

const readKeyPairFixture = (name: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(
          new URL(`../../../tooling/testing/fixtures/a1-key-pair/${name}.p12`, import.meta.url),
        ),
      ),
  );

const a1TestLayer = localRuntimeLayer().pipe(
  Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer, pdfBackendTestLayer)),
);

describe("local documents", () => {
  it.effect("keeps an immutable revision and releases it idempotently", () =>
    Effect.gen(function* () {
      const documents = yield* Documents;
      const bytes = Uint8Array.of(10, 20, 30, 40);
      const revision = yield* documents.open(bytes.subarray(1, 3));
      const expected = Uint8Array.of(20, 30);
      expect(revision.byteLength).toBe(expected.byteLength);
      const digest = createHash("sha256").update(expected).digest("hex");
      expect(yield* documents.digest(revision)).toBe(digest);
      expect(yield* documents.digest(revision)).toBe(digest);

      const exported = yield* documents.export(revision.handle);
      expect(exported).toEqual(expected);
      exported.fill(0);
      expect(yield* documents.export(revision.handle)).toEqual(expected);

      yield* documents.release(revision.handle);
      yield* documents.release(revision.handle);
      expect(yield* Effect.flip(documents.export(revision.handle))).toMatchObject({
        code: "unknownHandle",
      });
    }).pipe(
      Effect.provide(
        localRuntimeLayer().pipe(
          Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer, pdfBackendTestLayer)),
        ),
      ),
    ),
  );

  it.effect("rejects foreign handles across runtime instances", () =>
    Effect.gen(function* () {
      const first = yield* Documents;
      const { handle } = yield* first.open(Uint8Array.of(42));
      yield* Effect.gen(function* () {
        const second = yield* Documents;
        expect(yield* Effect.flip(second.export(handle))).toMatchObject({ code: "staleHandle" });
        expect(yield* Effect.flip(second.release(handle))).toMatchObject({ code: "staleHandle" });
      }).pipe(
        Effect.provide(
          localRuntimeLayer().pipe(
            Layer.provideMerge(
              Layer.mergeAll(webCryptoLayer, codecsTestLayer, pdfBackendTestLayer),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        localRuntimeLayer().pipe(
          Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer, pdfBackendTestLayer)),
        ),
      ),
    ),
  );
});

describe("leased revisions", () => {
  it.effect("keeps the leased snapshot when the document is released mid-use", () =>
    Effect.gen(function* () {
      const documents = yield* Documents;
      const revisions = yield* PdfRevisions;
      const verification = yield* PdfVerification;
      const bytes = createPages(2);
      const revision = yield* documents.open(bytes);
      const entered = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      const leased = yield* revisions
        .withRevision(revision, (source) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(proceed);
            const { fields } = yield* source.fields;
            return { parts: source.parts, fields };
          }),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* documents.release(revision.handle);
      expect(yield* Effect.flip(documents.validate(revision))).toMatchObject({
        code: "unknownHandle",
      });
      yield* Deferred.succeed(proceed, undefined);
      const { parts, fields } = yield* Fiber.join(leased);
      expect(fields).toEqual([]);
      expect(Buffer.concat(parts)).toEqual(Buffer.from(bytes));
      expect(yield* Effect.flip(verification.verify(revision))).toMatchObject({
        code: "unknownHandle",
      });

      const kept = yield* documents.open(bytes);
      expect((yield* verification.verify(kept)).signatures).toEqual([]);
      expect(yield* verification.compare(kept, kept)).toMatchObject({
        sentPreserved: true,
        signatures: [],
      });
    }).pipe(
      Effect.provide(
        pdfVerificationLayer.pipe(
          Layer.provideMerge(pdfEngineLayer),
          Layer.provideMerge(
            localRuntimeLayer().pipe(
              Layer.provideMerge(
                Layer.mergeAll(webCryptoLayer, codecsTestLayer, pdfBackendTestLayer),
              ),
            ),
          ),
        ),
      ),
    ),
  );
});

describe("transient WASM limits", () => {
  it.effect(
    "retries a handle after signing slots are exhausted and freed",
    () =>
      Effect.gen(function* () {
        const documents = yield* Documents;
        const revisions = yield* PdfRevisions;
        const verification = yield* PdfVerification;
        const core = yield* SigningPdfCore;
        const revision = yield* documents.open(createPages(1));
        const filler = yield* Scope.make();
        const filled: { opened: number; code: string | undefined } = {
          opened: 0,
          code: undefined,
        };
        yield* Effect.whileLoop({
          while: () => filled.code === undefined,
          body: () =>
            core.pipe(
              Effect.flatMap((backend) => backend.openSigningDocument([Uint8Array.of(0)])),
              Scope.provide(filler),
              Effect.match({
                onFailure: ({ code }): string | undefined => code,
                onSuccess: (): string | undefined => undefined,
              }),
            ),
          step: (code) => {
            if (code === undefined) filled.opened += 1;
            else filled.code = code;
          },
        });
        expect(filled.code).toBe(PdfCoreErrorCodeValue.memoryExhausted);
        expect(filled.opened).toBeGreaterThan(1000);
        const exhausted = {
          code: "pdfReadFailed",
          pdfCode: PdfCoreErrorCodeValue.memoryExhausted,
        };
        expect(yield* Effect.flip(verification.verify(revision))).toMatchObject(exhausted);
        expect(
          yield* Effect.flip(revisions.withRevision(revision, ({ fields }) => fields)),
        ).toMatchObject(exhausted);
        yield* Scope.close(filler, Exit.void);
        expect((yield* verification.verify(revision)).signatures).toEqual([]);
        expect((yield* revisions.withRevision(revision, ({ fields }) => fields)).fields).toEqual(
          [],
        );
      }).pipe(
        Effect.provide(
          pdfVerificationLayer.pipe(
            Layer.provideMerge(pdfEngineLayer),
            Layer.provideMerge(
              localRuntimeLayer().pipe(
                Layer.provideMerge(
                  Layer.mergeAll(webCryptoLayer, codecsTestLayer, pdfBackendTestLayer),
                ),
              ),
            ),
          ),
        ),
      ),
    60_000,
  );
});

describe("local A1 sessions", () => {
  it.effect("checks certificate dates on request and ignores a close for an older generation", () =>
    Effect.gen(function* () {
      const a1 = yield* A1Sessions;
      const pfx = Redacted.make(yield* readSanFixture("ecpf"));
      const first = yield* a1.open({ pfx, password });
      const upload = a1.open({ pfx, password, validateValidity: true });
      const read = readA1Certificate({
        pfx: Redacted.value(pfx),
        password,
        validateValidity: true,
      });
      yield* TestClock.setTime(first.profile.notBefore.getTime() - 1);
      expect((yield* Effect.flip(upload)).code).toBe("certificateNotYetValid");
      expect((yield* Effect.flip(read)).code).toBe("certificateNotYetValid");
      yield* TestClock.setTime(first.profile.notAfter.getTime() + 1);
      expect((yield* Effect.flip(upload)).code).toBe("certificateExpired");
      expect((yield* Effect.flip(read)).code).toBe("certificateExpired");
      const second = yield* a1.open({ pfx, password });
      yield* a1.close(first.generation);
      yield* a1.validate(second);
      yield* a1.close(second.generation);
      expect((yield* Effect.flip(a1.validate(second))).code).toBe("staleGeneration");
    }).pipe(
      Effect.provide(
        localRuntimeLayer().pipe(
          Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer, pdfBackendTestLayer)),
        ),
      ),
    ),
  );

  it.effect.each(["rsa", "ec"])("refuses an %s key that does not match its certificate", (kind) =>
    Effect.gen(function* () {
      const a1 = yield* A1Sessions;
      const open = (pair: "matched" | "mismatched") =>
        Effect.flatMap(readKeyPairFixture(`${kind}-${pair}`), (pfx) =>
          a1.open({ pfx: Redacted.make(pfx), password }),
        );
      expect(yield* Effect.flip(open("mismatched"))).toMatchObject({ code: "keyImportFailed" });
      const session = yield* open("matched");
      expect(session.profile.subjectName).toBe("Fixture Signer");
      yield* a1.validate(session);
    }).pipe(Effect.provide(a1TestLayer)),
  );

  it.effect("keeps the active session when a replacement fails to open", () =>
    Effect.gen(function* () {
      const a1 = yield* A1Sessions;
      const keys = yield* A1Keys;
      const active = yield* a1.open({
        pfx: Redacted.make(yield* readSanFixture("ecpf")),
        password,
      });
      const other = Redacted.make(yield* readSanFixture("ecnpj"));
      for (const [input, code] of [
        [{ pfx: other, password: Redacted.make("wrong-password") }, "wrongPassword"],
        [{ pfx: Redacted.make(Uint8Array.of(0)), password }, "invalidPkcs12"],
        [
          { pfx: Redacted.make(yield* readKeyPairFixture("rsa-mismatched")), password },
          "keyImportFailed",
        ],
      ] as const) {
        expect(yield* Effect.flip(a1.open(input))).toMatchObject({ code });
        yield* a1.validate(active);
      }
      expect(
        (yield* keys.sign(active.sessionId, active.generation, Uint8Array.of(1))).byteLength,
      ).toBeGreaterThan(0);
      const replaced = yield* a1.open({ pfx: other, password });
      expect(yield* Effect.flip(a1.validate(active))).toMatchObject({ code: "staleGeneration" });
      yield* a1.validate(replaced);
    }).pipe(Effect.provide(a1TestLayer)),
  );

  it.effect("does not let a failed open cancel an open that started before it", () =>
    Effect.gen(function* () {
      const a1 = yield* A1Sessions;
      const pfx = Redacted.make(yield* readSanFixture("ecpf"));
      const pending = yield* Effect.forkChild(a1.open({ pfx, password }), {
        startImmediately: true,
      });
      expect(
        yield* Effect.flip(a1.open({ pfx: Redacted.make(Uint8Array.of(0)), password })),
      ).toMatchObject({ code: "invalidPkcs12" });
      yield* a1.validate(yield* Fiber.join(pending));
    }).pipe(Effect.provide(a1TestLayer)),
  );

  it.effect("closing while an open is pending leaves no session behind", () =>
    Effect.gen(function* () {
      const a1 = yield* A1Sessions;
      const pfx = Redacted.make(yield* readSanFixture("ecpf"));
      const pending = yield* Effect.forkChild(a1.open({ pfx, password }), {
        startImmediately: true,
      });
      yield* a1.close();
      expect(yield* Effect.flip(Fiber.join(pending))).toMatchObject({ code: "staleGeneration" });
    }).pipe(Effect.provide(a1TestLayer)),
  );

  it.effect("reports MAC authentication failure without returning a key or profile", () =>
    Effect.gen(function* () {
      const a1 = yield* A1Sessions;
      const pfx = Redacted.make(new Uint8Array(yield* readSigningFixture));
      expect(
        yield* Effect.flip(a1.open({ pfx, password: Redacted.make("wrong-password") })),
      ).toMatchObject({ code: "wrongPassword" });
      expect(
        yield* Effect.flip(a1.open({ pfx: Redacted.make(Uint8Array.of(0)), password })),
      ).toMatchObject({ code: "invalidPkcs12" });
    }).pipe(
      Effect.provide(
        localRuntimeLayer().pipe(
          Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer, pdfBackendTestLayer)),
        ),
      ),
    ),
  );

  it.effect("tells a file over the key derivation limit from a damaged file", () =>
    Effect.gen(function* () {
      const a1 = yield* A1Sessions;
      const manifest = yield* Effect.promise(() =>
        readFile(
          new URL("../../../crates/pkcs12/tests/fixtures/strictness.manifest", import.meta.url),
          "utf8",
        ),
      );
      const code = (name: string) => {
        const [, , secret = "", hex = ""] =
          manifest
            .split("\n")
            .map((row) => row.split(" "))
            .find(([, label]) => label === name) ?? [];
        return a1
          .open({
            pfx: Redacted.make(new Uint8Array(Buffer.from(hex, "hex"))),
            password: Redacted.make(secret),
          })
          .pipe(
            Effect.flip,
            Effect.map((error) => error.code),
          );
      };
      expect(yield* code("mac-rounds-over-limit")).toBe("pkcs12LimitExceeded");
      expect(yield* code("key-rounds-over-limit")).toBe("pkcs12LimitExceeded");
      expect(yield* code("pfx-trailing")).toBe("invalidPkcs12");
    }).pipe(
      Effect.provide(
        localRuntimeLayer().pipe(
          Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer, pdfBackendTestLayer)),
        ),
      ),
    ),
  );

  it.effect("parses once per open, classifies SANs and records only allowed attributes", () =>
    Effect.gen(function* () {
      const cpf = yield* readSanFixture("ecpf");
      const cnpj = yield* readSanFixture("ecnpj");
      const other = yield* readSigningFixture;
      const bytes = new TextEncoder().encode("private document text");
      const { exit, spans } = yield* recordSpans(
        Effect.gen(function* () {
          const a1 = yield* A1Sessions;
          const a1Keys = yield* A1Keys;
          const documents = yield* Documents;
          const revision = yield* documents.open(bytes);
          yield* documents.export(revision.handle);
          yield* documents.release(revision.handle);
          const first = yield* a1.open({ pfx: Redacted.make(cpf), password });
          const signature = yield* a1Keys.sign(first.sessionId, first.generation, bytes);
          const second = yield* a1.open({ pfx: Redacted.make(cnpj), password });
          expect(second.generation).toBe(first.generation + 1);
          expect(
            yield* Effect.flip(a1Keys.sign(first.sessionId, first.generation, bytes)),
          ).toMatchObject({ code: "staleGeneration" });
          yield* a1.close();
          expect(
            yield* Effect.flip(a1Keys.sign(second.sessionId, second.generation, bytes)),
          ).toMatchObject({ code: "staleGeneration" });
          const third = yield* a1.open({ pfx: Redacted.make(new Uint8Array(other)), password });
          expect(third.generation).toBe(second.generation + 2);
          return { first, second, third, signature };
        }).pipe(
          Effect.provide(
            localRuntimeLayer().pipe(
              Layer.provideMerge(
                Layer.mergeAll(webCryptoLayer, codecsTestLayer, pdfBackendTestLayer),
              ),
            ),
          ),
        ),
      );
      const { first, second, third, signature } = yield* exit;
      expect(first.profile.holderKind).toBe("e-cpf");
      expect(second.profile.holderKind).toBe("e-cnpj");
      expect(third.profile.holderKind).toBe("other");

      const certificate = yield* openPkcs12(cpf, password);
      expect(first.profile.fingerprintSha256).toBe(
        createHash("sha256").update(certificate.certificate).digest("hex"),
      );
      const publicKey = new X509Certificate(certificate.certificate).publicKey;
      expect(verify("sha256", bytes, publicKey, signature)).toBe(true);

      const opens = spans.filter(({ name }) => name === "local.a1.open");
      expect(opens).toHaveLength(3);
      for (const open of opens) {
        const operations = spans.filter(
          (span) => span.name === "signatureKit.a1.open" && span.parentSpanId === open.spanId,
        );
        expect(operations).toHaveLength(1);
        expect(
          spans.filter(
            (span) =>
              span.name === "local.a1.parsePkcs12" && span.parentSpanId === operations[0]?.spanId,
          ),
        ).toHaveLength(1);
      }
      const attributes = spans.flatMap((span) => Object.entries(span.attributes));
      for (const [key, value] of attributes) {
        if (key === "code.stacktrace") continue;
        if (key === "holderKind") {
          expect(["e-cpf", "e-cnpj", "other"]).toContain(value);
        } else if (key === "signatureKit.operation") {
          expect(value).toBe("a1.open");
        } else if (key === "signatureKit.status") {
          expect(value).toBe("success");
        } else {
          expect(["byteLength", "certificateCount", "signature_kit.certificate.bytes"]).toContain(
            key,
          );
          expect(typeof value).toBe("number");
        }
      }
      const serialized = JSON.stringify(attributes);
      for (const secret of [
        "changeit",
        "private document text",
        first.profile.subjectName,
        second.profile.subjectName,
        first.profile.fingerprintSha256,
        second.profile.fingerprintSha256,
        Buffer.from(cpf).toString("base64"),
        Buffer.from(cnpj).toString("base64"),
      ]) {
        expect(serialized).not.toContain(secret);
      }
    }),
  );

  it.effect("imports a non-extractable signing key through the engine importer", () =>
    Effect.gen(function* () {
      const pfx = yield* readSigningFixture;
      const { privateKey } = yield* openPkcs12(pfx, password);
      const key = yield* importA1SigningKey(privateKey, "sha256", { kind: "rsa", bits: 2048 }).pipe(
        Effect.ensuring(Effect.sync(() => privateKey.fill(0))),
      );
      expect(key.extractable).toBe(false);
      const error = yield* Effect.flip(
        Effect.tryPromise({
          try: () => crypto.subtle.exportKey("pkcs8", key),
          catch: (cause) =>
            Option.getOrElse(
              Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }))(cause),
              () => ({ name: "UnknownError" }),
            ),
        }),
      );
      expect(error).toMatchObject({ name: "InvalidAccessError" });
    }),
  );

  it.effect("isolates returned profiles and details from caller date mutation", () =>
    Effect.gen(function* () {
      const a1 = yield* A1Sessions;
      const a1Keys = yield* A1Keys;
      const session = yield* a1.open({
        pfx: Redacted.make(yield* readSanFixture("ecpf")),
        password,
      });
      expect(Object.keys(session.profile).sort()).toEqual([
        "fingerprintSha256",
        "holderKind",
        "issuerName",
        "notAfter",
        "notBefore",
        "subjectName",
      ]);
      const notBefore = session.profile.notBefore.getTime();
      const notAfter = session.profile.notAfter.getTime();
      session.profile.notBefore.setTime(0);
      session.profile.notAfter.setTime(0);
      const details = yield* a1.details(session);
      expect(details.notBefore.getTime()).toBe(notBefore);
      expect(details.notAfter.getTime()).toBe(notAfter);
      details.notBefore.setTime(0);
      const certificate = yield* a1Keys.certificate(session);
      certificate.profile.notAfter.setTime(0);
      const again = yield* a1.details(session);
      expect(again.notBefore.getTime()).toBe(notBefore);
      expect(again.notAfter.getTime()).toBe(notAfter);
      expect((yield* a1Keys.certificate(session)).profile.notAfter.getTime()).toBe(notAfter);
    }).pipe(
      Effect.provide(
        localRuntimeLayer().pipe(
          Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer, pdfBackendTestLayer)),
        ),
      ),
    ),
  );

  it.effect("drops the active key when its layer scope closes", () =>
    Effect.gen(function* () {
      const pfx = Redacted.make(new Uint8Array(yield* readSigningFixture));
      const { a1Keys, session } = yield* Effect.gen(function* () {
        const a1 = yield* A1Sessions;
        const a1Keys = yield* A1Keys;
        const session = yield* a1.open({ pfx, password });
        return { a1Keys, session };
      }).pipe(
        Effect.provide(
          localRuntimeLayer().pipe(
            Layer.provideMerge(
              Layer.mergeAll(webCryptoLayer, codecsTestLayer, pdfBackendTestLayer),
            ),
          ),
        ),
      );
      expect(
        yield* Effect.flip(a1Keys.sign(session.sessionId, session.generation, Uint8Array.of(1))),
      ).toMatchObject({ code: "runtimeClosed" });
    }),
  );
});
