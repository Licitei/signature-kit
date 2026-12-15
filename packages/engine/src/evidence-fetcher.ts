import { Context, Duration, Effect, Layer, Schedule, Schema, Stream } from "effect";
import type { Scope } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { joinBytes } from "./bytes.js";
import { TimeoutMillisSchema } from "./cms/config.js";
import { checkUrl, NetworkPolicy, NetworkPolicyError } from "./network-policy.js";
import { EvidenceFetchError } from "./validation/config.js";
import type { EvidenceOperation } from "./validation/config.js";
import { EvidenceFetcher } from "./validation/evidence-fetcher.js";
import { Codecs } from "./wasm/codecs.js";
import * as Traced from "./tracing.js";

export { EvidenceFetcher, EvidenceFetchError };
export {
  defaultNetworkPolicyLayer,
  NetworkPolicy,
  NetworkPolicyError,
  networkPolicyLayer,
} from "./network-policy.js";
export type { NetworkPolicyOptions } from "./network-policy.js";
export { requestTimestampForImprint } from "./cms/timestamp.js";

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const transientStatuses = new Set([408, 429, 502, 503, 504]);

export const evidenceFetcherHttpLayer = Layer.effect(
  EvidenceFetcher,
  Effect.gen(function* () {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const policy = yield* NetworkPolicy;
    const fetchEvidence = Effect.fn(function* (
      operation: EvidenceOperation,
      address: string,
      request: Uint8Array | undefined,
      timeoutMillis = 15_000,
    ) {
      const timeout = yield* Schema.decodeUnknownEffect(TimeoutMillisSchema)(timeoutMillis).pipe(
        Effect.mapError(() => new EvidenceFetchError({ code: "invalidRequest", operation })),
      );
      if (!URL.canParse(address))
        return yield* new EvidenceFetchError({ code: "invalidUrl", operation });
      const url = new URL(address);
      if (
        (url.protocol !== "https:" && url.protocol !== "http:") ||
        url.username !== "" ||
        url.password !== ""
      ) {
        return yield* new EvidenceFetchError({ code: "invalidUrl", operation });
      }
      yield* checkUrl(policy, url).pipe(
        Effect.mapError(
          ({ code }) =>
            new EvidenceFetchError({
              code: code === "blockedHost" ? "blockedHost" : "transport",
              operation,
            }),
        ),
      );
      const httpRequest =
        operation === "crl" || operation === "certificate"
          ? HttpClientRequest.get(url, {
              accept:
                operation === "crl"
                  ? "application/pkix-crl"
                  : "application/pkix-cert, application/pkcs7-mime",
            })
          : HttpClientRequest.post(url, {
              accept:
                operation === "ocsp" ? "application/ocsp-response" : "application/timestamp-reply",
            }).pipe(
              HttpClientRequest.bodyUint8Array(
                new Uint8Array(request ?? []),
                operation === "ocsp" ? "application/ocsp-request" : "application/timestamp-query",
              ),
            );
      if (
        operation !== "crl" &&
        operation !== "certificate" &&
        (request === undefined || request.length === 0 || request.length > MAX_RESPONSE_BYTES)
      ) {
        return yield* new EvidenceFetchError({ code: "invalidRequest", operation });
      }
      const exchange = Effect.scoped(
        Effect.gen(function* () {
          const response = yield* client.execute(httpRequest).pipe(
            Effect.updateContext((context: Context.Context<Scope.Scope>) =>
              Context.add(context, FetchHttpClient.RequestInit, {
                ...Context.getOrUndefined(context, FetchHttpClient.RequestInit),
                redirect: "manual",
              }),
            ),
            Effect.withTracerEnabled(false),
            Effect.mapError(
              ({ reason }) =>
                new EvidenceFetchError({
                  code:
                    reason._tag !== "TransportError"
                      ? "invalidRequest"
                      : Schema.is(NetworkPolicyError)(reason.cause) &&
                          reason.cause.code === "blockedHost"
                        ? "blockedHost"
                        : "transport",
                  operation,
                }),
            ),
          );
          yield* Effect.annotateCurrentSpan("http.response.status_code", response.status);
          if (response.status < 200 || response.status >= 300) {
            return yield* new EvidenceFetchError({
              code: "status",
              operation,
              status: response.status,
            });
          }
          const parts: Uint8Array[] = [];
          const length = yield* response.stream.pipe(
            Stream.mapError(() => new EvidenceFetchError({ code: "response", operation })),
            Stream.runFoldEffect(
              () => 0,
              (total, part) => {
                const next = total + part.length;
                if (next > MAX_RESPONSE_BYTES)
                  return Effect.fail(new EvidenceFetchError({ code: "response", operation }));
                parts.push(part);
                return Effect.succeed(next);
              },
            ),
          );
          if (length === 0) return yield* new EvidenceFetchError({ code: "response", operation });
          return joinBytes(parts);
        }),
      );
      return yield* exchange.pipe(
        Effect.retry({
          times: 2,
          schedule: Schedule.exponential(Duration.millis(100)),
          while: ({ code, status }) =>
            code === "transport" ||
            (code === "status" && status !== undefined && transientStatuses.has(status)),
        }),
        Effect.timeoutOrElse({
          duration: Duration.millis(timeout),
          orElse: () => Effect.fail(new EvidenceFetchError({ code: "timeout", operation })),
        }),
        Traced.withSpan(httpRequest.method, {
          kind: "client",
          attributes: { "http.request.method": httpRequest.method, "server.address": url.hostname },
        }),
      );
    });
    return EvidenceFetcher.of({
      ocsp: (url, request, timeoutMillis) => fetchEvidence("ocsp", url, request, timeoutMillis),
      crl: (url, timeoutMillis) => fetchEvidence("crl", url, undefined, timeoutMillis),
      certificate: (url, timeoutMillis) =>
        fetchEvidence("certificate", url, undefined, timeoutMillis),
      timestamp: (url, request, timeoutMillis) =>
        fetchEvidence("timestamp", url, request, timeoutMillis),
    });
  }),
);

const OcspEvidenceRequestSchema = Schema.Struct({
  certificate: Schema.Uint8Array,
  issuer: Schema.Uint8Array,
  url: Schema.NonEmptyString,
  timeoutMillis: Schema.optional(TimeoutMillisSchema),
});
export type OcspEvidenceRequest = (typeof OcspEvidenceRequestSchema)["Type"];

export const requestOcsp = Effect.fn(function* (input: OcspEvidenceRequest) {
  const { certificate, issuer, url, timeoutMillis } = yield* Schema.decodeUnknownEffect(
    OcspEvidenceRequestSchema,
  )(input).pipe(
    Effect.mapError(() => new EvidenceFetchError({ code: "invalidRequest", operation: "ocsp" })),
  );
  const codecs = yield* Codecs;
  const request = yield* codecs
    .ocspRequest(certificate, issuer)
    .pipe(
      Effect.catchTag("CertificateError", () =>
        Effect.fail(new EvidenceFetchError({ code: "invalidRequest", operation: "ocsp" })),
      ),
    );
  const fetcher = yield* EvidenceFetcher;
  return yield* fetcher.ocsp(url, request, timeoutMillis);
}, Traced.withSpan("evidence.ocsp"));
