import { Cache, Clock, Duration, Effect, Option } from "effect";
import type { EvidenceFetcher } from "./evidence-fetcher.js";
import { evaluateRevocation } from "./revocation.js";
import type { RevocationServices } from "./revocation.js";
import { conclusiveRevocation } from "./decisions.js";

type OcspKey = { readonly url: string; readonly request: Uint8Array };

export const makeRevocationCaches = Effect.fn(function* (fetcher: EvidenceFetcher["Service"]) {
  const crls = yield* Cache.makeWith((url: string) => fetcher.crl(url), {
    capacity: 64,
    timeToLive: (exit) => (exit._tag === "Success" ? Duration.minutes(10) : Duration.zero),
  });
  const ocsp = yield* Cache.makeWith(({ url, request }: OcspKey) => fetcher.ocsp(url, request), {
    capacity: 64,
    timeToLive: (exit) => (exit._tag === "Success" ? Duration.minutes(10) : Duration.zero),
  });
  return { crls, ocsp };
});

export const resolveRevocation = Effect.fn("validation.resolveRevocation")(function* (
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
      const key = { url: ocspUrl, request: request.value };
      const cached = yield* Cache.has(caches.ocsp, key);
      for (let attempt = 0; attempt <= Number(cached); attempt++) {
        const response = yield* Cache.get(caches.ocsp, key).pipe(
          Effect.timeout(timeout),
          Effect.option,
        );
        if (Option.isNone(response)) break;
        const now = new Date(yield* Clock.currentTimeMillis);
        if (
          (yield* evaluate("ocsp", response.value, at)) &&
          (now <= at || (yield* evaluate("ocsp", response.value, now)))
        ) {
          return { source: "ocsp", bytes: response.value } as const;
        }
        yield* Cache.invalidate(caches.ocsp, key);
      }
    }
  }
  if (crlUrl !== undefined && take()) {
    const crl = yield* Cache.get(caches.crls, crlUrl).pipe(Effect.timeout(timeout), Effect.option);
    if (Option.isSome(crl)) {
      if (yield* evaluate("crl", crl.value, at))
        return { source: "crl", bytes: crl.value } as const;
      yield* Cache.invalidate(caches.crls, crlUrl);
    }
  }
  return undefined;
});
