import { expect, layer } from "@effect/vitest";
import * as asn1js from "asn1js";
import { Effect, Layer, Result } from "effect";
import { Signature } from "effect/crypto";
import * as pkijs from "pkijs";
import { signDetachedCms, verifyDetachedSignedData } from "../fixtures/detached-cms.js";
import { webCryptoLayer } from "../../src/engine.js";
import { evaluateRevocation } from "../../src/validation/revocation.js";
import { Codecs, verifySignatureCheck } from "../../src/wasm/codecs.js";
import { codecsTestLayer } from "../fixtures/codecs.js";

type Authority = {
  readonly certificate: pkijs.Certificate;
  readonly der: Uint8Array;
  readonly key: CryptoKey;
  readonly point: Uint8Array;
};

const commonName = (value: string) =>
  pkijs.AttributeTypeAndValue.fromBER(
    new asn1js.Sequence({
      value: [new asn1js.ObjectIdentifier({ value: "2.5.4.3" }), new asn1js.Utf8String({ value })],
    }).toBER(false),
  );

const keyPair = (kind: "ec" | "rsa") =>
  kind === "ec"
    ? crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
    : crypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 1024,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"],
      );

const issue = async (
  name: string,
  serial: number,
  kind: "ec" | "rsa",
  issuer: Authority | undefined,
): Promise<Authority> => {
  const keys = await keyPair(kind);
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
  if (issuer === undefined) {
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
    point: new Uint8Array(
      certificate.subjectPublicKeyInfo.subjectPublicKey.valueBlock.valueHexView,
    ),
  };
};

const offCurve = (authority: Authority): Uint8Array => {
  const der = authority.der.slice();
  const at = Buffer.from(der).indexOf(Buffer.from(authority.point));
  if (at < 0) throw new Error("The EC point is not in the certificate.");
  const last = at + authority.point.length - 1;
  der[last] = (der[last] ?? 0) ^ 1;
  return der;
};

const issueCrl = async (issuer: Authority) => {
  const crl = new pkijs.CertificateRevocationList();
  crl.version = 1;
  crl.issuer.typesAndValues.push(...issuer.certificate.subject.typesAndValues);
  crl.thisUpdate = new pkijs.Time({ type: 0, value: new Date("2022-01-01T00:00:00.000Z") });
  crl.nextUpdate = new pkijs.Time({ type: 0, value: new Date("2039-01-01T00:00:00.000Z") });
  await crl.sign(issuer.key, "SHA-256");
  return new Uint8Array(crl.toSchema(true).toBER(false));
};

const pki = Effect.promise(async () => {
  const root = await issue("Check Root", 1, "ec", undefined);
  const impostor = await issue("Check Root", 1, "ec", undefined);
  const leaf = await issue("Check Leaf", 2, "rsa", root);
  return { root, impostor, leaf, crl: await issueCrl(root) };
});

const at = new Date("2030-01-01T00:00:00.000Z");

layer(Layer.mergeAll(webCryptoLayer, codecsTestLayer), { excludeTestServices: true })(
  "signature checks",
  (it) => {
    it.effect("keeps genuine mismatches false and fails when the key cannot be used", () =>
      Effect.gen(function* () {
        const codecs = yield* Codecs;
        const signature = yield* Signature.Signature;
        const { root, leaf, crl } = yield* pki;
        const { check } = yield* codecs.crl({
          evidence: crl,
          signer: leaf.der,
          issuer: root.der,
          at,
        });
        expect(check.scheme).toBe("ecdsa");
        expect(yield* verifySignatureCheck(signature, check)).toBe(true);

        const tampered = check.signature.slice();
        tampered[0] = (tampered[0] ?? 0) ^ 1;
        expect(yield* verifySignatureCheck(signature, { ...check, signature: tampered })).toBe(
          false,
        );
        expect(yield* verifySignatureCheck(signature, check, Uint8Array.of(1))).toBe(false);

        const broken = { ...check, spki: offCurve({ ...root, der: check.spki }) };
        const failure = yield* Effect.flip(verifySignatureCheck(signature, broken));
        expect(failure._tag).toBe("CryptoError");
        expect(failure.reason._tag).not.toBe("Unsupported");

        const curve = yield* Effect.flip(
          verifySignatureCheck(signature, { ...check, parameter: 9 }),
        );
        expect(curve.reason._tag).toBe("Unsupported");
        const hash = yield* Effect.flip(
          verifySignatureCheck(signature, { ...check, hash: undefined }),
        );
        expect(hash.reason._tag).toBe("Unsupported");
      }),
    );

    it.effect("reports unverifiable revocation signatures apart from invalid ones", () =>
      Effect.gen(function* () {
        const services = { codecs: yield* Codecs, signature: yield* Signature.Signature };
        const { root, impostor, leaf, crl } = yield* pki;
        const evidence = { ocsp: [], crls: [crl] };
        expect(
          yield* evaluateRevocation(evidence, [leaf.der, root.der], { at, horizon: at }, services),
        ).toEqual({
          kind: "verified",
          source: "crl",
          result: { status: "good" },
        });
        expect(
          yield* evaluateRevocation(
            evidence,
            [leaf.der, impostor.der],
            { at, horizon: at },
            services,
          ),
        ).toMatchObject({ kind: "embeddedEvidence", reasons: ["invalidSignature"] });
        expect(
          yield* evaluateRevocation(
            evidence,
            [leaf.der, offCurve(root)],
            { at, horizon: at },
            services,
          ),
        ).toMatchObject({ kind: "embeddedEvidence", reasons: ["unverifiableSignature"] });
      }),
    );

    it.effect("fails CMS chain validation with a typed error when the anchor key is unusable", () =>
      Effect.gen(function* () {
        const { root, impostor, leaf } = yield* pki;
        const content = new TextEncoder().encode("signature check content");
        const cms = yield* signDetachedCms({
          content,
          certificateDer: leaf.der,
          signingKey: leaf.key,
        });
        const trusted = yield* verifyDetachedSignedData({ cms, content, trustedRoots: [root.der] });
        expect(trusted).toMatchObject({ valid: true, chainValid: true });

        const forged = yield* verifyDetachedSignedData({
          cms,
          content,
          trustedRoots: [impostor.der],
        });
        expect(forged.chainValid).toBe(false);

        const sha224 = Buffer.from(
          Buffer.from(cms)
            .toString("hex")
            .replaceAll("0609608648016503040201", "0609608648016503040204"),
          "hex",
        );
        expect(sha224.equals(Buffer.from(cms))).toBe(false);
        const unsupported = yield* Effect.flip(
          verifyDetachedSignedData({ cms: new Uint8Array(sha224), content }),
        );
        expect(unsupported).toMatchObject({ _tag: "CmsError", code: "cms.UNSUPPORTED_ALGORITHM" });

        const unusable = yield* Effect.result(
          verifyDetachedSignedData({ cms, content, trustedRoots: [offCurve(root)] }),
        );
        expect(Result.isFailure(unusable)).toBe(true);
        if (Result.isFailure(unusable)) {
          expect(unusable.failure).toMatchObject({
            _tag: "CmsError",
            code: "cms.VERIFY_ERROR",
            operation: "cms.verify",
          });
        }
      }),
    );
  },
);
