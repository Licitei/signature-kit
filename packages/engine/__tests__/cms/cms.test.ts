import { describe, expect, it } from "@effect/vitest";
import { readFile } from "node:fs/promises";
import {
  CmsOid,
  CmsOperationValue,
  CmsVerifyResultSchema,
  hashAlgorithmOid,
} from "../../src/cms/config";
import { IcpBrasilPadesPolicy } from "../../src/cms/icp-brasil";
import { inspectDetachedSignedData } from "../../src/cms/inspect";
import { digestAlgorithm } from "../../src/crypto/config";
import { Codecs } from "../../src/wasm/codecs";
import type { CodecsService, DetachedTemplateRequest } from "../../src/wasm/codecs";
import { Effect, Schema } from "effect";
import { codecsTestLayer } from "../fixtures/codecs.js";

const signerCertificate = Effect.promise(
  async () =>
    new Uint8Array(
      await readFile(
        new URL("../../../../tooling/testing/fixtures/validation/signer.der", import.meta.url),
      ),
    ),
);

const signedAttributes = Effect.fnUntraced(function* (
  codecs: CodecsService,
  certificate: Uint8Array,
  policy: DetachedTemplateRequest["policy"],
) {
  const template = yield* codecs.detached(
    {
      certificate,
      chain: [],
      hash: "sha256",
      messageDigest: new Uint8Array(32).fill(0x11),
      signingTime: undefined,
      policy,
    },
    CmsOperationValue.attributes,
  );
  const report = yield* codecs.signedData(
    { cms: template.template, at: new Date("2030-01-01T00:00:00Z"), inspect: true },
    CmsOperationValue.parse,
  );
  const attributes = report.signer?.attributes ?? [];
  return {
    der: template.signedAttributes,
    types: attributes.map(({ type }) => type),
    policyIds: attributes.flatMap(({ policyId }) => (policyId === null ? [] : [policyId])),
  };
});
const containsBytes = (haystack: Uint8Array, needle: Uint8Array): boolean => {
  if (needle.length === 0) return true;
  const lastStart = haystack.length - needle.length;
  for (let start = 0; start <= lastStart; start += 1) {
    let matched = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) matched = false;
    }
    if (matched) return true;
  }
  return false;
};

describe("CMS contracts", () => {
  it("maps digest catalogs to WebCrypto and ASN.1 OIDs", () => {
    expect(digestAlgorithm("sha1").name).toBe("SHA-1");
    expect(digestAlgorithm("sha256").name).toBe("SHA-256");
    expect(digestAlgorithm("sha384").name).toBe("SHA-384");
    expect(digestAlgorithm("sha512").name).toBe("SHA-512");
    expect(hashAlgorithmOid("sha1")).toBe("1.3.14.3.2.26");
    expect(hashAlgorithmOid("sha256")).toBe("2.16.840.1.101.3.4.2.1");
    expect(CmsOid.timeStampToken).toBe("1.2.840.113549.1.9.16.2.14");
  });

  it.effect("builds PAdES signed attributes without signingTime", () =>
    Effect.gen(function* () {
      const codecs = yield* Codecs;
      const certificate = yield* signerCertificate;
      const certificateSha256 = new Uint8Array(
        yield* Effect.promise(() => crypto.subtle.digest("SHA-256", certificate)),
      );
      const attributes = yield* signedAttributes(codecs, certificate, undefined);

      expect(attributes.types).toEqual([
        CmsOid.contentType,
        CmsOid.messageDigest,
        CmsOid.signingCertificateV2,
      ]);
      expect(
        containsBytes(attributes.der, Uint8Array.of(0x04, 32, ...certificateSha256, 0x30)),
      ).toBe(true);
    }).pipe(Effect.provide(codecsTestLayer)),
  );

  it.effect("adds ICP-Brasil signature policy attribute and verifies SigPolicyHash", () =>
    Effect.gen(function* () {
      const codecs = yield* Codecs;
      const certificate = yield* signerCertificate;
      const official = IcpBrasilPadesPolicy.adRbV11;
      const validTemplate = yield* codecs.detached(
        {
          certificate,
          chain: [],
          hash: "sha256",
          messageDigest: new Uint8Array(32).fill(0x11),
          signingTime: undefined,
          policy: {
            oid: official.policyOid,
            hash: official.policyHashAlgorithm,
            digest: official.policyHash,
            uri: official.policyUri,
          },
        },
        CmsOperationValue.attributes,
      );
      const validInspection = yield* inspectDetachedSignedData(
        { cms: validTemplate.template },
        codecs,
      );
      const validPolicyAttr = validInspection.signedAttributes.find(
        ({ type }) => type === CmsOid.signaturePolicy,
      );
      expect(validPolicyAttr).toMatchObject({
        signaturePolicyId: official.policyOid,
        signaturePolicyHashAlgorithm: "sha256",
        signaturePolicyHash: official.policyHash,
        signaturePolicyHashValid: true,
      });

      const tamperedHash = new Uint8Array(32).fill(0x33);
      const tamperedTemplate = yield* codecs.detached(
        {
          certificate,
          chain: [],
          hash: "sha256",
          messageDigest: new Uint8Array(32).fill(0x11),
          signingTime: undefined,
          policy: {
            oid: official.policyOid,
            hash: "sha256",
            digest: tamperedHash,
            uri: official.policyUri,
          },
        },
        CmsOperationValue.attributes,
      );
      const tamperedInspection = yield* inspectDetachedSignedData(
        { cms: tamperedTemplate.template },
        codecs,
      );
      const tamperedPolicyAttr = tamperedInspection.signedAttributes.find(
        ({ type }) => type === CmsOid.signaturePolicy,
      );
      expect(tamperedPolicyAttr).toMatchObject({
        signaturePolicyId: official.policyOid,
        signaturePolicyHashAlgorithm: "sha256",
        signaturePolicyHash: tamperedHash,
        signaturePolicyHashValid: false,
      });
      expect(containsBytes(tamperedTemplate.signedAttributes, tamperedHash)).toBe(true);
    }).pipe(Effect.provide(codecsTestLayer)),
  );

  it.effect("makes revocation verification state explicit in CMS verify results", () =>
    Schema.decodeUnknownEffect(CmsVerifyResultSchema)({
      valid: true,
      chainValid: false,
      revocationStatus: "not_checked",
      signerSerialNumber: null,
    }).pipe(
      Effect.map((result) => {
        expect(result.chainValid).toBe(false);
        expect(result.revocationStatus).toBe("not_checked");
      }),
    ),
  );
});
