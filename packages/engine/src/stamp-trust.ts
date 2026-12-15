import { Cache, Effect, Equal, Exit, Hash } from "effect";
import { Digest } from "effect/crypto";
import type { Signature } from "effect/crypto";
import type { A1Hash } from "./a1-certificate.js";
import { bytesEqual } from "./bytes.js";
import { CmsOperationValue } from "./cms/config.js";
import { digestAlgorithm } from "./crypto/config.js";
import { LocalError } from "./rpc-signing.js";
import { icpBrasilTrustStoreSource } from "./validation/icp-brasil-roots.js";
import { loadTrustStore } from "./validation/trust-store.js";
import { verifySignatureCheck } from "./wasm/codecs.js";
import type { CodecsService } from "./wasm/codecs.js";

export type SignerChain = {
  readonly certificateDer: Uint8Array;
  readonly chainDer: ReadonlyArray<Uint8Array>;
  readonly hash: A1Hash;
};

export type ChainServices = {
  readonly codecs: CodecsService;
  readonly signature: Signature.Signature["Service"];
};

export const chainTrusted = Effect.fnUntraced(function* (
  { codecs, signature }: ChainServices,
  signer: SignerChain,
  roots: ReadonlyArray<Uint8Array>,
  at: Date,
) {
  if (roots.length === 0) return false;
  const template = yield* codecs.detached(
    {
      certificate: signer.certificateDer,
      chain: [...signer.chainDer],
      hash: signer.hash,
      messageDigest: new Uint8Array(digestAlgorithm(signer.hash).outputLength),
      signingTime: undefined,
      policy: undefined,
    },
    CmsOperationValue.verify,
  );
  const report = yield* codecs.signedData(
    { cms: template.template, roots: [...roots], at },
    CmsOperationValue.verify,
  );
  const path = report.signer?.path;
  if (path?.kind !== "valid") return false;
  const anchor = path.chain.at(-1);
  if (anchor === undefined || !roots.some((root) => bytesEqual(root, anchor))) return false;
  const checks = yield* Effect.forEach(path.checks, (check) =>
    verifySignatureCheck(signature, check),
  );
  return checks.length > 0 && checks.every(Boolean);
});

class TrustLookup implements Equal.Equal {
  constructor(
    readonly key: string,
    readonly trusted: Effect.Effect<boolean, LocalError>,
  ) {}

  [Equal.symbol](other: Equal.Equal): boolean {
    return "key" in other && other.key === this.key;
  }

  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

export const makeIcpBrasilTrust = Effect.fnUntraced(function* (services: ChainServices) {
  const digest = yield* Digest.Digest;
  const store = yield* loadTrustStore(icpBrasilTrustStoreSource);
  const roots = store.anchors
    .filter(({ kind }) => kind === "icpBrasil")
    .map(({ certificate }) => certificate);
  const cache = yield* Cache.makeWith((lookup: TrustLookup) => lookup.trusted, {
    capacity: 16,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? "1 minute" : 0),
  });
  return Effect.fnUntraced(function* (signer: SignerChain, at: Date) {
    const fingerprints = yield* Effect.forEach([signer.certificateDer, ...signer.chainDer], (der) =>
      digest.digestHex(Digest.sha256, der),
    );
    const key = JSON.stringify([signer.hash, Math.floor(at.getTime() / 60_000), fingerprints]);
    const trusted = chainTrusted(services, signer, roots, at).pipe(
      Effect.mapError(
        (error) =>
          new LocalError({
            code: "signFailed",
            ...(error._tag === "CmsError" ? { cmsCode: error.code } : { pdfCode: error.code }),
          }),
      ),
    );
    return yield* Cache.get(cache, new TrustLookup(key, trusted));
  });
});
