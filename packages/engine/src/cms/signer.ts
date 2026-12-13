import { Effect, Schema } from "effect";
import type { Digest, Signature } from "effect/crypto";
import { A1Hash, a1KeyHash, a1SessionCertificate, ecdsaRawToDer } from "../a1-certificate.js";
import { LocalError } from "../rpc-signing.js";
import type { CodecsService } from "../wasm/codecs.js";
import type { CmsError } from "./config.js";
import { makeDetachedSigner } from "./detached.js";

type Sign = (
  signedAttributesDer: Uint8Array,
  hash: A1Hash,
  contentDigest: Uint8Array,
) => Effect.Effect<Uint8Array, LocalError | CmsError>;
export const ExternalSignerSchema = Schema.Struct({
  certificateDer: Schema.Uint8Array,
  chainDer: Schema.optional(Schema.Array(Schema.Uint8Array)),
  hash: Schema.optional(A1Hash),
  ecdsaFormat: Schema.optional(Schema.Literals(["raw", "der"])),
  sign: Schema.declare((value): value is Sign => typeof value === "function"),
});
export type ExternalSigner = typeof ExternalSignerSchema.Type;

export const bindExternalSigner = Effect.fn(function* (
  signer: ExternalSigner,
  digest: Digest.Digest["Service"],
  signature: Signature.Signature["Service"],
  codecs: CodecsService,
) {
  if (!Schema.is(ExternalSignerSchema)(signer))
    return yield* new LocalError({ code: "keyImportFailed" });
  const certificateDer = new Uint8Array(signer.certificateDer);
  const chainDer = signer.chainDer?.map((der) => new Uint8Array(der)) ?? [];
  const { profile, keyKind, bits } = yield* a1SessionCertificate(certificateDer, digest, codecs);
  const hash = signer.hash ?? a1KeyHash(keyKind, "sha256");
  const cms = yield* makeDetachedSigner(
    { certificateDer, chainDer, hashAlgorithm: hash },
    signature,
    codecs,
  );
  if (bits === undefined || bits <= 0) return yield* new LocalError({ code: "keyImportFailed" });
  const raw = keyKind.kind === "ecdsa" && signer.ecdsaFormat !== "der";
  const sign = signer.sign.bind(signer);
  return {
    certificateDer,
    chainDer,
    profile,
    hash,
    cms: Effect.succeed(cms),
    signatureBytes: keyKind.kind === "rsa" ? Math.ceil(bits / 8) : bits / 4 + 8,
    sign: (attributes: Uint8Array, contentDigest: Uint8Array) => {
      const result = sign(attributes, hash, new Uint8Array(contentDigest));
      return raw ? result.pipe(Effect.flatMap(ecdsaRawToDer)) : result;
    },
  };
});
