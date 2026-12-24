import { Cache, Clock, Duration, Effect, Equal, Exit, Hash, MutableRef, Option } from "effect";
import { Digest } from "effect/crypto";
import { LocalError } from "../rpc.js";
import type { SignatureEvidence, VerificationServices } from "../verification-evidence.js";
import type { CodecCertificate, CodecsService } from "../wasm/codecs.js";
import * as Traced from "../tracing.js";
import type { EvidenceFetchError } from "./config.js";
import { conclusiveRevocation } from "./decisions.js";
import { resolveRevocation } from "./resolve-revocation.js";
import type { makeRevocationCaches } from "./resolve-revocation.js";
import { evaluateRevocation } from "./revocation.js";

export type FetchedEvidence = {
  readonly certificates: Uint8Array[];
  readonly ocsp: Uint8Array[];
  readonly crls: Uint8Array[];
  readonly failures: Set<number>;
  readonly unusable: boolean;
  readonly fetchedAt: Date;
  readonly remaining: number;
};

export type Network = Effect.Success<ReturnType<typeof makeRevocationCaches>> & {
  readonly timeout: Duration.Duration;
  readonly hosts: ReadonlyArray<string>;
  readonly issuers: Cache.Cache<{ readonly url: string }, Uint8Array, EvidenceFetchError>;
};

export const codecsUnavailable = LocalError.fromPdfCore("operationUnavailable");

export const certificateInfo = (codecs: CodecsService, der: Uint8Array) =>
  codecs.certificate(der).pipe(
    Effect.asSome,
    Effect.catchTags({
      CertificateError: () => Effect.succeedNone,
      PdfCoreError: (error) => Effect.fail(codecsUnavailable(error)),
    }),
  );

class CertificateKey implements Equal.Equal {
  constructor(
    readonly sha256: string,
    readonly der: Uint8Array,
  ) {}

  [Equal.symbol](that: Equal.Equal): boolean {
    return "sha256" in that && that.sha256 === this.sha256;
  }

  [Hash.symbol](): number {
    return Hash.string(this.sha256);
  }
}

export type Certificates = (
  der: Uint8Array,
) => Effect.Effect<
  { readonly sha256: string; readonly info: Option.Option<CodecCertificate> },
  LocalError
>;

export const makeCertificates = Effect.fnUntraced(function* (
  codecs: CodecsService,
  digest: Digest.Digest["Service"],
) {
  const cache = yield* Cache.makeWith((key: CertificateKey) => certificateInfo(codecs, key.der), {
    capacity: 1024,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });
  return Effect.fnUntraced(function* (der: Uint8Array) {
    const sha256 = yield* digest.digestHex(Digest.sha256, der);
    return { sha256, info: yield* Cache.get(cache, new CertificateKey(sha256, der)) };
  }) satisfies Certificates;
});

const issuerLookupFailures: ReadonlySet<SignatureEvidence["pathFailure"]> = new Set([
  "anchorSignatureInvalid",
  "issuerNotFound",
  "pathSignatureInvalid",
]);

export const fetchOnline = Effect.fn(function* (
  network: Network,
  services: VerificationServices,
  certificates: Certificates,
  signatures: ReadonlyArray<SignatureEvidence | undefined>,
  budget: number,
  at: Date,
) {
  const fetched = {
    certificates: new Array<Uint8Array>(),
    ocsp: new Array<Uint8Array>(),
    crls: new Array<Uint8Array>(),
    failures: new Set<number>(),
    unusable: false,
  };
  const remaining = MutableRef.make(budget);
  const take = () => {
    if (MutableRef.get(remaining) <= 0) return false;
    MutableRef.decrement(remaining);
    return true;
  };
  const allowed = (candidate: string) => {
    if (!/^https?:\/\//.test(candidate) || !URL.canParse(candidate)) return false;
    const { hostname, username, password } = new URL(candidate);
    if (username !== "" || password !== "") return false;
    return network.hosts.some((pattern) =>
      pattern.startsWith("*.") ? hostname.endsWith(pattern.slice(1)) : hostname === pattern,
    );
  };
  const fetchIssuer = Effect.fnUntraced(function* (current: Uint8Array, index: number) {
    const { info } = yield* certificates(current);
    const urls = Option.getOrUndefined(info)?.profile?.caIssuerUrls ?? [];
    const url = urls.find(allowed);
    if (url === undefined || !take()) return undefined;
    const body = yield* Cache.get(network.issuers, { url }).pipe(
      Effect.timeout(network.timeout),
      Effect.option,
    );
    if (Option.isNone(body)) {
      fetched.failures.add(index);
      return undefined;
    }
    const direct = yield* certificates(body.value);
    const found = Option.isSome(direct.info)
      ? [body.value]
      : (Option.getOrUndefined(
          yield* services.codecs
            .signedData({ cms: body.value, at, inspect: true }, "cms.parse")
            .pipe(
              Effect.asSome,
              Effect.catchTags({
                CmsError: () => Effect.succeedNone,
                PdfCoreError: (error) => Effect.fail(codecsUnavailable(error)),
              }),
            ),
        )?.certificates ?? []);
    if (found.length === 0) {
      yield* Cache.invalidateWhen(network.issuers, { url }, (current) => current === body.value);
      fetched.unusable = true;
      fetched.failures.add(index);
      return undefined;
    }
    fetched.certificates.push(...found);
    return found.find((candidate) => candidate !== current);
  });
  for (const [index, entry] of signatures.entries()) {
    if (entry === undefined) continue;
    const signerDer = entry.signerReport.certificate;
    if (signerDer === undefined) continue;
    const path = entry.certificatePath;
    if (path.length === 0 && issuerLookupFailures.has(entry.pathFailure)) {
      yield* Effect.reduce(
        Array.from({ length: 4 }),
        (): Uint8Array | undefined => signerDer,
        (current) =>
          current === undefined ? Effect.succeed(undefined) : fetchIssuer(current, index),
      );
      continue;
    }
    for (const [link, certificate] of path.entries()) {
      const issuer = path[link + 1];
      if (issuer === undefined) continue;
      const known = yield* evaluateRevocation(
        {
          ocsp: [...entry.revocation.ocsp, ...fetched.ocsp],
          crls: [...entry.revocation.crls, ...fetched.crls],
        },
        [certificate, issuer],
        at,
        services,
      ).pipe(Effect.mapError(codecsUnavailable));
      if (conclusiveRevocation(known)) continue;
      const { info } = yield* certificates(certificate);
      const profile = Option.getOrUndefined(info)?.profile;
      const ocspUrl = profile?.ocspUrls.find(allowed);
      const crlUrl = profile?.crlUrls.find(allowed);
      const resolved = yield* resolveRevocation(
        services,
        network,
        certificate,
        issuer,
        at,
        ocspUrl,
        crlUrl,
        network.timeout,
        take,
      ).pipe(Effect.mapError(codecsUnavailable));
      if (resolved !== undefined) {
        fetched[resolved.source === "ocsp" ? "ocsp" : "crls"].push(resolved.bytes);
      } else if (ocspUrl !== undefined || crlUrl !== undefined) {
        fetched.failures.add(index);
      }
    }
  }
  return {
    ...fetched,
    fetchedAt: new Date(yield* Clock.currentTimeMillis),
    remaining: MutableRef.get(remaining),
  } satisfies FetchedEvidence;
}, Traced.withSpan("validation.fetch"));
