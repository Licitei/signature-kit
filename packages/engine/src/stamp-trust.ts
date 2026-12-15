import { Cache, Effect, Equal, Exit, Hash } from "effect";
import type { Signature } from "effect/crypto";
import { Base64 } from "effect/encoding";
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

export type TrustWindow = { readonly notBefore: number; readonly notAfter: number };

export const trustedWindow = Effect.fnUntraced(function* (
  { codecs, signature }: ChainServices,
  signer: SignerChain,
  roots: ReadonlyArray<Uint8Array>,
  at: Date,
) {
  if (roots.length === 0) return undefined;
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
  if (path?.kind !== "valid") return undefined;
  const anchor = path.chain.at(-1);
  if (anchor === undefined || !roots.some((root) => bytesEqual(root, anchor))) return undefined;
  const checks = yield* Effect.forEach(path.checks, (check) =>
    verifySignatureCheck(signature, check),
  );
  if (checks.length === 0 || !checks.every(Boolean)) return undefined;
  const validity = yield* Effect.forEach(path.chain, (der) => codecs.certificate(der));
  return {
    notBefore: Math.max(...validity.map(({ notBefore }) => notBefore.getTime())),
    notAfter: Math.min(...validity.map(({ notAfter }) => notAfter.getTime())),
  } satisfies TrustWindow;
});

export const chainTrusted = (
  services: ChainServices,
  signer: SignerChain,
  roots: ReadonlyArray<Uint8Array>,
  at: Date,
) => Effect.map(trustedWindow(services, signer, roots, at), (window) => window !== undefined);

class TrustLookup implements Equal.Equal {
  constructor(
    readonly key: string,
    readonly window: Effect.Effect<TrustWindow | undefined, LocalError>,
  ) {}

  [Equal.symbol](other: Equal.Equal): boolean {
    return "key" in other && other.key === this.key;
  }

  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

export const makeChainTrust = Effect.fnUntraced(function* (
  services: ChainServices,
  roots: ReadonlyArray<Uint8Array>,
) {
  const cache = yield* Cache.makeWith((lookup: TrustLookup) => lookup.window, {
    capacity: 16,
    timeToLive: (exit) => (Exit.isSuccess(exit) && exit.value !== undefined ? "1 minute" : 0),
  });
  return Effect.fnUntraced(function* (signer: SignerChain, at: Date) {
    const key = [
      signer.hash,
      ...[signer.certificateDer, ...signer.chainDer].map(Base64.encode),
    ].join(":");
    const window = trustedWindow(services, signer, roots, at).pipe(
      Effect.mapError(
        (error) =>
          new LocalError({
            code: "signFailed",
            ...(error._tag === "CmsError"
              ? { cmsCode: error.code }
              : error._tag === "PdfCoreError"
                ? { pdfCode: error.code }
                : { detail: error._tag === "CertificateError" ? error.code : error._tag }),
          }),
      ),
    );
    const trusted = yield* Cache.get(cache, new TrustLookup(key, window));
    const instant = at.getTime();
    return trusted !== undefined && trusted.notBefore <= instant && instant <= trusted.notAfter;
  });
});

export const makeIcpBrasilTrust = Effect.fnUntraced(function* (services: ChainServices) {
  const store = yield* loadTrustStore(icpBrasilTrustStoreSource);
  return yield* makeChainTrust(
    services,
    store.anchors.filter(({ kind }) => kind === "icpBrasil").map(({ certificate }) => certificate),
  );
});
