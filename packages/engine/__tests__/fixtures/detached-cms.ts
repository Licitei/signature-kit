import { Clock, Effect } from "effect";
import { Digest, Signature } from "effect/crypto";
import type { A1Hash } from "../../src/a1-certificate.js";
import { makeDetachedSigner } from "../../src/cms/detached.js";
import { CmsOperationValue } from "../../src/cms/config.js";
import type { VerifyDetachedSignedDataInput } from "../../src/cms/config.js";
import { verifySignedData } from "../../src/cms/verify.js";
import { digestAlgorithm } from "../../src/crypto/config.js";
import { webCryptoLayer } from "../../src/engine.js";
import { Codecs } from "../../src/wasm/codecs.js";
import { codecsTestLayer } from "./codecs.js";

export type DetachedCmsFixtureInput = {
  readonly content: Uint8Array;
  readonly certificateDer: Uint8Array;
  readonly signingKey: CryptoKey;
  readonly chainDer?: ReadonlyArray<Uint8Array>;
  readonly hashAlgorithm?: A1Hash;
};

export const signDetachedCms = (input: DetachedCmsFixtureInput) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    const signature = yield* Signature.Signature;
    const codecs = yield* Codecs;
    const hashAlgorithm = input.hashAlgorithm ?? "sha256";
    const signer = yield* makeDetachedSigner(
      {
        certificateDer: input.certificateDer,
        chainDer: input.chainDer ?? [],
        hashAlgorithm,
      },
      signature,
      codecs,
    );
    const messageDigest = yield* digest.digest(digestAlgorithm(hashAlgorithm), input.content);
    const detached = yield* signer({ messageDigest });
    return yield* detached.sign((data) =>
      Effect.promise(
        async () =>
          new Uint8Array(
            await crypto.subtle.sign("RSASSA-PKCS1-v1_5", input.signingKey, new Uint8Array(data)),
          ),
      ),
    );
  }).pipe(Effect.provide([webCryptoLayer, codecsTestLayer]));

export const inspectCms = (input: { readonly cms: Uint8Array }) =>
  Codecs.use((codecs) =>
    codecs.signedData(
      { cms: input.cms, at: new Date("2030-01-01T00:00:00Z"), inspect: true },
      CmsOperationValue.parse,
    ),
  ).pipe(
    Effect.map(({ signer }) => ({
      signerCommonName: signer?.certificate === undefined ? null : signer.commonName,
      signerCertificateDer: signer?.certificate ?? null,
    })),
    Effect.provide(codecsTestLayer),
  );

export const verifyDetachedSignedData = Effect.fnUntraced(function* (
  input: VerifyDetachedSignedDataInput,
) {
  const services = {
    codecs: yield* Codecs,
    digest: yield* Digest.Digest,
    signature: yield* Signature.Signature,
  };
  const horizon = new Date(yield* Clock.currentTimeMillis);
  return (yield* verifySignedData(input, horizon, services)).result;
});
