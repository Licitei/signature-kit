import { timestampResponse } from "../fixtures/timestamp-response.js";
import type { TimestampSigner } from "../fixtures/timestamp-response.js";
import { describe, expect, it } from "@effect/vitest";
import * as asn1js from "asn1js";
import { Effect, Fiber, Layer, MutableRef } from "effect";
import * as pkijs from "pkijs";
import { Digest } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { localHttpServer } from "../../../../tooling/testing/local-http.js";
import { evidenceFetcherHttpLayer, networkPolicyLayer } from "../../src/evidence-fetcher.js";
import { requestTimestampForImprint } from "../../src/cms/timestamp";
import { digestAlgorithm } from "../../src/crypto/config";
import { webCryptoLayer } from "../../src/engine";
import { codecsTestLayer } from "../fixtures/codecs.js";

type TimestampRequest = Omit<Parameters<typeof requestTimestampForImprint>[0], "imprint"> & {
  readonly data: Uint8Array;
};

const requestTimestamp = ({ data, ...input }: TimestampRequest) =>
  Digest.Digest.use((digest) => digest.digest(digestAlgorithm(input.hashAlgorithm), data)).pipe(
    Effect.orDie,
    Effect.flatMap((imprint) => requestTimestampForImprint({ ...input, imprint })),
    Effect.provide([webCryptoLayer, codecsTestLayer]),
  );

const TSA_TIMESTAMPING_KEY_PURPOSE_OID = "1.3.6.1.5.5.7.3.8";

const invalidTimeoutMillis: ReadonlyArray<number> = [
  Number.NaN,
  Number.NEGATIVE_INFINITY,
  Number.POSITIVE_INFINITY,
  -1,
  0.5,
  2 ** 31,
];
type TsaSignerOptions = {
  readonly keyUsage?: number;
  readonly timestampingEku?: boolean;
  readonly notAfter?: Date;
};

type RsaHashedKeyAlgorithm = RsaHashedKeyGenParams & {
  hash: Algorithm;
};

const isRsaHashedKeyAlgorithm = (algorithm: object): algorithm is RsaHashedKeyAlgorithm =>
  "name" in algorithm &&
  algorithm.name === "RSASSA-PKCS1-v1_5" &&
  "modulusLength" in algorithm &&
  typeof algorithm.modulusLength === "number" &&
  "publicExponent" in algorithm &&
  algorithm.publicExponent instanceof Uint8Array &&
  algorithm.publicExponent.buffer instanceof ArrayBuffer &&
  "hash" in algorithm &&
  algorithm.hash !== null &&
  typeof algorithm.hash === "object" &&
  "name" in algorithm.hash &&
  typeof algorithm.hash.name === "string";

const createTsaSigner = async ({
  keyUsage,
  timestampingEku = true,
  notAfter = new Date("2030-01-01T00:00:00Z"),
}: TsaSignerOptions = {}): Promise<TimestampSigner> => {
  const cryptoEngine = pkijs.getCrypto(true);
  const parameters = pkijs.getAlgorithmParameters("RSASSA-PKCS1-v1_5", "generateKey");
  const keyAlgorithm: RsaHashedKeyAlgorithm = isRsaHashedKeyAlgorithm(parameters.algorithm)
    ? parameters.algorithm
    : {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array(Uint8Array.of(1, 0, 1)),
        hash: { name: "SHA-256" },
      };
  keyAlgorithm.hash.name = "SHA-256";
  const keyPair = await cryptoEngine.generateKey(keyAlgorithm, true, parameters.usages);
  const certificate = new pkijs.Certificate();
  certificate.version = 2;
  certificate.serialNumber.valueBlock.valueDec = 1;
  certificate.issuer.typesAndValues.push(
    pkijs.AttributeTypeAndValue.fromBER(
      new asn1js.Sequence({
        value: [
          new asn1js.ObjectIdentifier({ value: "2.5.4.3" }),
          new asn1js.BmpString({ value: "SignatureKit Test TSA" }),
        ],
      }).toBER(false),
    ),
  );
  certificate.subject.typesAndValues.push(
    pkijs.AttributeTypeAndValue.fromBER(
      new asn1js.Sequence({
        value: [
          new asn1js.ObjectIdentifier({ value: "2.5.4.3" }),
          new asn1js.BmpString({ value: "SignatureKit Test TSA" }),
        ],
      }).toBER(false),
    ),
  );
  certificate.notBefore.value = new Date("2020-01-01T00:00:00Z");
  certificate.notAfter.value = notAfter;
  const basicConstraints = new pkijs.BasicConstraints({ cA: true, pathLenConstraint: 0 });
  const extensions = [
    new pkijs.Extension({
      extnID: "2.5.29.19",
      critical: true,
      extnValue: basicConstraints.toSchema().toBER(false),
      parsedValue: basicConstraints,
    }),
  ];
  if (timestampingEku) {
    const extendedKeyUsage = new pkijs.ExtKeyUsage({
      keyPurposes: [TSA_TIMESTAMPING_KEY_PURPOSE_OID],
    });
    extensions.push(
      new pkijs.Extension({
        extnID: "2.5.29.37",
        critical: true,
        extnValue: extendedKeyUsage.toSchema().toBER(false),
        parsedValue: extendedKeyUsage,
      }),
    );
  }
  if (keyUsage !== undefined) {
    const keyUsageBits = new asn1js.BitString({
      valueHex: new Uint8Array(Uint8Array.of(keyUsage)).buffer,
    });
    extensions.push(
      new pkijs.Extension({
        extnID: "2.5.29.15",
        critical: true,
        extnValue: keyUsageBits.toBER(false),
        parsedValue: keyUsageBits,
      }),
    );
  }
  certificate.extensions = extensions;
  await certificate.subjectPublicKeyInfo.importKey(keyPair.publicKey);
  await certificate.sign(keyPair.privateKey, "SHA-256");

  return {
    certificate,
    certificateDer: new Uint8Array(certificate.toSchema(true).toBER(false)),
    privateKey: keyPair.privateKey,
  };
};

const httpEvidence = evidenceFetcherHttpLayer.pipe(
  Layer.provide([FetchHttpClient.layer, networkPolicyLayer({ allowPrivateHosts: true })]),
);
const timestampInput = (tsaUrl: string, signer: TimestampSigner): TimestampRequest => ({
  data: new Uint8Array([1, 2, 3]),
  tsaUrl,
  trustedRoots: [signer.certificateDer],
  hashAlgorithm: "sha256",
});

describe("RFC 3161 timestamps", () => {
  it.effect("rejects invalid timestamp timeouts before requesting evidence", () =>
    Effect.gen(function* () {
      const local = yield* localHttpServer(async () => ({ status: 500 }));
      const signer = yield* Effect.promise(() => createTsaSigner());
      for (const timeoutMillis of invalidTimeoutMillis) {
        const error = yield* Effect.flip(
          requestTimestamp({
            ...timestampInput(local.baseUrl, signer),
            timeoutMillis,
          }),
        );
        expect(error.code).toBe("cms.TIMESTAMP_ERROR");
      }
      expect(local.requests).toEqual([]);
    }).pipe(Effect.provide(httpEvidence)),
  );

  it.live("redacts credentials, query, and fragment from timestamp diagnostics", () =>
    Effect.gen(function* () {
      const signer = yield* Effect.promise(() => createTsaSigner());
      const local = yield* localHttpServer(async () => ({ status: 403, body: "denied" }));
      const transport = new URL("/tsa?token=secret#fragment", local.baseUrl);
      const denied = yield* Effect.flip(requestTimestamp(timestampInput(transport.href, signer)));
      expect(denied).toMatchObject({
        code: "cms.TIMESTAMP_ERROR",
        operation: "cms.timestamp",
        evidenceCode: "status",
        status: 403,
      });
      expect(denied.reason).toBeUndefined();
      expect(denied.message).toBe("RFC 3161 timestamp request failed. (status, HTTP 403)");
      transport.username = "alice";
      transport.password = "secret";
      const credentials = yield* Effect.flip(
        requestTimestamp(timestampInput(transport.href, signer)),
      );
      expect(credentials).toMatchObject({
        code: "cms.TIMESTAMP_ERROR",
        operation: "cms.timestamp",
        evidenceCode: "invalidUrl",
      });
      expect(credentials.status).toBeUndefined();
      for (const error of [denied, credentials]) {
        const serialized = JSON.stringify(error) + error.message;
        expect(serialized).not.toContain("/tsa");
        expect(serialized).not.toContain("secret");
        expect(serialized).not.toContain("fragment");
        expect(serialized).not.toContain("alice");
      }
      expect(local.requests).toHaveLength(1);
    }).pipe(Effect.provide(httpEvidence)),
  );

  it.effect("reports invalid timestamp input with its schema and issue", () =>
    Effect.gen(function* () {
      const local = yield* localHttpServer(async () => ({ status: 500 }));
      const signer = yield* Effect.promise(() => createTsaSigner());
      const error = yield* Effect.flip(
        requestTimestamp({ ...timestampInput(local.baseUrl, signer), tsaUrl: "" }),
      );
      expect(error).toMatchObject({
        code: "cms.TIMESTAMP_ERROR",
        operation: "cms.timestamp",
        schemaName: "TimestampImprintRequest",
      });
      expect(error.issueMessage).toEqual(expect.any(String));
      expect(error.reason).toBeUndefined();
      expect(error.message).toBe("RFC 3161 timestamp request failed.");
      expect(local.requests).toEqual([]);
    }).pipe(Effect.provide(httpEvidence)),
  );

  it.live("accepts an RFC 3161 response from an explicit fetcher", () =>
    Effect.gen(function* () {
      const signer = yield* Effect.promise(() => createTsaSigner());
      const local = yield* localHttpServer(async ({ bodyBytes }) => ({
        status: 200,
        body: await timestampResponse(bodyBytes, signer),
      }));
      const input = timestampInput(local.baseUrl, signer);
      const token = yield* requestTimestamp(input).pipe(Effect.provide(httpEvidence));
      expect(token.byteLength).toBeGreaterThan(0);
      expect(local.requests[0]).toMatchObject({
        method: "POST",
        headers: {
          "content-type": "application/timestamp-query",
          accept: "application/timestamp-reply",
        },
      });
    }),
  );

  it.live.each([
    ["one hour behind the clock", undefined, 60 * 60_000],
    ["just beyond the tolerated clock skew", undefined, 5 * 60_000 + 30_000],
    [
      "inside the validity of an expired TSA certificate",
      new Date("2021-01-01T00:00:00Z"),
      Date.now() - Date.parse("2020-06-01T12:00:00Z"),
    ],
  ] as const)("rejects a live response generated %s", ([, notAfter, age]) =>
    Effect.gen(function* () {
      const signer = yield* Effect.promise(() =>
        createTsaSigner(notAfter === undefined ? {} : { notAfter }),
      );
      const local = yield* localHttpServer(async ({ bodyBytes }) => ({
        status: 200,
        body: await timestampResponse(bodyBytes, signer, { genTime: new Date(Date.now() - age) }),
      }));
      const error = yield* Effect.flip(requestTimestamp(timestampInput(local.baseUrl, signer)));
      expect(error).toMatchObject({ code: "cms.TIMESTAMP_ERROR", operation: "cms.timestamp" });
      expect(error.reason).toContain("current clock");
    }).pipe(Effect.provide(httpEvidence)),
  );

  it.live("accepts a TSA clock slightly behind the local clock", () =>
    Effect.gen(function* () {
      const signer = yield* Effect.promise(() => createTsaSigner());
      const local = yield* localHttpServer(async ({ bodyBytes }) => ({
        status: 200,
        body: await timestampResponse(bodyBytes, signer, {
          genTime: new Date(Date.now() - 4 * 60_000),
        }),
      }));
      expect(
        (yield* requestTimestamp(timestampInput(local.baseUrl, signer))).byteLength,
      ).toBeGreaterThan(0);
    }).pipe(Effect.provide(httpEvidence)),
  );

  it.live.each([
    "unsigned",
    "trailing",
    "noEku",
    "keyUsage",
    "noAttributes",
    "wrongBinding",
    "untrusted",
    "forged",
  ] satisfies Array<
    | "unsigned"
    | "trailing"
    | "noEku"
    | "keyUsage"
    | "noAttributes"
    | "wrongBinding"
    | "untrusted"
    | "forged"
  >)("rejects the %s timestamp response", (variant) =>
    Effect.gen(function* () {
      const signer = yield* Effect.promise(() =>
        createTsaSigner({
          timestampingEku: variant !== "noEku",
          ...(variant === "keyUsage" ? { keyUsage: 0x24 } : {}),
        }),
      );
      const decoy =
        variant === "wrongBinding" || variant === "untrusted"
          ? yield* Effect.promise(() => createTsaSigner())
          : undefined;
      const local = yield* localHttpServer(async ({ bodyBytes }) => {
        const response = await timestampResponse(
          bodyBytes,
          variant === "unsigned" ? undefined : signer,
          {
            includeSignedAttributes: variant !== "noAttributes",
            tamperSignature: variant === "forged",
            ...(variant === "wrongBinding" && decoy !== undefined
              ? { signingCertificateDers: [decoy.certificateDer, signer.certificateDer] }
              : {}),
          },
        );
        if (variant !== "trailing") return { status: 200, body: response };
        const body = new Uint8Array(response.length + 1);
        body.set(response);
        return { status: 200, body };
      });
      const error = yield* Effect.flip(
        requestTimestamp(
          timestampInput(
            local.baseUrl,
            variant === "untrusted" && decoy !== undefined ? decoy : signer,
          ),
        ),
      );
      expect(error.code).toBe("cms.TIMESTAMP_ERROR");
      const reasons = {
        unsigned: "valid signed RFC 3161",
        trailing: "trailing bytes",
        noEku: "critical timestamping-only",
        keyUsage: "critical timestamping-only",
        noAttributes: "signed attributes",
        wrongBinding: "does not bind the signer certificate",
        untrusted: "certificate chain",
        forged: "signature",
      };
      expect(error.reason).toContain(reasons[variant]);
    }).pipe(Effect.provide(httpEvidence)),
  );

  it.live("closes non-success bodies before returning the final classified status", () =>
    Effect.gen(function* () {
      const signer = yield* Effect.promise(() => createTsaSigner());
      const closed = Promise.withResolvers<void>();
      const count = MutableRef.make(0);
      const local = yield* localHttpServer(async () => ({
        status: 503,
        body: "busy",
        keepOpen: true,
        onClose: () => {
          if (MutableRef.incrementAndGet(count) === 3) closed.resolve();
        },
      }));
      const error = yield* Effect.flip(requestTimestamp(timestampInput(local.baseUrl, signer)));
      expect(error).toMatchObject({ evidenceCode: "status", status: 503 });
      expect(local.requests).toHaveLength(3);
      yield* Effect.promise(() => closed.promise);
    }).pipe(Effect.provide(httpEvidence)),
  );

  it.effect("times out a hanging response body and closes its connection", () =>
    Effect.gen(function* () {
      const signer = yield* Effect.promise(() => createTsaSigner());
      const started = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const local = yield* localHttpServer(async () => {
        started.resolve();
        return { status: 200, body: "partial", keepOpen: true, onClose: closed.resolve };
      });
      const pending = yield* Effect.forkChild(
        Effect.flip(
          requestTimestamp({
            ...timestampInput(local.baseUrl, signer),
            timeoutMillis: 1000,
          }),
        ),
      );
      yield* Effect.promise(() => started.promise);
      yield* TestClock.adjust("1 second");
      const error = yield* Fiber.join(pending);
      expect(error).toMatchObject({ evidenceCode: "timeout" });
      yield* Effect.promise(() => closed.promise);
      expect(local.requests).toHaveLength(1);
    }).pipe(Effect.provide(httpEvidence)),
  );
});
