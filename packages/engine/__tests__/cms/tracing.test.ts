import { describe, expect, it } from "@effect/vitest";
import * as asn1js from "asn1js";
import { Effect, Exit, Layer } from "effect";
import * as pkijs from "pkijs";
import { FetchHttpClient } from "effect/http";
import { evidenceFetcherHttpLayer, networkPolicyLayer } from "../../src/evidence-fetcher.js";

import { CmsOperationValue } from "../../src/cms/config";
import { attachSignatureTimestamp, requestTimestampForImprint } from "../../src/cms/timestamp";
import { inspectCms, signDetachedCms } from "../fixtures/detached-cms.js";
import { verifyDetachedSignedData } from "../../src/cms/verify";
import { webCryptoLayer } from "../../src/engine.js";
import { codecsTestLayer } from "../fixtures/codecs.js";
import { localHttpServer } from "../../../../tooling/testing/local-http";
import { childSpans, recordSpans, spanNamed } from "../../../../tooling/testing/tracing.ts";

const SIGNER_NAME = "Tracing Signer Person";

const selfSignedCertificate = Effect.promise(async () => {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 1024,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const certificate = new pkijs.Certificate();
  certificate.version = 2;
  certificate.serialNumber.valueBlock.valueDec = 7;
  const name = pkijs.AttributeTypeAndValue.fromBER(
    new asn1js.Sequence({
      value: [
        new asn1js.ObjectIdentifier({ value: "2.5.4.3" }),
        new asn1js.Utf8String({ value: SIGNER_NAME }),
      ],
    }).toBER(false),
  );
  certificate.issuer.typesAndValues.push(name);
  certificate.subject.typesAndValues.push(name);
  certificate.notBefore.value = new Date("2020-01-01T00:00:00.000Z");
  certificate.notAfter.value = new Date("2040-01-01T00:00:00.000Z");
  await certificate.subjectPublicKeyInfo.importKey(keyPair.publicKey);
  await certificate.sign(keyPair.privateKey, "SHA-256");
  return {
    certificateDer: new Uint8Array(certificate.toSchema().toBER(false)),
    signingKey: keyPair.privateKey,
  };
});

describe("CMS tracing", () => {
  it.effect("records verify and inspect spans without signer identity", () =>
    Effect.gen(function* () {
      const signer = yield* selfSignedCertificate;
      const content = new TextEncoder().encode("detached CMS tracing content");
      const cms = yield* signDetachedCms({ content, ...signer });
      const { exit, spans } = yield* recordSpans(
        Effect.gen(function* () {
          yield* verifyDetachedSignedData({ cms, content });
          return yield* inspectCms({ cms });
        }).pipe(Effect.provide([webCryptoLayer, codecsTestLayer])),
      );
      expect(Exit.isSuccess(exit)).toBe(true);

      expect(spanNamed(spans, CmsOperationValue.verify)?.attributes).toMatchObject({
        "signature_kit.cms.valid": true,
        "signature_kit.cms.chain_checked": false,
        "signature_kit.cms.revocation_status": "not_checked",
      });
      expect(spanNamed(spans, CmsOperationValue.parse)?.attributes).toMatchObject({
        "signature_kit.cms.signer_count": 1,
        "signature_kit.cms.certificate_count": 1,
      });
      expect(JSON.stringify(spans.map((span) => span.attributes))).not.toContain(SIGNER_NAME);
    }),
  );

  it.live("records the TSA client span and marks a failed timestamp as an error", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signer = yield* selfSignedCertificate;
        const local = yield* localHttpServer(async () => ({ status: 503, body: "busy" }));
        const { exit, spans } = yield* recordSpans(
          requestTimestampForImprint({
            imprint: new Uint8Array(32).fill(1),
            hashAlgorithm: "sha256",
            tsaUrl: `${local.baseUrl}/tsa?token=secret-token`,
            trustedRoots: [signer.certificateDer],
          }).pipe(
            Effect.provide(
              evidenceFetcherHttpLayer.pipe(
                Layer.provide([
                  FetchHttpClient.layer,
                  networkPolicyLayer({ allowPrivateHosts: true }),
                ]),
              ),
            ),
            Effect.provide([webCryptoLayer, codecsTestLayer]),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const timestamp = spanNamed(spans, CmsOperationValue.timestamp);
        expect(timestamp?.status.code).toBe("error");
        const client = childSpans(spans, timestamp).find((span) => span.name === "POST");
        expect(client?.kind).toBe("client");
        expect(client?.attributes).toMatchObject({
          "http.request.method": "POST",
          "http.response.status_code": 503,
          "server.address": new URL(local.baseUrl).hostname,
        });
        expect(JSON.stringify(spans.map((span) => span.attributes))).not.toContain("secret-token");
      }),
    ),
  );

  it.effect(
    "records one sanitized span carrying the CMS code for each failing low-level call",
    () =>
      Effect.gen(function* () {
        const malformed = Uint8Array.of(0x30, 0x03, 1, 2, 3);
        const services = Layer.mergeAll(webCryptoLayer, codecsTestLayer);
        const cases = [
          [CmsOperationValue.parse, inspectCms({ cms: malformed }).pipe(Effect.asVoid)],
          [
            CmsOperationValue.verify,
            verifyDetachedSignedData({ cms: malformed, content: malformed }).pipe(
              Effect.asVoid,
              Effect.provide(services),
            ),
          ],
          [
            CmsOperationValue.timestamp,
            attachSignatureTimestamp(malformed, malformed).pipe(
              Effect.asVoid,
              Effect.provide(services),
            ),
          ],
        ] as const;
        for (const [name, effect] of cases) {
          const { exit, spans } = yield* recordSpans(effect);
          expect(Exit.isFailure(exit)).toBe(true);
          const named = spans.filter((span) => span.name === name);
          expect(named, name).toHaveLength(1);
          expect(named[0]?.status, name).toEqual({
            code: "error",
            message: expect.stringMatching(/^cms\.[A-Z_]+$/),
          });
        }
      }),
  );
});
