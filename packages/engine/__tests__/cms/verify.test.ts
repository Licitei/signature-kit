import { expect, layer } from "@effect/vitest";
import * as asn1js from "asn1js";
import { Effect, Layer, Redacted, Result } from "effect";
import { readFile } from "node:fs/promises";
import * as pkijs from "pkijs";
import { CmsOid } from "../../src/cms/config";
import { inspectCms, signDetachedCms } from "../fixtures/detached-cms.js";
import { verifyDetachedSignedData } from "../../src/cms/verify";
import { webCryptoLayer } from "../../src/engine.js";
import { Codecs } from "../../src/wasm/codecs.js";
import { codecsTestLayer } from "../fixtures/codecs.js";

const validationFixture = (name: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(
          new URL(`../../../../tooling/testing/fixtures/validation/${name}`, import.meta.url),
        ),
      ),
  );

const withCrls = (cms: Uint8Array, crls: ReadonlyArray<Uint8Array>): Uint8Array => {
  const contentInfo = pkijs.ContentInfo.fromBER(new Uint8Array(cms).buffer);
  const signed = new pkijs.SignedData({ schema: contentInfo.content });
  signed.crls = crls.map((crl) => pkijs.CertificateRevocationList.fromBER(new Uint8Array(crl)));
  contentInfo.content = signed.toSchema(true);
  return new Uint8Array(contentInfo.toSchema().toBER(false));
};

type Authority = {
  readonly certificate: pkijs.Certificate;
  readonly der: Uint8Array;
  readonly key: CryptoKey;
};

const rsaKeyPair = () =>
  crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 1024,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );

const commonName = (value: string) =>
  pkijs.AttributeTypeAndValue.fromBER(
    new asn1js.Sequence({
      value: [new asn1js.ObjectIdentifier({ value: "2.5.4.3" }), new asn1js.Utf8String({ value })],
    }).toBER(false),
  );

const issueCertificate = async (
  name: string,
  serial: number,
  issuer: Authority | undefined,
  authority: boolean,
): Promise<Authority> => {
  const keys = await rsaKeyPair();
  const certificate = new pkijs.Certificate();
  certificate.version = 2;
  certificate.serialNumber = new asn1js.Integer({ value: serial });
  certificate.subject.typesAndValues.push(commonName(name));
  certificate.issuer.typesAndValues.push(
    ...(issuer?.certificate.subject.typesAndValues ?? [commonName(name)]),
  );
  certificate.notBefore.value = new Date("2020-01-01T00:00:00.000Z");
  certificate.notAfter.value = new Date("2040-01-01T00:00:00.000Z");
  await certificate.subjectPublicKeyInfo.importKey(keys.publicKey);
  if (authority) {
    const constraints = new pkijs.BasicConstraints({ cA: true });
    certificate.extensions = [
      new pkijs.Extension({
        extnID: "2.5.29.19",
        critical: true,
        extnValue: constraints.toSchema().toBER(false),
        parsedValue: constraints,
      }),
    ];
  }
  await certificate.sign(issuer?.key ?? keys.privateKey, "SHA-256");
  return {
    certificate,
    der: new Uint8Array(certificate.toSchema().toBER(false)),
    key: keys.privateKey,
  };
};

const issueCrl = async (issuer: Authority, revokedSerials: ReadonlyArray<number>) => {
  const crl = new pkijs.CertificateRevocationList();
  crl.version = 1;
  crl.issuer.typesAndValues.push(...issuer.certificate.subject.typesAndValues);
  crl.thisUpdate = new pkijs.Time({ type: 0, value: new Date("2022-01-01T00:00:00.000Z") });
  crl.nextUpdate = new pkijs.Time({ type: 0, value: new Date("2039-01-01T00:00:00.000Z") });
  if (revokedSerials.length > 0) {
    crl.revokedCertificates = revokedSerials.map(
      (serial) =>
        new pkijs.RevokedCertificate({
          userCertificate: new asn1js.Integer({ value: serial }),
          revocationDate: new pkijs.Time({
            type: 0,
            value: new Date("2021-01-01T00:00:00.000Z"),
          }),
        }),
    );
  }
  await crl.sign(issuer.key, "SHA-256");
  return new Uint8Array(crl.toSchema(true).toBER(false));
};

const intermediateChainCms = Effect.gen(function* () {
  const root = yield* Effect.promise(() => issueCertificate("Chain Root", 1, undefined, true));
  const intermediate = yield* Effect.promise(() =>
    issueCertificate("Chain Intermediate", 2, root, true),
  );
  const leaf = yield* Effect.promise(() => issueCertificate("Chain Leaf", 3, intermediate, false));
  const content = new TextEncoder().encode("intermediate revocation content");
  const cms = yield* signDetachedCms({
    content,
    signingKey: leaf.key,
    certificateDer: leaf.der,
    chainDer: [intermediate.der],
  });
  const crls = yield* Effect.promise(async () => ({
    rootGood: await issueCrl(root, []),
    rootRevokesIntermediate: await issueCrl(root, [2]),
    intermediateGood: await issueCrl(intermediate, []),
  }));
  return { cms, content, root: root.der, crls };
});

const validationSignerCms = Effect.gen(function* () {
  const codecs = yield* Codecs;
  const opened = yield* codecs.pkcs12(
    yield* validationFixture("signer.p12"),
    Redacted.make("changeit"),
  );
  const signingKey = yield* Effect.promise(() =>
    crypto.subtle.importKey(
      "pkcs8",
      new Uint8Array(opened.privateKey),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    ),
  );
  const content = new TextEncoder().encode("revocation-checked CMS content");
  const cms = yield* signDetachedCms({
    content,
    signingKey,
    certificateDer: opened.certificate,
  });
  return { cms, content };
});

type CertificateFixture = {
  readonly certificate: pkijs.Certificate;
  readonly certificateDer: Uint8Array;
  readonly subjectKeyIdentifier: Uint8Array;
  readonly signingKey: CryptoKey;
};

type CertificateFixtureOptions = {
  readonly subjectKeyIdentifier?: Uint8Array;
  readonly subjectKeyIdentifierExtensionDer?: ArrayBuffer;
  readonly includeSubjectKeyIdentifierExtension?: boolean;
};

const createCertificateFixture = async (
  commonName: string,
  serialNumber: number,
  options: CertificateFixtureOptions = {},
): Promise<CertificateFixture> => {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 1024,
      publicExponent: new Uint8Array(Uint8Array.of(1, 0, 1)),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const certificate = new pkijs.Certificate();
  certificate.version = 2;
  certificate.serialNumber.valueBlock.valueDec = serialNumber;
  certificate.issuer.typesAndValues.push(
    pkijs.AttributeTypeAndValue.fromBER(
      new asn1js.Sequence({
        value: [
          new asn1js.ObjectIdentifier({ value: "2.5.4.3" }),
          new asn1js.Utf8String({ value: commonName }),
        ],
      }).toBER(false),
    ),
  );
  certificate.subject.typesAndValues.push(
    pkijs.AttributeTypeAndValue.fromBER(
      new asn1js.Sequence({
        value: [
          new asn1js.ObjectIdentifier({ value: "2.5.4.3" }),
          new asn1js.Utf8String({ value: commonName }),
        ],
      }).toBER(false),
    ),
  );
  certificate.notBefore.value = new Date("2020-01-01T00:00:00.000Z");
  certificate.notAfter.value = new Date("2040-01-01T00:00:00.000Z");
  await certificate.subjectPublicKeyInfo.importKey(keyPair.publicKey);
  const subjectKeyIdentifier =
    options.subjectKeyIdentifier ??
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-1",
        new Uint8Array(certificate.subjectPublicKeyInfo.subjectPublicKey.valueBlock.valueHexView),
      ),
    );
  const subjectKeyIdentifierExtensionDer =
    options.subjectKeyIdentifierExtensionDer ??
    new asn1js.OctetString({ valueHex: new Uint8Array(subjectKeyIdentifier).buffer }).toBER(false);
  const basicConstraints = new pkijs.BasicConstraints({ cA: true });
  const extensions = [
    new pkijs.Extension({
      extnID: "2.5.29.19",
      critical: true,
      extnValue: basicConstraints.toSchema().toBER(false),
      parsedValue: basicConstraints,
    }),
  ];
  if (options.includeSubjectKeyIdentifierExtension !== false) {
    extensions.push(
      new pkijs.Extension({
        extnID: "2.5.29.14",
        extnValue: subjectKeyIdentifierExtensionDer,
      }),
    );
  }
  certificate.extensions = extensions;
  await certificate.sign(keyPair.privateKey, "SHA-256");

  return {
    certificate,
    certificateDer: new Uint8Array(certificate.toSchema().toBER(false)),
    subjectKeyIdentifier,
    signingKey: keyPair.privateKey,
  };
};

const createCmsFixture = (commonName = "CMS signer") =>
  Effect.gen(function* () {
    const certificate = yield* Effect.promise(() => createCertificateFixture(commonName, 1));
    const content = new TextEncoder().encode("detached CMS content");
    const cms = yield* signDetachedCms({
      content,
      signingKey: certificate.signingKey,
      certificateDer: certificate.certificateDer,
    });
    return { ...certificate, cms, content };
  });

const parseCms = (
  cms: Uint8Array,
): { contentInfo: pkijs.ContentInfo; signed: pkijs.SignedData } => {
  const contentInfo = pkijs.ContentInfo.fromBER(new Uint8Array(cms).buffer);
  return { contentInfo, signed: new pkijs.SignedData({ schema: contentInfo.content }) };
};

const encodeCms = (contentInfo: pkijs.ContentInfo, signed: pkijs.SignedData): Uint8Array => {
  contentInfo.content = signed.toSchema(true);
  return new Uint8Array(contentInfo.toSchema().toBER(false));
};

const replaceSignerIdentifierWithSubjectKeyIdentifier = (
  signed: pkijs.SignedData,
  subjectKeyIdentifier: Uint8Array,
): boolean => {
  const signerInfo = signed.signerInfos[0];
  if (signerInfo === undefined) return false;
  signerInfo.version = 3;
  signerInfo.sid = new asn1js.Primitive({
    idBlock: { tagClass: 3, tagNumber: 0 },
    valueHex: new Uint8Array(subjectKeyIdentifier).buffer,
  });
  return true;
};

layer(Layer.mergeAll(webCryptoLayer, codecsTestLayer), { excludeTestServices: true })(
  "CMS detached verification",
  (it) => {
    it.effect("keeps a valid detached id-data CMS valid", () =>
      Effect.gen(function* () {
        const fixture = yield* createCmsFixture();

        const verification = yield* verifyDetachedSignedData({
          cms: fixture.cms,
          content: fixture.content,
        });

        expect(verification.valid).toBe(true);
        expect(verification.chainValid).toBe(false);
        expect(verification.revocationStatus).toBe("not_checked");
      }),
    );

    it.effect("verifies detached data from views without including surrounding bytes", () =>
      Effect.gen(function* () {
        const fixture = yield* createCmsFixture();
        const cmsStorage = new Uint8Array(fixture.cms.length + 16).fill(255);
        const contentStorage = new Uint8Array(fixture.content.length + 16).fill(255);
        cmsStorage.set(fixture.cms, 8);
        contentStorage.set(fixture.content, 8);
        const cms = cmsStorage.subarray(8, -8);
        const content = contentStorage.subarray(8, -8);
        const verification = yield* verifyDetachedSignedData({ cms, content });
        expect(verification.valid).toBe(true);
        content[0] = (content[0] ?? 0) ^ 255;
        const tampered = yield* verifyDetachedSignedData({ cms, content });
        expect(tampered.valid).toBe(false);
      }),
    );

    it.effect("rejects detached CMS with multiple SignerInfos", () =>
      Effect.gen(function* () {
        const fixture = yield* createCmsFixture();
        const { contentInfo, signed } = parseCms(fixture.cms);
        const signerInfo = signed.signerInfos[0];
        expect(signerInfo).toBeDefined();
        if (signerInfo === undefined) return;
        signed.signerInfos.push(signerInfo);

        const verification = yield* Effect.result(
          verifyDetachedSignedData({
            cms: encodeCms(contentInfo, signed),
            content: fixture.content,
          }),
        );

        expect(Result.isFailure(verification)).toBe(true);
        if (Result.isFailure(verification)) {
          expect(verification.failure).toMatchObject({
            code: "cms.UNSUPPORTED_SIGNER_COUNT",
            signerCount: 2,
          });
          expect(verification.failure.message).toContain("exactly one SignerInfo");
        }
      }),
    );

    it.effect("rejects attached content instead of accepting bytes supplied by the CMS", () =>
      Effect.gen(function* () {
        const fixture = yield* createCmsFixture();
        const { contentInfo, signed } = parseCms(fixture.cms);
        signed.encapContentInfo.eContent = pkijs.EncapsulatedContentInfo.defaultValues("eContent");
        signed.encapContentInfo.eContent.valueBlock.valueHexView = new Uint8Array(fixture.content);
        const tamperedContent = new Uint8Array(fixture.content);
        tamperedContent[0] = (tamperedContent[0] ?? 0) ^ 0xff;

        const verification = yield* verifyDetachedSignedData({
          cms: encodeCms(contentInfo, signed),
          content: tamperedContent,
        });

        expect(verification.valid).toBe(false);
        expect(verification.chainValid).toBe(false);
        expect(verification.revocationStatus).toBe("not_checked");
      }),
    );

    it.effect("rejects a ContentInfo whose outer OID is not signedData", () =>
      Effect.gen(function* () {
        const fixture = yield* createCmsFixture();
        const { contentInfo } = parseCms(fixture.cms);
        contentInfo.contentType = CmsOid.data;

        const verification = yield* Effect.result(
          verifyDetachedSignedData({
            cms: new Uint8Array(contentInfo.toSchema().toBER(false)),
            content: fixture.content,
          }),
        );

        expect(Result.isFailure(verification)).toBe(true);
        if (Result.isFailure(verification)) {
          expect(verification.failure.code).toBe("cms.DECODE_ERROR");
          expect(verification.failure.operation).toBe("cms.verify");
        }
      }),
    );

    it.effect("rejects a non-signedData ContentInfo during inspection", () =>
      Effect.gen(function* () {
        const fixture = yield* createCmsFixture();
        const { contentInfo } = parseCms(fixture.cms);
        contentInfo.contentType = CmsOid.data;

        const inspection = yield* Effect.result(
          inspectCms({
            cms: new Uint8Array(contentInfo.toSchema().toBER(false)),
          }),
        );

        expect(Result.isFailure(inspection)).toBe(true);
        if (Result.isFailure(inspection)) {
          expect(inspection.failure.code).toBe("cms.DECODE_ERROR");
          expect(inspection.failure.operation).toBe("cms.parse");
        }
      }),
    );

    it.effect("rejects trailing bytes after CMS ContentInfo", () =>
      Effect.gen(function* () {
        const fixture = yield* createCmsFixture();
        const cms = new Uint8Array(fixture.cms.byteLength + 1);
        cms.set(fixture.cms);

        const inspection = yield* Effect.result(inspectCms({ cms }));

        expect(Result.isFailure(inspection)).toBe(true);
        if (Result.isFailure(inspection)) {
          expect(inspection.failure.code).toBe("cms.DECODE_ERROR");
          expect(inspection.failure.reason).toContain("trailing bytes");
        }
      }),
    );

    it.effect("rejects a SignedData whose eContentType is not id-data", () =>
      Effect.gen(function* () {
        const fixture = yield* createCmsFixture();
        const { contentInfo, signed } = parseCms(fixture.cms);
        signed.encapContentInfo.eContentType = "1.2.3.4";

        const verification = yield* Effect.result(
          verifyDetachedSignedData({
            cms: encodeCms(contentInfo, signed),
            content: fixture.content,
          }),
        );

        expect(Result.isFailure(verification)).toBe(true);
        if (Result.isFailure(verification)) {
          expect(verification.failure.code).toBe("cms.DECODE_ERROR");
          expect(verification.failure.operation).toBe("cms.verify");
        }
      }),
    );

    it.effect("uses a subjectKeyIdentifier SID to inspect the matching certificate", () =>
      Effect.gen(function* () {
        const signer = yield* Effect.promise(() => createCertificateFixture("Actual signer", 1));
        const decoy = yield* Effect.promise(() => createCertificateFixture("Decoy signer", 2));
        const content = new TextEncoder().encode("subject key identifier CMS content");
        const cms = yield* signDetachedCms({
          content,
          signingKey: signer.signingKey,
          certificateDer: signer.certificateDer,
        });
        const { contentInfo, signed } = parseCms(cms);
        const signerInfo = signed.signerInfos[0];
        expect(signerInfo).toBeDefined();
        if (signerInfo === undefined) return;
        const subjectKeyIdentifier = yield* Effect.promise(() =>
          crypto.subtle.digest(
            "SHA-1",
            new Uint8Array(
              signer.certificate.subjectPublicKeyInfo.subjectPublicKey.valueBlock.valueHexView,
            ),
          ),
        );
        signerInfo.version = 3;
        signerInfo.sid = new asn1js.Primitive({
          idBlock: { tagClass: 3, tagNumber: 0 },
          valueHex: subjectKeyIdentifier,
        });
        signed.certificates = [decoy.certificate, signer.certificate];

        const mutatedCms = encodeCms(contentInfo, signed);
        const firstCertificate = parseCms(mutatedCms).signed.certificates?.find(
          (entry): entry is pkijs.Certificate => entry instanceof pkijs.Certificate,
        );
        expect(firstCertificate).toBeDefined();
        if (firstCertificate === undefined) return;
        expect(new Uint8Array(firstCertificate.toSchema(true).toBER(false))).toEqual(
          new Uint8Array(decoy.certificate.toSchema(true).toBER(false)),
        );

        const verification = yield* verifyDetachedSignedData({ cms: mutatedCms, content });
        expect(verification.valid).toBe(true);

        const inspection = yield* inspectCms({ cms: mutatedCms });

        expect(inspection.signerCommonName).toBe("Actual signer");
        expect(inspection.signerCertificateDer).toEqual(
          new Uint8Array(signer.certificate.toSchema(true).toBER(false)),
        );
      }),
    );

    it.effect("uses a method-1 fallback when the certificate omits SubjectKeyIdentifier", () =>
      Effect.gen(function* () {
        const signer = yield* Effect.promise(() =>
          createCertificateFixture("Fallback signer", 3, {
            includeSubjectKeyIdentifierExtension: false,
          }),
        );
        const content = new TextEncoder().encode("method-1 fallback CMS content");
        const cms = yield* signDetachedCms({
          content,
          signingKey: signer.signingKey,
          certificateDer: signer.certificateDer,
        });
        const { contentInfo, signed } = parseCms(cms);
        expect(
          replaceSignerIdentifierWithSubjectKeyIdentifier(signed, signer.subjectKeyIdentifier),
        ).toBe(true);
        signed.certificates = [signer.certificate];

        const inspection = yield* inspectCms({
          cms: encodeCms(contentInfo, signed),
        });

        expect(inspection.signerCommonName).toBe("Fallback signer");
        expect(inspection.signerCertificateDer).toEqual(
          new Uint8Array(signer.certificate.toSchema(true).toBER(false)),
        );
      }),
    );

    it.effect("uses a non-method-1 SubjectKeyIdentifier extension to inspect the signer", () =>
      Effect.gen(function* () {
        const subjectKeyIdentifier = new Uint8Array([0x8e, 0x2a, 0x7c, 0x11]);
        const signer = yield* Effect.promise(() =>
          createCertificateFixture("Extension signer", 3, { subjectKeyIdentifier }),
        );
        const decoy = yield* Effect.promise(() => createCertificateFixture("Decoy signer", 4));
        const content = new TextEncoder().encode("non-method-1 subject key identifier CMS content");
        const cms = yield* signDetachedCms({
          content,
          signingKey: signer.signingKey,
          certificateDer: signer.certificateDer,
        });
        const { contentInfo, signed } = parseCms(cms);
        expect(replaceSignerIdentifierWithSubjectKeyIdentifier(signed, subjectKeyIdentifier)).toBe(
          true,
        );
        signed.certificates = [decoy.certificate, signer.certificate];

        const inspection = yield* inspectCms({
          cms: encodeCms(contentInfo, signed),
        });

        expect(inspection.signerCommonName).toBe("Extension signer");
        expect(inspection.signerCertificateDer).toEqual(
          new Uint8Array(signer.certificate.toSchema(true).toBER(false)),
        );
      }),
    );

    it.effect(
      "does not select a certificate with a mismatched SubjectKeyIdentifier extension",
      () =>
        Effect.gen(function* () {
          const signer = yield* Effect.promise(() =>
            createCertificateFixture("Mismatched extension signer", 5, {
              subjectKeyIdentifier: new Uint8Array([0x01, 0x02, 0x03, 0x04]),
            }),
          );
          const content = new TextEncoder().encode("mismatched subject key identifier CMS content");
          const cms = yield* signDetachedCms({
            content,
            signingKey: signer.signingKey,
            certificateDer: signer.certificateDer,
          });
          const methodOneSubjectKeyIdentifier = yield* Effect.promise(
            async () =>
              new Uint8Array(
                await crypto.subtle.digest(
                  "SHA-1",
                  new Uint8Array(
                    signer.certificate.subjectPublicKeyInfo.subjectPublicKey.valueBlock
                      .valueHexView,
                  ),
                ),
              ),
          );
          const { contentInfo, signed } = parseCms(cms);
          expect(
            replaceSignerIdentifierWithSubjectKeyIdentifier(signed, methodOneSubjectKeyIdentifier),
          ).toBe(true);
          signed.certificates = [signer.certificate];

          const inspection = yield* inspectCms({
            cms: encodeCms(contentInfo, signed),
          });

          expect(inspection.signerCommonName).toBeNull();
          expect(inspection.signerCertificateDer).toBeNull();
        }),
    );

    it.effect("does not select a certificate with a malformed SubjectKeyIdentifier extension", () =>
      Effect.gen(function* () {
        const signer = yield* Effect.promise(() =>
          createCertificateFixture("Malformed extension signer", 6, {
            subjectKeyIdentifierExtensionDer: new asn1js.Null().toBER(false),
          }),
        );
        const { cms } = yield* createCmsFixture("Well-formed signer");
        const { contentInfo, signed } = parseCms(cms);
        expect(
          replaceSignerIdentifierWithSubjectKeyIdentifier(signed, signer.subjectKeyIdentifier),
        ).toBe(true);
        signed.certificates = [signer.certificate];

        const inspection = yield* inspectCms({
          cms: encodeCms(contentInfo, signed),
        });

        expect(inspection.signerCommonName).toBeNull();
        expect(inspection.signerCertificateDer).toBeNull();
      }),
    );
    it.effect("does not report ignored other revocation information as checked", () =>
      Effect.gen(function* () {
        const fixture = yield* createCmsFixture();
        const { contentInfo, signed } = parseCms(fixture.cms);
        signed.crls = [
          new pkijs.OtherRevocationInfoFormat({
            otherRevInfoFormat: "1.2.3.4",
            otherRevInfo: new asn1js.Null(),
          }),
        ];

        const verification = yield* verifyDetachedSignedData({
          cms: encodeCms(contentInfo, signed),
          content: fixture.content,
          trustedRoots: [fixture.certificateDer],
        });

        expect(verification.valid).toBe(true);
        expect(verification.chainValid).toBe(true);
        expect(verification.revocationStatus).toBe("not_checked");
      }),
    );

    it.effect("checks revocation for every certificate below the trust anchor", () =>
      Effect.gen(function* () {
        const { cms, content, root, crls } = yield* intermediateChainCms;
        const verify = (evidence: ReadonlyArray<Uint8Array>) =>
          verifyDetachedSignedData({
            cms: withCrls(cms, evidence),
            content,
            trustedRoots: [root],
          });

        expect(yield* verify([crls.intermediateGood, crls.rootGood])).toMatchObject({
          valid: true,
          chainValid: true,
          revocationStatus: "checked",
        });
        expect(yield* verify([crls.intermediateGood])).toMatchObject({
          chainValid: true,
          revocationStatus: "partial",
        });
        expect(yield* verify([crls.intermediateGood, crls.rootRevokesIntermediate])).toMatchObject({
          valid: true,
          chainValid: false,
          revocationStatus: "revoked",
        });
        const tampered = new Uint8Array(crls.rootGood);
        tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
        expect(yield* verify([crls.intermediateGood, tampered])).toMatchObject({
          valid: true,
          chainValid: true,
          revocationStatus: "failed",
        });
      }),
    );

    it.effect("evaluates embedded CRLs and rejects a revoked signer chain", () =>
      Effect.gen(function* () {
        const { cms, content } = yield* validationSignerCms;
        const ca = yield* validationFixture("ca.der");
        const crl = yield* validationFixture("revoked-crl.der");

        const unchecked = yield* verifyDetachedSignedData({ cms, content, trustedRoots: [ca] });
        expect(unchecked.valid).toBe(true);
        expect(unchecked.chainValid).toBe(true);
        expect(unchecked.revocationStatus).toBe("not_checked");

        const revoked = yield* verifyDetachedSignedData({
          cms: withCrls(cms, [crl]),
          content,
          trustedRoots: [ca],
        });
        expect(revoked.valid).toBe(true);
        expect(revoked.chainValid).toBe(false);
        expect(revoked.revocationStatus).toBe("revoked");
      }),
    );

    it.effect("does not report unrelated embedded CRLs as checked", () =>
      Effect.gen(function* () {
        const fixture = yield* createCmsFixture();
        const crl = yield* validationFixture("revoked-crl.der");

        const verification = yield* verifyDetachedSignedData({
          cms: withCrls(fixture.cms, [crl]),
          content: fixture.content,
          trustedRoots: [fixture.certificateDer],
        });

        expect(verification.valid).toBe(true);
        expect(verification.chainValid).toBe(true);
        expect(verification.revocationStatus).toBe("not_checked");
      }),
    );

    it.effect("rejects a signed contentType attribute that differs from eContentType", () =>
      Effect.gen(function* () {
        const fixture = yield* createCmsFixture();
        const { contentInfo, signed } = parseCms(fixture.cms);
        const attribute = signed.signerInfos[0]?.signedAttrs?.attributes.find(
          ({ type }) => type === "1.2.840.113549.1.9.3",
        );
        expect(attribute).toBeDefined();
        if (attribute === undefined) return;
        attribute.values = [new asn1js.ObjectIdentifier({ value: "1.2.840.113549.1.9.16.1.4" })];

        const verification = yield* Effect.result(
          verifyDetachedSignedData({
            cms: encodeCms(contentInfo, signed),
            content: fixture.content,
          }),
        );

        expect(Result.isFailure(verification)).toBe(true);
        if (Result.isFailure(verification)) {
          expect(verification.failure.code).toBe("cms.DECODE_ERROR");
          expect(verification.failure.reason).toContain("contentType");
        }
      }),
    );

    it.effect("preserves a successful chain result when the detached content mismatches", () =>
      Effect.gen(function* () {
        const fixture = yield* createCmsFixture();
        const verified = yield* verifyDetachedSignedData({
          cms: fixture.cms,
          content: fixture.content,
          trustedRoots: [fixture.certificateDer],
        });
        const tamperedContent = new Uint8Array(fixture.content);
        tamperedContent[0] = (tamperedContent[0] ?? 0) ^ 0xff;

        const verification = yield* verifyDetachedSignedData({
          cms: fixture.cms,
          content: tamperedContent,
          trustedRoots: [fixture.certificateDer],
        });

        expect(verified.valid).toBe(true);
        expect(verified.chainValid).toBe(true);
        expect(verification.valid).toBe(false);
        expect(verification.chainValid).toBe(true);
      }),
    );

    it.effect("rejects a signer certificate with trailing input bytes", () =>
      Effect.gen(function* () {
        const certificate = yield* Effect.promise(() => createCertificateFixture("ESS signer", 1));
        const certificateWithTrailingByte = new Uint8Array(
          certificate.certificateDer.byteLength + 1,
        );
        certificateWithTrailingByte.set(certificate.certificateDer);
        const error = yield* Effect.flip(
          signDetachedCms({
            content: new TextEncoder().encode("ESS certificate hash CMS content"),
            signingKey: certificate.signingKey,
            certificateDer: certificateWithTrailingByte,
          }),
        );
        expect(error).toMatchObject({ code: "cms.DECODE_ERROR" });
      }),
    );

    it.effect("rejects a keyEncipherment-only leaf certificate for document signing", () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => issueCertificate("KU Root", 1, undefined, true));
        const encipherLeaf = yield* Effect.promise(async () => {
          const keys = await rsaKeyPair();
          const certificate = new pkijs.Certificate();
          certificate.version = 2;
          certificate.serialNumber = new asn1js.Integer({ value: 42 });
          certificate.subject.typesAndValues.push(commonName("Encipher Only Leaf"));
          certificate.issuer.typesAndValues.push(...root.certificate.subject.typesAndValues);
          certificate.notBefore.value = new Date("2020-01-01T00:00:00.000Z");
          certificate.notAfter.value = new Date("2040-01-01T00:00:00.000Z");
          await certificate.subjectPublicKeyInfo.importKey(keys.publicKey);
          const keyUsage = new asn1js.BitString({
            valueHex: Uint8Array.of(0x20).buffer,
            unusedBits: 5,
          });
          certificate.extensions = [
            new pkijs.Extension({
              extnID: "2.5.29.15",
              critical: true,
              extnValue: keyUsage.toBER(false),
            }),
          ];
          await certificate.sign(root.key, "SHA-256");
          return {
            der: new Uint8Array(certificate.toSchema().toBER(false)),
            key: keys.privateKey,
          };
        });
        const content = new TextEncoder().encode("key usage enforcement content");
        const cms = yield* signDetachedCms({
          content,
          signingKey: encipherLeaf.key,
          certificateDer: encipherLeaf.der,
        });
        const verification = yield* verifyDetachedSignedData({
          cms,
          content,
          trustedRoots: [root.der],
        });
        expect(verification.valid).toBe(true);
        expect(verification.chainValid).toBe(false);
        const codecs = yield* Codecs;
        const report = yield* codecs.signedData(
          { cms, roots: [root.der], at: new Date("2026-06-01T00:00:00.000Z") },
          "cms.verify",
        );
        expect(report.signer?.path).toEqual({ kind: "failed", reason: "signingKeyUsageMissing" });
      }),
    );

    it.effect("enforces ESSCertIDv2 certificate binding on detached CMS signatures", () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => issueCertificate("ESS Root", 1, undefined, true));
        const leaf = yield* Effect.promise(() => issueCertificate("ESS Leaf", 7, root, false));
        const decoy = yield* Effect.promise(() => issueCertificate("ESS Decoy", 7, root, false));
        const content = new TextEncoder().encode("ESS binding enforcement content");
        const cms = yield* signDetachedCms({
          content,
          signingKey: leaf.key,
          certificateDer: leaf.der,
        });

        const codecs = yield* Codecs;
        const boundReport = yield* codecs.signedData(
          { cms, roots: [root.der], at: new Date("2026-06-01T00:00:00.000Z") },
          "cms.verify",
        );
        expect(boundReport.signer?.ess).toBe("bound");

        const withDecoyFirst = yield* Effect.sync(() => {
          const contentInfo = pkijs.ContentInfo.fromBER(new Uint8Array(cms).buffer);
          const signed = new pkijs.SignedData({ schema: contentInfo.content });
          signed.certificates = [
            pkijs.Certificate.fromBER(new Uint8Array(decoy.der).buffer),
            pkijs.Certificate.fromBER(new Uint8Array(leaf.der).buffer),
          ];
          contentInfo.content = signed.toSchema(true);
          return new Uint8Array(contentInfo.toSchema().toBER(false));
        });
        const disambiguated = yield* verifyDetachedSignedData({
          cms: withDecoyFirst,
          content,
          trustedRoots: [root.der],
        });
        expect(disambiguated.valid).toBe(true);
        expect(disambiguated.chainValid).toBe(true);

        const mismatchedEss = yield* Effect.promise(async () => {
          const contentInfo = pkijs.ContentInfo.fromBER(new Uint8Array(cms).buffer);
          const signed = new pkijs.SignedData({ schema: contentInfo.content });
          const signerInfo = signed.signerInfos[0];
          const signedAttrs = signerInfo?.signedAttrs;
          if (signerInfo === undefined || signedAttrs === undefined) {
            return new Uint8Array(0);
          }
          const essAttr = signedAttrs.attributes.find(
            ({ type }) => type === CmsOid.signingCertificateV2,
          );
          if (essAttr !== undefined) {
            essAttr.values = [
              new asn1js.Sequence({
                value: [
                  new asn1js.Sequence({
                    value: [
                      new asn1js.Sequence({
                        value: [
                          new asn1js.OctetString({ valueHex: new Uint8Array(32).fill(0xaa) }),
                        ],
                      }),
                    ],
                  }),
                ],
              }),
            ];
          }
          const attrsDer = new Uint8Array(signedAttrs.toSchema().toBER(false));
          attrsDer[0] = 0x31;
          const resigned = new Uint8Array(
            await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, leaf.key, attrsDer),
          );
          signerInfo.signature = new asn1js.OctetString({ valueHex: resigned });
          contentInfo.content = signed.toSchema(true);
          return new Uint8Array(contentInfo.toSchema().toBER(false));
        });
        const mismatchReport = yield* codecs.signedData(
          { cms: mismatchedEss, roots: [root.der], at: new Date("2026-06-01T00:00:00.000Z") },
          "cms.verify",
        );
        expect(mismatchReport.signer?.ess).toBe("unbound");
        const mismatchVerify = yield* verifyDetachedSignedData({
          cms: mismatchedEss,
          content,
          trustedRoots: [root.der],
        });
        expect(mismatchVerify.valid).toBe(false);
        expect(mismatchVerify.chainValid).toBe(false);
      }),
    );
  },
);
