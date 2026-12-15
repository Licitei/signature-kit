import { expect, it } from "@effect/vitest";
import { openA1RawSigner } from "@signature-kit/engine/a1-raw";
import type { ExternalSigner } from "@signature-kit/engine/cades";
import { Documents } from "@signature-kit/engine/engine";
import { PdfSignatures } from "@signature-kit/engine/pdf-signatures";
import { PdfVerification } from "@signature-kit/engine/pdf-verification";
import { Deferred, Effect, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { trustAt } from "../../../tooling/testing/cosign.js";
import { validationFixture } from "../../../tooling/testing/evidence-servers.js";
import { ecPfx } from "./fixtures/ec-pfx.js";
import { signingLayer, sourcePdf } from "./fixtures/pdf-signing.js";

const options = {
  field: { kind: "existing", name: "Contratante" },
  appearance: { kind: "visible" },
  policy: "cades",
} as const;

it.live("binds RSA and ECDSA callbacks to the preview and confirms exactly once", () =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const pdf = yield* PdfSignatures;
    const verification = yield* PdfVerification;
    const source = yield* documents.open(yield* sourcePdf);
    for (const pfx of [
      yield* validationFixture("signer.p12"),
      yield* ecPfx("prime256v1"),
      yield* ecPfx("secp384r1"),
    ]) {
      const key = yield* openA1RawSigner({ pfx, password: Redacted.make("changeit") });
      const digests: Uint8Array[] = [];
      const signer: ExternalSigner = {
        certificateDer: key.certificateDer,
        chainDer: key.chainDer,
        sign: Effect.fn(function* (attributes, hash, digest) {
          yield* Effect.yieldNow;
          expect(attributes[0]).toBe(0x31);
          expect(digest.length).toBe(hash === "sha384" ? 48 : 32);
          digests.push(digest);
          return yield* key.sign(attributes, hash);
        }),
      };
      const facts = yield* pdf.stampFacts(signer);
      expect(facts.name.length).toBeGreaterThan(0);
      const prepared = yield* pdf.prepare(source, { ...options, signer });
      expect(prepared.binding.certificateFingerprint).toBe(key.profile.fingerprintSha256);
      expect(digests).toHaveLength(0);
      const receipt = yield* pdf.confirm(prepared.preparationId);
      expect(yield* pdf.confirm(prepared.preparationId)).toEqual(receipt);
      expect(digests).toHaveLength(1);
      expect(receipt.signedRevision.byteLength).toBe(prepared.previewRevision.byteLength);
      expect((yield* verification.verify(receipt.signedRevision)).signatures[0]).toMatchObject({
        integrity: "valid",
        coverage: { kind: "wholeFile" },
      });
    }
  }).pipe(Effect.provide(signingLayer)),
);

it.effect("rejects a valid signature made with a different key and releases the preparation", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(trustAt.getTime());
    const pdf = yield* PdfSignatures;
    const source = yield* (yield* Documents).open(yield* sourcePdf);
    const key = yield* openA1RawSigner({
      pfx: yield* validationFixture("tsa.p12"),
      password: Redacted.make("changeit"),
    });
    const signer = { ...key, certificateDer: yield* validationFixture("signer.der") };
    const prepared = yield* pdf.prepare(source, { ...options, signer });
    expect(yield* Effect.flip(pdf.confirm(prepared.preparationId))).toMatchObject({
      code: "selfVerificationFailed",
    });
    yield* pdf.release(prepared.preparationId);
    expect(yield* Effect.flip(pdf.confirm(prepared.preparationId))).toMatchObject({
      code: "preparationUnknown",
    });
  }).pipe(Effect.provide(signingLayer)),
);

it.effect("interrupts pending external approval and releases the preparation lock", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const pdf = yield* PdfSignatures;
      const source = yield* (yield* Documents).open(yield* sourcePdf);
      const key = yield* openA1RawSigner({
        pfx: yield* validationFixture("signer.p12"),
        password: Redacted.make("changeit"),
      });
      const started = yield* Deferred.make<void>();
      const approval = yield* Deferred.make<void>();
      const signer: ExternalSigner = {
        ...key,
        sign: Effect.fn(function* (attributes, hash) {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(approval);
          return yield* key.sign(attributes, hash);
        }),
      };
      const { preparationId } = yield* pdf.prepare(source, { ...options, signer });
      const pending = yield* pdf.confirm(preparationId).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(pending);
      yield* pdf.release(preparationId);
      expect(yield* Effect.flip(pdf.confirm(preparationId))).toMatchObject({
        code: "preparationUnknown",
      });
    }).pipe(Effect.provide(signingLayer)),
  ),
);
