import { expect, it } from "@effect/vitest";
import * as asn1js from "asn1js";
import { Effect } from "effect";
import { Signature } from "effect/crypto";
import { readFile } from "node:fs/promises";
import * as pki from "pkijs";
import { webCryptoLayer } from "../../src/engine.js";
import { evaluateRevocation } from "../../src/validation/revocation.js";
import { Codecs } from "../../src/wasm/codecs.js";
import { codecsTestLayer } from "../fixtures/codecs.js";

const fixture = (name: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(
          new URL(`../../../../tooling/testing/fixtures/validation/${name}.der`, import.meta.url),
        ),
      ),
  );

it.effect("validates OCSP and CRL signatures, authority, serial and validity", () =>
  Effect.gen(function* () {
    const services = { codecs: yield* Codecs, signature: yield* Signature.Signature };
    const [ca, signer, good, revoked, expired, wrong, crl] = yield* Effect.all([
      fixture("ca"),
      fixture("signer"),
      fixture("good"),
      fixture("revoked"),
      fixture("expired"),
      fixture("wrong-responder"),
      fixture("revoked-crl"),
    ]);
    const path = [signer, ca];
    const envelope = pki.OCSPResponse.fromBER(new Uint8Array(good));
    const response = envelope.responseBytes?.response.valueBlock.valueHexView;
    if (response === undefined) return yield* Effect.die("Missing OCSP response fixture");
    const basic = pki.BasicOCSPResponse.fromBER(new Uint8Array(response));
    const at = new Date(basic.tbsResponseData.producedAt.getTime() + 60_000);
    const future = new Date(at.getTime() + 2 * 86_400_000);

    expect(yield* evaluateRevocation({ ocsp: [good], crls: [] }, path, at, services)).toEqual({
      kind: "verified",
      source: "ocsp",
      result: { status: "good" },
    });
    expect(
      yield* evaluateRevocation({ ocsp: [good, revoked], crls: [] }, path, at, services),
    ).toMatchObject({
      kind: "verified",
      source: "ocsp",
      result: { status: "revoked", reason: 1 },
    });
    expect(yield* evaluateRevocation({ ocsp: [], crls: [crl] }, path, at, services)).toMatchObject({
      kind: "verified",
      source: "crl",
      result: { status: "revoked", reason: 1 },
    });
    expect(
      yield* evaluateRevocation({ ocsp: [expired], crls: [] }, path, future, services),
    ).toMatchObject({
      kind: "embeddedEvidence",
      reasons: ["outsideValidity"],
    });
    expect(
      yield* evaluateRevocation({ ocsp: [wrong], crls: [] }, path, at, services),
    ).toMatchObject({
      kind: "embeddedEvidence",
      reasons: ["unauthorizedResponder"],
    });
    expect(yield* evaluateRevocation({ ocsp: [good], crls: [] }, [], at, services)).toMatchObject({
      kind: "embeddedEvidence",
      reasons: ["untrustedIssuer"],
    });

    const signature = basic.signature.valueBlock.valueHexView;
    signature[0] = (signature[0] ?? 0) ^ 1;
    const forged = new Uint8Array(basic.toSchema().toBER(false));
    expect(
      yield* evaluateRevocation({ ocsp: [forged], crls: [] }, path, at, services),
    ).toMatchObject({
      kind: "embeddedEvidence",
      reasons: ["invalidSignature"],
    });
  }).pipe(Effect.provide([webCryptoLayer, codecsTestLayer])),
);

it.effect("evaluates revocation for intermediate CAs across the entire chain", () =>
  Effect.gen(function* () {
    const services = { codecs: yield* Codecs, signature: yield* Signature.Signature };
    const commonName = (value: string) =>
      pki.AttributeTypeAndValue.fromBER(
        new asn1js.Sequence({
          value: [
            new asn1js.ObjectIdentifier({ value: "2.5.4.3" }),
            new asn1js.Utf8String({ value }),
          ],
        }).toBER(false),
      );
    const issue = async (
      name: string,
      serial: number,
      issuer: { readonly certificate: pki.Certificate; readonly key: CryptoKey } | undefined,
      ca: boolean,
    ) => {
      const keys = await crypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 1024,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"],
      );
      const certificate = new pki.Certificate();
      certificate.version = 2;
      certificate.serialNumber = new asn1js.Integer({ value: serial });
      certificate.subject.typesAndValues.push(commonName(name));
      certificate.issuer.typesAndValues.push(
        ...(issuer?.certificate.subject.typesAndValues ?? [commonName(name)]),
      );
      certificate.notBefore.value = new Date("2020-01-01T00:00:00.000Z");
      certificate.notAfter.value = new Date("2040-01-01T00:00:00.000Z");
      await certificate.subjectPublicKeyInfo.importKey(keys.publicKey);
      if (ca) {
        const constraints = new pki.BasicConstraints({ cA: true });
        certificate.extensions = [
          new pki.Extension({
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
    const issueCrl = async (
      issuer: { readonly certificate: pki.Certificate; readonly key: CryptoKey },
      revokedSerials: ReadonlyArray<number>,
    ) => {
      const crl = new pki.CertificateRevocationList();
      crl.version = 1;
      crl.issuer.typesAndValues.push(...issuer.certificate.subject.typesAndValues);
      crl.thisUpdate = new pki.Time({ type: 0, value: new Date("2022-01-01T00:00:00.000Z") });
      crl.nextUpdate = new pki.Time({ type: 0, value: new Date("2039-01-01T00:00:00.000Z") });
      if (revokedSerials.length > 0) {
        crl.revokedCertificates = revokedSerials.map(
          (serial) =>
            new pki.RevokedCertificate({
              userCertificate: new asn1js.Integer({ value: serial }),
              revocationDate: new pki.Time({
                type: 0,
                value: new Date("2021-06-01T00:00:00.000Z"),
              }),
            }),
        );
      }
      await crl.sign(issuer.key, "SHA-256");
      return new Uint8Array(crl.toSchema(true).toBER(false));
    };

    const chain = yield* Effect.promise(async () => {
      const root = await issue("Rev Chain Root", 1, undefined, true);
      const intermediate = await issue("Rev Chain Intermediate", 2, root, true);
      const leaf = await issue("Rev Chain Leaf", 3, intermediate, false);
      return {
        path: [leaf.der, intermediate.der, root.der],
        leafGood: await issueCrl(intermediate, []),
        rootGood: await issueCrl(root, []),
        rootRevokesIntermediate: await issueCrl(root, [2]),
      };
    });
    const at = new Date("2026-06-01T00:00:00.000Z");

    expect(
      yield* evaluateRevocation(
        { ocsp: [], crls: [chain.leafGood, chain.rootGood] },
        chain.path,
        at,
        services,
      ),
    ).toEqual({ kind: "verified", source: "crl", result: { status: "good" } });

    expect(
      yield* evaluateRevocation(
        { ocsp: [], crls: [chain.leafGood, chain.rootRevokesIntermediate] },
        chain.path,
        at,
        services,
      ),
    ).toMatchObject({ kind: "verified", source: "crl", result: { status: "revoked" } });

    const missingIntermediate = yield* evaluateRevocation(
      { ocsp: [], crls: [chain.leafGood] },
      chain.path,
      at,
      services,
    );
    expect(missingIntermediate.kind).toBe("embeddedEvidence");
  }).pipe(Effect.provide([webCryptoLayer, codecsTestLayer])),
);
