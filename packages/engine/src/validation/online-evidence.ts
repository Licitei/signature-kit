import { Cache, Clock, Duration, Effect, Equal, Exit, Hash, MutableRef, Option } from "effect";
import { Digest } from "effect/crypto";
import { LocalError } from "../rpc.js";
import { allowsUrl } from "../network-policy.js";
import type { SignatureEvidence, VerificationServices } from "../verification-evidence.js";
import type { CodecCertificate, CodecsService } from "../wasm/codecs.js";
import * as Traced from "../tracing.js";
import type { EvidenceFetchError } from "./config.js";
import { conclusiveRevocation, isSuspended } from "./decisions.js";
import { resolveRevocation } from "./resolve-revocation.js";
import type { makeRevocationCaches } from "./resolve-revocation.js";
import { evaluateRevocation } from "./revocation.js";
import type { RevocationEvidence } from "./revocation.js";
import type { JudgedTimestamp } from "./timestamps.js";

export type FetchedEvidence = {
  readonly certificates: ReadonlyArray<Uint8Array>;
  readonly ocsp: ReadonlyArray<Uint8Array>;
  readonly crls: ReadonlyArray<Uint8Array>;
  readonly failures: ReadonlySet<number>;
  readonly unusable: boolean;
  readonly fetchedAt: Date;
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

export const makeOnlineEvidence = (
  network: Network,
  services: VerificationServices,
  certificates: Certificates,
  budget: number,
  { at, horizon }: { readonly at: Date; readonly horizon: Date | undefined },
) => {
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
  const allowed = (candidate: string) => allowsUrl(network.hosts, candidate);
  const visited = new Set<string>();
  const unreachable = new Set<string>();
  const fetchIssuers = Effect.fnUntraced(function* (current: Uint8Array, index: number) {
    const { sha256, info } = yield* certificates(current);
    if (visited.has(sha256)) {
      if (unreachable.has(sha256)) fetched.failures.add(index);
      return [];
    }
    visited.add(sha256);
    const subject = Option.getOrUndefined(info);
    const url = subject?.profile?.caIssuerUrls.find(allowed);
    if (url === undefined || !take()) return [];
    const body = yield* Cache.get(network.issuers, { url }).pipe(
      Effect.timeout(network.timeout),
      Effect.option,
    );
    if (Option.isNone(body)) {
      unreachable.add(sha256);
      fetched.failures.add(index);
      return [];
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
      unreachable.add(sha256);
      fetched.failures.add(index);
      return [];
    }
    fetched.certificates.push(...found);
    return yield* Effect.filter(found, (candidate) =>
      Effect.map(
        certificates(candidate),
        (issuer) => Option.getOrUndefined(issuer.info)?.subject.raw === subject?.issuer.raw,
      ),
    );
  });
  const extendPath = (certificate: Uint8Array, index: number) =>
    Effect.reduce(
      Array.from({ length: 4 }),
      (): ReadonlyArray<Uint8Array> => [certificate],
      (current) =>
        Effect.map(
          Effect.forEach(current, (issued) => fetchIssuers(issued, index)),
          (issuers) => issuers.flat(),
        ),
    );
  const answered = new Set<string>();
  const unresolved = new Set<string>();
  const consult = Effect.fnUntraced(function* (
    path: ReadonlyArray<Uint8Array>,
    embedded: RevocationEvidence,
    index: number,
  ) {
    for (const [link, certificate] of path.entries()) {
      const issuer = path[link + 1];
      if (issuer === undefined) continue;
      const known = yield* evaluateRevocation(
        {
          ocsp: [...embedded.ocsp, ...fetched.ocsp],
          crls: [...embedded.crls, ...fetched.crls],
        },
        [certificate, issuer],
        { at, horizon: horizon ?? new Date(yield* Clock.currentTimeMillis) },
        services,
      ).pipe(Effect.mapError(codecsUnavailable));
      if (conclusiveRevocation(known) && !isSuspended(known)) continue;
      const { sha256, info } = yield* certificates(certificate);
      const pair = `${sha256}:${(yield* certificates(issuer)).sha256}`;
      if (answered.has(pair)) continue;
      if (unresolved.has(pair)) {
        fetched.failures.add(index);
        continue;
      }
      const profile = Option.getOrUndefined(info)?.profile;
      const ocspUrl = profile?.ocspUrls.find(allowed);
      const crlUrl = profile?.crlUrls.find(allowed);
      if (ocspUrl === undefined && crlUrl === undefined) continue;
      if (MutableRef.get(remaining) <= 0) continue;
      const resolved = yield* resolveRevocation(
        services,
        network,
        certificate,
        issuer,
        { at, horizon },
        ocspUrl,
        crlUrl,
        network.timeout,
        take,
      ).pipe(Effect.mapError(codecsUnavailable));
      if (resolved === undefined) {
        unresolved.add(pair);
        fetched.failures.add(index);
      } else {
        answered.add(pair);
        fetched[resolved.source === "ocsp" ? "ocsp" : "crls"].push(resolved.bytes);
      }
    }
  });
  const signatures = Effect.fn(function* (rows: ReadonlyArray<SignatureEvidence | undefined>) {
    for (const [index, entry] of rows.entries()) {
      const signerDer = entry?.signerReport.certificate;
      if (entry === undefined || signerDer === undefined) continue;
      if (
        entry.certificatePath.length === 0 &&
        entry.outcome === "valid" &&
        issuerLookupFailures.has(entry.pathFailure)
      ) {
        yield* extendPath(signerDer, index);
        continue;
      }
      yield* consult(entry.certificatePath, entry.revocation, index);
    }
  }, Traced.withSpan("validation.fetch"));
  const timestampIssuers = Effect.fn(function* (rows: ReadonlyArray<JudgedTimestamp>) {
    for (const { path, certificate, dictionary } of rows)
      if (path.length === 0) yield* extendPath(certificate, dictionary);
  }, Traced.withSpan("validation.fetch"));
  const timestamps = Effect.fn(function* (
    rows: ReadonlyArray<JudgedTimestamp>,
    embedded: RevocationEvidence,
  ) {
    for (const { path, dictionary } of rows) yield* consult(path, embedded, dictionary);
  }, Traced.withSpan("validation.fetch"));
  const snapshot = Clock.currentTimeMillis.pipe(
    Effect.map((now): FetchedEvidence => ({
      certificates: [...fetched.certificates],
      ocsp: [...fetched.ocsp],
      crls: [...fetched.crls],
      failures: new Set(fetched.failures),
      unusable: fetched.unusable,
      fetchedAt: new Date(now),
    })),
  );
  return { signatures, timestampIssuers, timestamps, snapshot };
};
