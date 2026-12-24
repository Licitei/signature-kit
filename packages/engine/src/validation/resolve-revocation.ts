import { Cache, Clock, Duration, Effect, Option } from "effect";
import { MAX_NATIVE_TIMEOUT_MILLIS } from "../cms/config.js";
import type { PdfCoreError } from "../wasm/config.js";
import type { EvidenceFetchError } from "./config.js";
import type { EvidenceFetcher } from "./evidence-fetcher.js";
import { evaluateRevocation } from "./revocation.js";
import type { Moment, RevocationServices } from "./revocation.js";
import { conclusiveRevocation } from "./decisions.js";
import * as Traced from "../tracing.js";

type OcspKey = { readonly url: string; readonly request: Uint8Array };
type CrlKey = { readonly url: string };

export const LOOKUP_CEILING_MILLIS = MAX_NATIVE_TIMEOUT_MILLIS;

const evidenceTimeToLive = (exit: { readonly _tag: "Success" | "Failure" }) =>
  exit._tag === "Success" ? Duration.minutes(10) : Duration.zero;

export const makeRevocationCaches = Effect.fn(function* (fetcher: EvidenceFetcher["Service"]) {
  const crls = yield* Cache.makeWith(({ url }: CrlKey) => fetcher.crl(url, LOOKUP_CEILING_MILLIS), {
    capacity: 64,
    timeToLive: evidenceTimeToLive,
  });
  const ocsp = yield* Cache.makeWith(
    ({ url, request }: OcspKey) => fetcher.ocsp(url, request, LOOKUP_CEILING_MILLIS),
    { capacity: 64, timeToLive: evidenceTimeToLive },
  );
  return { crls, ocsp };
});

const freshEvidence = <K>(
  cache: Cache.Cache<K, Uint8Array, EvidenceFetchError>,
  key: K,
  conclusive: (bytes: Uint8Array, moment: Moment) => Effect.Effect<boolean, PdfCoreError>,
  { at, horizon }: { readonly at: Date; readonly horizon: Date | undefined },
  acceptsExpired: boolean,
  timeout: Duration.Duration,
) =>
  Effect.gen(function* () {
    const now = Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis));
    const applies = Effect.fnUntraced(function* (bytes: Uint8Array) {
      return yield* conclusive(bytes, { at, horizon: horizon ?? (yield* now) });
    });
    const current = Effect.fnUntraced(function* (bytes: Uint8Array) {
      const today = yield* now;
      return today <= at || (yield* conclusive(bytes, { at: today, horizon: today }));
    });
    const cached = yield* Cache.getSuccess(cache, key);
    if (Option.isSome(cached)) {
      if ((yield* applies(cached.value)) && (yield* current(cached.value))) return cached.value;
      yield* Cache.invalidateWhen(cache, key, (value) => value === cached.value);
    }
    const bytes = yield* Cache.get(cache, key);
    if ((yield* applies(bytes)) && (acceptsExpired || (yield* current(bytes)))) return bytes;
    yield* Cache.invalidateWhen(cache, key, (value) => value === bytes);
    return undefined;
  }).pipe(
    Effect.timeout(timeout),
    Effect.catchTags({
      EvidenceFetchError: () => Effect.succeed(undefined),
      TimeoutError: () => Effect.succeed(undefined),
    }),
  );

export const resolveRevocation = Effect.fn(function* (
  services: RevocationServices,
  caches: Effect.Success<ReturnType<typeof makeRevocationCaches>>,
  certificate: Uint8Array,
  issuer: Uint8Array,
  { at, horizon }: { readonly at: Date; readonly horizon: Date | undefined },
  ocspUrl: string | undefined,
  crlUrl: string | undefined,
  timeout: Duration.Duration,
  take: () => boolean,
) {
  const conclusive = (source: "ocsp" | "crl") => (bytes: Uint8Array, moment: Moment) =>
    evaluateRevocation(
      source === "ocsp" ? { ocsp: [bytes], crls: [] } : { ocsp: [], crls: [bytes] },
      [certificate, issuer],
      moment,
      services,
    ).pipe(Effect.map(conclusiveRevocation));
  if (ocspUrl !== undefined && take()) {
    const request = yield* services.codecs.ocspRequest(certificate, issuer).pipe(
      Effect.asSome,
      Effect.catchTag("CertificateError", () => Effect.succeedNone),
    );
    if (Option.isSome(request)) {
      const bytes = yield* freshEvidence(
        caches.ocsp,
        { url: ocspUrl, request: request.value },
        conclusive("ocsp"),
        { at, horizon },
        false,
        timeout,
      );
      if (bytes !== undefined) return { source: "ocsp", bytes } as const;
    }
  }
  if (crlUrl !== undefined && take()) {
    const bytes = yield* freshEvidence(
      caches.crls,
      { url: crlUrl },
      conclusive("crl"),
      { at, horizon },
      true,
      timeout,
    );
    if (bytes !== undefined) return { source: "crl", bytes } as const;
  }
  return undefined;
}, Traced.withSpan("validation.resolveRevocation"));
