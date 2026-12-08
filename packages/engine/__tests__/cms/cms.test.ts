import { describe, expect, it } from "@effect/vitest";
import { readFile } from "node:fs/promises";
import {
  CmsOid,
  CmsOperationValue,
  CmsVerifyResultSchema,
  hashAlgorithmOid,
} from "../../src/cms/config";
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
        containsBytes(
          attributes.der,
          Uint8Array.of(0x30, 38, 0x30, 36, 0x30, 34, 0x04, 32, ...certificateSha256),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(codecsTestLayer)),
  );

  it.effect("adds ICP-Brasil signature policy attribute when policy metadata is present", () =>
    Effect.gen(function* () {
      const codecs = yield* Codecs;
      const policyHash = new Uint8Array(32).fill(0x33);
      const attributes = yield* signedAttributes(codecs, yield* signerCertificate, {
        oid: "2.16.76.1.7.1.11.1.1",
        hash: "sha256",
        digest: policyHash,
        uri: "http://politicas.icpbrasil.gov.br/PA_PAdES_AD_RB_v1_1.der",
      });

      expect(attributes.types).toContain(CmsOid.signaturePolicy);
      expect(attributes.policyIds).toEqual(["2.16.76.1.7.1.11.1.1"]);
      expect(containsBytes(attributes.der, policyHash)).toBe(true);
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
