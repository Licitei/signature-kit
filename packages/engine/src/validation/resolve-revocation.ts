import { Cache, Clock, Duration, Effect, Option } from "effect";
import { MAX_NATIVE_TIMEOUT_MILLIS } from "../cms/config.js";
import type { EvidenceFetcher } from "./evidence-fetcher.js";
import { evaluateRevocation } from "./revocation.js";
import type { RevocationServices } from "./revocation.js";
import { conclusiveRevocation } from "./decisions.js";
import * as Traced from "../tracing.js";

type OcspKey = {
  readonly url: string;
  readonly request: Uint8Array;
  readonly timeoutMillis: number;
};
type CrlKey = { readonly url: string; readonly timeoutMillis: number };

const retryStale = Effect.fnUntraced(function* <E, R>(
  cached: boolean,
  attempt: Effect.Effect<Uint8Array | "missing" | "stale", E, R>,
) {
  const first = yield* attempt;
  return first === "stale" && cached ? yield* attempt : first;
});

export const fetchTimeoutMillis = (timeout: Duration.Duration) =>
  Math.min(MAX_NATIVE_TIMEOUT_MILLIS, Math.ceil(Duration.toMillis(timeout)));

export const makeRevocationCaches = Effect.fn(function* (fetcher: EvidenceFetcher["Service"]) {
  const crls = yield* Cache.makeWith(
    ({ url, timeoutMillis }: CrlKey) => fetcher.crl(url, timeoutMillis),
    {
      capacity: 64,
      timeToLive: (exit) => (exit._tag === "Success" ? Duration.minutes(10) : Duration.zero),
    },
  );
  const ocsp = yield* Cache.makeWith(
    ({ url, request, timeoutMillis }: OcspKey) => fetcher.ocsp(url, request, timeoutMillis),
    {
      capacity: 64,
      timeToLive: (exit) => (exit._tag === "Success" ? Duration.minutes(10) : Duration.zero),
    },
  );
  return { crls, ocsp };
});

export const resolveRevocation = Effect.fn(function* (
  services: RevocationServices,
  caches: Effect.Success<ReturnType<typeof makeRevocationCaches>>,
  certificate: Uint8Array,
  issuer: Uint8Array,
  at: Date,
  ocspUrl: string | undefined,
  crlUrl: string | undefined,
  timeout: Duration.Duration,
  take: () => boolean,
) {
  const timeoutMillis = fetchTimeoutMillis(timeout);
  const evaluate = (source: "ocsp" | "crl", bytes: Uint8Array, time: Date) =>
    evaluateRevocation(
      source === "ocsp" ? { ocsp: [bytes], crls: [] } : { ocsp: [], crls: [bytes] },
      [certificate, issuer],
      time,
      services,
    ).pipe(
      Effect.map(conclusiveRevocation),
      Effect.orElseSucceed(() => false),
    );
  if (ocspUrl !== undefined && take()) {
    const request = yield* services.codecs.ocspRequest(certificate, issuer).pipe(Effect.option);
    if (Option.isSome(request)) {
      const key = { url: ocspUrl, request: request.value, timeoutMillis };
      const cached = yield* Cache.has(caches.ocsp, key);
      const attempt = Effect.gen(function* () {
        const response = yield* Cache.get(caches.ocsp, key).pipe(
          Effect.timeout(timeout),
          Effect.option,
        );
        if (Option.isNone(response)) return "missing" as const;
        const now = new Date(yield* Clock.currentTimeMillis);
        if (
          (yield* evaluate("ocsp", response.value, at)) &&
          (now <= at || (yield* evaluate("ocsp", response.value, now)))
        ) {
          return response.value;
        }
        yield* Cache.invalidate(caches.ocsp, key);
        return "stale" as const;
      });
      const bytes = yield* retryStale(cached, attempt);
      if (typeof bytes !== "string") return { source: "ocsp", bytes } as const;
    }
  }
  if (crlUrl !== undefined && take()) {
    const key = { url: crlUrl, timeoutMillis };
    const cached = yield* Cache.has(caches.crls, key);
    const attempt = Effect.gen(function* () {
      const crl = yield* Cache.get(caches.crls, key).pipe(Effect.timeout(timeout), Effect.option);
      if (Option.isNone(crl)) return "missing" as const;
      if (yield* evaluate("crl", crl.value, at)) return crl.value;
      yield* Cache.invalidate(caches.crls, key);
      return "stale" as const;
    });
    const bytes = yield* retryStale(cached, attempt);
    if (typeof bytes !== "string") return { source: "crl", bytes } as const;
  }
  return undefined;
}, Traced.withSpan("validation.resolveRevocation"));
