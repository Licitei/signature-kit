import { signingBackendTestLayer } from "./fixtures/pdf-backend.js";
import { expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { FetchHttpClient } from "effect/http";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import * as asn1js from "asn1js";
import * as pki from "pkijs";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  webCryptoLayer,
  pdfEngineLayer,
} from "../src/engine.js";
import type { RevisionRef } from "../src/rpc.js";
import {
  EvidenceFetcher,
  evidenceFetcherHttpLayer,
  networkPolicyLayer,
  requestOcsp,
  requestTimestampForImprint,
} from "../src/evidence-fetcher.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import { existingField, trustAt } from "../../../tooling/testing/cosign.js";
import {
  localEvidenceServers,
  validationFixture,
} from "../../../tooling/testing/evidence-servers.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const run = promisify(execFile);
const layer = Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(signingBackendTestLayer),
  Layer.provideMerge(
    evidenceFetcherHttpLayer.pipe(
      Layer.provide([FetchHttpClient.layer, networkPolicyLayer({ allowPrivateHosts: true })]),
    ),
  ),
);

const cosignFixture = (name: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(
          new URL(`../../../tooling/testing/fixtures/cosign/${name}`, import.meta.url),
        ),
      ),
  );

const producedAt = (response: Uint8Array) => {
  const body = pki.OCSPResponse.fromBER(new Uint8Array(response)).responseBytes?.response.valueBlock
    .valueHexView;
  return body === undefined
    ? Effect.die("Missing OCSP response body.")
    : Effect.succeed(
        pki.BasicOCSPResponse.fromBER(new Uint8Array(body)).tbsResponseData.producedAt,
      );
};

const workspace = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-ltv-"))),
  (path) => Effect.promise(() => rm(path, { force: true, recursive: true })),
);

const signedRevision = Effect.gen(function* () {
  const a1 = yield* A1Sessions;
  const documents = yield* Documents;
  const pdf = yield* PdfSignatures;
  const source = yield* documents.open(yield* cosignFixture("sent.pdf"));
  const session = yield* a1.open({
    pfx: Redacted.make(yield* validationFixture("signer.p12")),
    password: Redacted.make("changeit"),
  });
  const prepared = yield* pdf.prepare(source, existingField(session, "Contratante"));
  return (yield* pdf.confirm(prepared.preparationId)).signedRevision;
});

const documentTimestamp = (revision: RevisionRef, tsaUrl: string) =>
  Effect.gen(function* () {
    const pdf = yield* PdfSignatures;
    const imprint = yield* pdf.prepareDocumentTimestamp(revision);
    const token = yield* requestTimestampForImprint({
      imprint,
      tsaUrl,
      trustedRoots: [yield* validationFixture("ca.der")],
      hashAlgorithm: "sha256",
    });
    return yield* pdf.addDocumentTimestamp(revision, token);
  });

it.live("raises a signature from B-B through B-T and B-LT to B-LTA with fetched evidence", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* localEvidenceServers;
      const pdf = yield* PdfSignatures;
      const verification = yield* PdfVerification;
      const documents = yield* Documents;
      const [ca, signer, tsa] = yield* Effect.all([
        validationFixture("ca.der"),
        validationFixture("signer.der"),
        validationFixture("tsa.der"),
      ]);
      const options = { trust: [ca], tsaTrust: [ca] };
      const signed = yield* signedRevision;
      const at = () => ({ ...options, at: new Date(Date.now() + 60_000) });

      const basic = (yield* verification.verify(signed, at())).signatures[0];
      expect(basic).toMatchObject({
        integrity: "valid",
        trust: "trusted",
        revocation: { kind: "notChecked" },
        timestampEvidence: { kind: "absent" },
        ltvLevel: "B-B",
      });

      const timestamped = yield* documentTimestamp(signed, servers.tsaUrl);
      const ocsp = yield* requestOcsp({ certificate: signer, issuer: ca, url: servers.ocspUrl });
      const tsaOcsp = yield* requestOcsp({ certificate: tsa, issuer: ca, url: servers.ocspUrl });
      const [unproven, unconsulted] = (yield* verification.verify(timestamped, at())).signatures;
      expect(unproven).toMatchObject({ ltvLevel: "B-B", evaluationTime: { source: "caller" } });
      expect(unconsulted).toMatchObject({
        kind: "documentTimestamp",
        integrity: "valid",
        trust: "trusted",
        timestampEvidence: { kind: "unverified", reason: "tsaRevocationNotChecked" },
      });
      const [signatureT, timestampT] = (yield* verification.verify(timestamped, {
        ...at(),
        tsaRevocation: { ocsp: [tsaOcsp] },
      })).signatures;
      expect(signatureT).toMatchObject({
        ltvLevel: "B-T",
        evaluationTime: { source: "documentTimestamp" },
      });
      expect(timestampT).toMatchObject({
        kind: "documentTimestamp",
        integrity: "valid",
        timestampEvidence: { kind: "verified" },
      });

      const longTerm = yield* pdf.addValidationData(timestamped, {
        certificates: [signer, tsa, ca],
        ocsp: [ocsp, tsaOcsp],
        crls: [],
      });
      const lt = (yield* verification.verify(longTerm, at())).signatures[0];
      expect(lt).toMatchObject({
        revocation: { kind: "verified", source: "ocsp", result: { status: "good" } },
        ltvLevel: "B-LT",
      });

      const archived = yield* documentTimestamp(longTerm, servers.tsaUrl);
      const report = yield* verification.verify(archived, at());
      expect(report.signatures.map(({ kind }) => kind)).toEqual([
        "signature",
        "documentTimestamp",
        "documentTimestamp",
      ]);
      const [lta] = report.signatures;
      expect(lta).toMatchObject({
        integrity: "valid",
        trust: "trusted",
        revocation: { kind: "verified", result: { status: "good" } },
        ltvLevel: "B-LTA",
      });
      expect(lta?.timestampEvidence.kind).toBe("absent");
      expect(lta?.mdp).toBeUndefined();
      const comparison = yield* verification.compare(signed, archived, at());
      expect(comparison.reasons).not.toContain("unexpectedChange");
      expect(comparison.reasons).not.toContain("revokedSignature");

      const offline = (yield* verification.verify(
        yield* documents.open(yield* documents.export(archived.handle)),
        at(),
      )).signatures[0];
      expect(offline).toMatchObject({ ltvLevel: "B-LTA" });
      expect(servers.requests.map(({ pathname }) => pathname).sort()).toEqual([
        "/ocsp",
        "/ocsp",
        "/tsa",
        "/tsa",
      ]);

      const bytes = yield* documents.export(archived.handle);
      const dir = yield* workspace;
      const file = join(dir, "lta.pdf");
      yield* Effect.promise(() => writeFile(file, bytes));
      const pdfsig = yield* Effect.promise(() =>
        run("pdfsig", ["-nocert", file]).then(
          ({ stdout, stderr }) => ({ stdout, stderr }),
          (error: { stdout: string; stderr: string }) => ({
            stdout: error.stdout,
            stderr: error.stderr,
          }),
        ),
      );
      expect(pdfsig.stdout.match(/Signature Validation: Signature is Valid\./g)).toHaveLength(1);
      expect(pdfsig.stdout.match(/Signature Field Name: DocTimeStamp-/g)).toHaveLength(2);
      expect(pdfsig.stderr).not.toContain("widget");
      yield* Effect.promise(() => run("qpdf", ["--check", file]));
      const ocspFile = join(dir, "ocsp.der");
      const caFile = join(dir, "ca.der");
      const signerFile = join(dir, "signer.der");
      yield* Effect.promise(async () => {
        await writeFile(file, bytes);
        await writeFile(ocspFile, ocsp);
        await writeFile(caFile, ca);
        await writeFile(signerFile, signer);
        await run("openssl", ["x509", "-inform", "DER", "-in", caFile, "-out", `${caFile}.pem`]);
        await run("openssl", [
          "x509",
          "-inform",
          "DER",
          "-in",
          signerFile,
          "-out",
          `${signerFile}.pem`,
        ]);
      });
      const oracle = yield* Effect.promise(() =>
        run("openssl", [
          "ocsp",
          "-respin",
          ocspFile,
          "-CAfile",
          `${caFile}.pem`,
          "-issuer",
          `${caFile}.pem`,
          "-cert",
          `${signerFile}.pem`,
          "-no_nonce",
        ]),
      );
      expect(oracle.stdout).toContain(": good");
      const timestamps = report.signatures.filter(({ kind }) => kind === "documentTimestamp");
      for (const [index, entry] of timestamps.entries()) {
        const end = entry.coverage.revisionEnd ?? 0;
        const revision = bytes.subarray(0, end);
        const contents = /\/Contents\s*<([0-9A-Fa-f]+)>/g;
        const matches = [...new TextDecoder("latin1").decode(revision).matchAll(contents)];
        const hex = matches.at(-1)?.[1] ?? "";
        const start = matches.at(-1)?.index ?? 0;
        const token = join(dir, `token-${index}.der`);
        const data = join(dir, `data-${index}`);
        const contentsStart = start + (matches.at(-1)?.[0].indexOf("<") ?? 0);
        const contentsEnd = contentsStart + (matches.at(-1)?.[1]?.length ?? 0) + 2;
        yield* Effect.promise(async () => {
          await writeFile(token, Buffer.from(hex, "hex"));
          await writeFile(
            data,
            Buffer.concat([revision.subarray(0, contentsStart), revision.subarray(contentsEnd)]),
          );
        });
        const verified = yield* Effect.promise(() =>
          run("openssl", [
            "ts",
            "-verify",
            "-token_in",
            "-in",
            token,
            "-data",
            data,
            "-CAfile",
            `${caFile}.pem`,
          ]),
        );
        expect(verified.stdout).toContain("Verification: OK");
      }
    }),
  ).pipe(Effect.provide(layer)),
);

it.live(
  "reports revoked, expired, wrong-responder and CRL evidence without upgrading presence",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* localEvidenceServers;
        const pdf = yield* PdfSignatures;
        const verification = yield* PdfVerification;
        const fetcher = yield* EvidenceFetcher;
        const [ca, signer, good, revoked, expired, wrong] = yield* Effect.all([
          validationFixture("ca.der"),
          validationFixture("signer.der"),
          validationFixture("good.der"),
          validationFixture("revoked.der"),
          validationFixture("expired.der"),
          validationFixture("wrong-responder.der"),
        ]);
        const signed = yield* signedRevision;
        const crl = yield* fetcher.crl(servers.crlUrl);
        const issued = yield* producedAt(revoked);
        const at = new Date(issued.getTime() + 60_000);
        const later = new Date(issued.getTime() + 2 * 86_400_000);
        const verifyWith = (evidence: { ocsp: Uint8Array[]; crls: Uint8Array[] }, when: Date) =>
          Effect.gen(function* () {
            const revision = yield* pdf.addValidationData(signed, {
              certificates: [signer, ca],
              ...evidence,
            });
            return (yield* verification.verify(revision, { trust: [ca], at: when })).signatures[0];
          });

        expect(yield* verifyWith({ ocsp: [revoked], crls: [] }, at)).toMatchObject({
          revocation: {
            kind: "verified",
            source: "ocsp",
            result: { status: "revoked", reason: 1 },
          },
          ltvLevel: "B-B",
        });
        expect(yield* verifyWith({ ocsp: [], crls: [crl] }, at)).toMatchObject({
          revocation: { kind: "verified", source: "crl", result: { status: "revoked" } },
        });
        expect(yield* verifyWith({ ocsp: [expired], crls: [] }, later)).toMatchObject({
          revocation: { kind: "embeddedEvidence", ocspCount: 1, reasons: ["outsideValidity"] },
        });
        expect(yield* verifyWith({ ocsp: [wrong], crls: [] }, at)).toMatchObject({
          revocation: { kind: "embeddedEvidence", reasons: ["unauthorizedResponder"] },
        });
        const untrusted = yield* pdf.addValidationData(signed, {
          certificates: [signer, ca],
          ocsp: [good],
          crls: [],
        });
        expect((yield* verification.verify(untrusted, { at })).signatures[0]).toMatchObject({
          trust: "notEvaluated",
          revocation: { kind: "embeddedEvidence", reasons: ["untrustedIssuer"] },
        });
        const revokedRevision = yield* pdf.addValidationData(signed, {
          certificates: [signer, ca],
          ocsp: [revoked],
          crls: [],
        });
        const comparison = yield* verification.compare(signed, revokedRevision, {
          trust: [ca],
          at,
        });
        expect(comparison.reasons).toContain("revokedSignature");
        expect(
          yield* Effect.flip(fetcher.ocsp(`${servers.ocspUrl}/missing`, new Uint8Array([1]))),
        ).toMatchObject({ code: "status", operation: "ocsp", status: 404 });
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("claims no level above the evidence for the signer and the timestamp authority", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* localEvidenceServers;
      const pdf = yield* PdfSignatures;
      const verification = yield* PdfVerification;
      const [ca, unrelated, signer, tsa, tsaGood] = yield* Effect.all([
        validationFixture("ca.der"),
        validationFixture("unrelated-root.der"),
        validationFixture("signer.der"),
        validationFixture("tsa.der"),
        validationFixture("tsa-good.der"),
      ]);
      const level = (revision: RevisionRef, trust: ReadonlyArray<Uint8Array> | undefined = [ca]) =>
        verification
          .verify(revision, {
            ...(trust === undefined ? {} : { trust }),
            tsaTrust: [ca],
            tsaRevocation: { ocsp: [tsaGood] },
            at: new Date(Date.now() + 60_000),
          })
          .pipe(Effect.map(({ signatures }) => signatures[0]));
      const extend = (revision: RevisionRef, certificates: ReadonlyArray<Uint8Array>) =>
        Effect.forEach(certificates, (certificate) =>
          requestOcsp({ certificate, issuer: ca, url: servers.ocspUrl }),
        ).pipe(
          Effect.flatMap((ocsp) =>
            pdf.addValidationData(revision, {
              certificates: [...certificates, ca],
              ocsp,
              crls: [],
            }),
          ),
        );

      const timestamped = yield* documentTimestamp(yield* signedRevision, servers.tsaUrl);
      expect(yield* level(timestamped)).toMatchObject({ trust: "trusted", ltvLevel: "B-T" });
      expect(yield* level(timestamped, [unrelated])).toMatchObject({
        integrity: "valid",
        trust: "untrusted",
        ltvLevel: "B-B",
      });
      expect(yield* level(timestamped, [])).toMatchObject({
        integrity: "valid",
        trust: "notEvaluated",
        ltvLevel: "B-B",
      });

      const signerOnly = yield* extend(timestamped, [signer]);
      expect(yield* level(signerOnly)).toMatchObject({
        revocation: { kind: "verified", result: { status: "good" } },
        ltvLevel: "B-T",
      });
      expect(yield* level(yield* documentTimestamp(signerOnly, servers.tsaUrl))).toMatchObject({
        ltvLevel: "B-T",
      });
      const complete = yield* extend(signerOnly, [tsa]);
      expect(yield* level(complete)).toMatchObject({ ltvLevel: "B-LT" });
      expect(yield* level(yield* documentTimestamp(complete, servers.tsaUrl))).toMatchObject({
        ltvLevel: "B-LTA",
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("keeps DSS and document timestamps permitted under a P=1 certification", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* localEvidenceServers;
      const pdf = yield* PdfSignatures;
      const verification = yield* PdfVerification;
      const documents = yield* Documents;
      const a1 = yield* A1Sessions;
      const [ca, signer] = yield* Effect.all([
        validationFixture("ca.der"),
        validationFixture("signer.der"),
      ]);
      const source = yield* documents.open(yield* cosignFixture("sent.pdf"));
      const session = yield* a1.open({
        pfx: Redacted.make(yield* validationFixture("signer.p12")),
        password: Redacted.make("changeit"),
      });
      const prepared = yield* pdf.prepare(source, {
        ...existingField(session, "Contratante"),
        docMdp: 1,
      });
      const certified = (yield* pdf.confirm(prepared.preparationId)).signedRevision;
      const ocsp = yield* requestOcsp({ certificate: signer, issuer: ca, url: servers.ocspUrl });
      const withDss = yield* pdf.addValidationData(certified, {
        certificates: [signer, ca],
        ocsp: [ocsp],
        crls: [],
      });
      const archived = yield* documentTimestamp(withDss, servers.tsaUrl);
      const report = yield* verification.verify(archived, {
        trust: [ca],
        tsaTrust: [ca],
        tsaRevocation: { ocsp: [yield* validationFixture("tsa-good.der")] },
        at: new Date(Date.now() + 60_000),
      });
      const [signature] = report.signatures;
      expect(signature).toMatchObject({
        ltvLevel: "B-LTA",
        mdp: { docMdp: 1, violations: [], pageContentViolation: false },
      });
      expect(signature?.mdp?.permittedChanges.map(({ kind }) => kind)).toEqual(
        expect.arrayContaining(["dss", "docTimeStamp"]),
      );
      const comparison = yield* verification.compare(certified, archived, {
        trust: [ca],
        tsaTrust: [ca],
      });
      expect(comparison.reasons).not.toContain("mdpViolation");
    }),
  ).pipe(Effect.provide(layer)),
);

const otherSigners = (issuer: Uint8Array, count: number) =>
  Effect.promise(async () => {
    const authority = pki.Certificate.fromBER(new Uint8Array(issuer));
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    return Promise.all(
      Array.from({ length: count }, async (_, index) => {
        const certificate = new pki.Certificate();
        certificate.version = 2;
        certificate.serialNumber = new asn1js.Integer({ value: 10_000 + index });
        certificate.issuer.typesAndValues.push(...authority.subject.typesAndValues);
        certificate.subject.typesAndValues.push(
          new pki.AttributeTypeAndValue({
            type: "2.5.4.3",
            value: new asn1js.Utf8String({ value: `Bidder ${index}` }),
          }),
        );
        certificate.notBefore.value = new Date("2020-01-01T00:00:00.000Z");
        certificate.notAfter.value = new Date("2040-01-01T00:00:00.000Z");
        await certificate.subjectPublicKeyInfo.importKey(keys.publicKey);
        await certificate.sign(keys.privateKey, "SHA-256");
        return new Uint8Array(certificate.toSchema().toBER(false));
      }),
    );
  });

it.effect("trusts a signature whose DSS carries the certificates of 120 other signers", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(trustAt.getTime());
    const pdf = yield* PdfSignatures;
    const verification = yield* PdfVerification;
    const [ca, signer] = yield* Effect.all([
      validationFixture("ca.der"),
      validationFixture("signer.der"),
    ]);
    const signed = yield* signedRevision;
    const bidders = yield* otherSigners(ca, 120);
    const certificates = bidders.flatMap((bidder) => [bidder, signer, ca]);
    expect(certificates.length).toBeGreaterThan(256);
    const revision = yield* pdf.addValidationData(signed, { certificates, ocsp: [], crls: [] });
    const [signature] = (yield* verification.verify(revision, { trust: [ca] })).signatures;
    expect(signature).toMatchObject({ integrity: "valid", trust: "trusted" });
  }).pipe(Effect.provide(layer)),
);

const latin1Decode = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);
const latin1Encode = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0) & 0xff);

it.live(
  "reports mdpViolation when an approval signature is piggybacked into a valid DocTimeStamp revision under P=1",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* localEvidenceServers;
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const verification = yield* PdfVerification;
        const a1 = yield* A1Sessions;
        const digest = yield* Digest.Digest;
        const ca = yield* validationFixture("ca.der");
        const source = yield* documents.open(yield* cosignFixture("sent.pdf"));
        const session = yield* a1.open({
          pfx: Redacted.make(yield* validationFixture("signer.p12")),
          password: Redacted.make("changeit"),
        });
        const prepared = yield* pdf.prepare(source, {
          ...existingField(session, "Contratante"),
          docMdp: 1,
        });
        const certified = (yield* pdf.confirm(prepared.preparationId)).signedRevision;
        const timestamped = yield* documentTimestamp(certified, servers.tsaUrl);
        const certifiedBytes = yield* documents.read(certified);
        const timestampedBytes = yield* documents.read(timestamped);

        const baseLen = certifiedBytes.byteLength;
        const incText = latin1Decode(timestampedBytes.subarray(baseLen));
        const xrefIndex = incText.lastIndexOf("\nxref\n");
        const prevMatch = /\/Prev\s+(\d+)/u.exec(incText.slice(xrefIndex));
        const rootMatch = /\/Root\s+(\d+\s+\d+\s+R)/u.exec(incText.slice(xrefIndex));
        const sizeMatch = /\/Size\s+(\d+)/u.exec(incText.slice(xrefIndex));
        const rawObjects = [
          ...incText.slice(0, xrefIndex).matchAll(/(\d+)\s+0\s+obj\b[\s\S]*?\bendobj/gu),
        ];
        const tsFieldObj = rawObjects.find((match) =>
          /\/T\s*\(DocTimeStamp-\d+\)/u.test(match[0] ?? ""),
        );
        const pageRefMatch = /\/P\s+(\d+\s+0\s+R)/u.exec(tsFieldObj?.[0] ?? "");
        if (
          xrefIndex < 0 ||
          prevMatch?.[1] === undefined ||
          rootMatch?.[1] === undefined ||
          sizeMatch?.[1] === undefined ||
          tsFieldObj?.[1] === undefined ||
          pageRefMatch?.[1] === undefined
        ) {
          return yield* Effect.die("Unexpected DocTimeStamp incremental revision layout.");
        }
        const tsFieldNum = tsFieldObj[1];
        const pageRef = pageRefMatch[1];
        const nextNum = Number(sizeMatch[1]) + 2;
        const piggySigNum = nextNum;
        const piggyFieldNum = nextNum + 1;

        const objectsSection = incText
          .slice(0, xrefIndex)
          .replaceAll(`${tsFieldNum} 0 R`, `${tsFieldNum} 0 R ${piggyFieldNum} 0 R`);

        const objectEntries: Array<{ readonly num: number; readonly body: string }> = [];
        for (const match of objectsSection.matchAll(/(\d+)\s+0\s+obj\b[\s\S]*?\bendobj/gu)) {
          const num = Number(match[1]);
          const body = match[0];
          if (body !== undefined && Number.isFinite(num)) {
            objectEntries.push({ num, body });
          }
        }
        objectEntries.push(
          {
            num: piggySigNum,
            body: `${piggySigNum} 0 obj\n<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached /ByteRange [0 10 20 10] /Contents <00> >>\nendobj`,
          },
          {
            num: piggyFieldNum,
            body: `${piggyFieldNum} 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Sig /T (Piggybacked) /V ${piggySigNum} 0 R /Rect [0 0 0 0] /F 132 /P ${pageRef} >>\nendobj`,
          },
        );
        objectEntries.sort((left, right) => left.num - right.num);

        const patched = objectEntries.map((entry) => {
          const isTs = entry.body.includes("/Type /DocTimeStamp");
          const patchedBody = isTs
            ? entry.body.replace(
                /\/ByteRange\s*\[[^\]]*\]/u,
                "/ByteRange [0000000000 0000000000 0000000000 0000000000]",
              )
            : entry.body;
          return { num: entry.num, isTs, text: `${patchedBody}\n` };
        });
        const starts = patched.reduce(
          (list, entry) => {
            list.push((list.at(-1) ?? 0) + entry.text.length);
            return list;
          },
          [1],
        );
        const tsObjOffset = patched.reduce(
          (found, entry, index) => (entry.isTs ? (starts[index] ?? found) : found),
          -1,
        );
        const bodyText = `\n${patched.map((entry) => entry.text).join("")}`;
        const xrefOffset = baseLen + bodyText.length;
        const appendixText = `${bodyText}xref\n${patched
          .map(
            (entry, index) =>
              `${entry.num} 1\n${String(baseLen + (starts[index] ?? 0)).padStart(10, "0")} 00000 n \n`,
          )
          .join(
            "",
          )}trailer\n<< /Size ${piggyFieldNum + 1} /Root ${rootMatch[1]} /Prev ${prevMatch[1]} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

        const contentsTag = appendixText.indexOf("/Contents <", tsObjOffset);
        const openAngle = appendixText.indexOf("<", contentsTag);
        const closeAngle = appendixText.indexOf(">", openAngle);
        const byteRangeStart = appendixText.indexOf("/ByteRange [", tsObjOffset);
        const byteRangeEnd = appendixText.indexOf("]", byteRangeStart);
        if (
          tsObjOffset < 0 ||
          contentsTag < 0 ||
          openAngle < 0 ||
          closeAngle < 0 ||
          byteRangeStart < 0 ||
          byteRangeEnd < 0
        ) {
          return yield* Effect.die("Could not locate DocTimeStamp ByteRange or Contents.");
        }
        const totalLength = baseLen + appendixText.length;
        const absOpen = baseLen + openAngle;
        const absAfterClose = baseLen + closeAngle + 1;
        const rangeText = `/ByteRange [${[0, absOpen, absAfterClose, totalLength - absAfterClose]
          .map((value) => String(value).padStart(10, "0"))
          .join(" ")}]`;
        const hexCapacity = closeAngle - openAngle - 1;
        const templateAppendix =
          appendixText.slice(0, byteRangeStart) +
          rangeText +
          appendixText.slice(byteRangeEnd + 1, openAngle + 1) +
          "0".repeat(hexCapacity) +
          appendixText.slice(closeAngle);

        const combined = new Uint8Array(baseLen + templateAppendix.length);
        combined.set(certifiedBytes, 0);
        combined.set(latin1Encode(templateAppendix), baseLen);
        const signedPayload = new Uint8Array(absOpen + (totalLength - absAfterClose));
        signedPayload.set(combined.subarray(0, absOpen), 0);
        signedPayload.set(combined.subarray(absAfterClose), absOpen);
        const imprint = yield* digest.digest(Digest.sha256, signedPayload);
        const token = yield* requestTimestampForImprint({
          imprint,
          tsaUrl: servers.tsaUrl,
          trustedRoots: [ca],
          hashAlgorithm: "sha256",
        });
        const tokenHex = Hex.encode(token);
        const paddedHex = tokenHex.padEnd(hexCapacity, "0");
        combined.set(latin1Encode(paddedHex), absOpen + 1);

        const piggybacked = yield* documents.open(combined);
        const report = yield* verification.verify(piggybacked, {
          trust: [ca],
          tsaTrust: [ca],
          at: new Date(Date.now() + 60_000),
        });
        const tsSig = report.signatures.find(({ kind }) => kind === "documentTimestamp");
        expect(tsSig).toMatchObject({ integrity: "valid", trust: "trusted" });
        const [certifiedSig] = report.signatures;
        expect(certifiedSig?.mdp?.docMdp).toBe(1);
        expect(certifiedSig?.mdp?.violations.map(({ kind }) => kind)).toEqual(
          expect.arrayContaining(["signature", "signatureField"]),
        );
        const comparison = yield* verification.compare(certified, piggybacked, {
          trust: [ca],
          tsaTrust: [ca],
        });
        expect(comparison.reasons).toContain("mdpViolation");
      }),
    ).pipe(Effect.provide(layer)),
);
