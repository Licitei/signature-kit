import { A1Keys } from "../src/engine-internals.js";
import { signingBackendTestLayer } from "./fixtures/pdf-backend.js";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { Digest, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { makeDetachedSigner } from "../src/cms/detached.js";
import { IcpBrasilPadesPolicy } from "../src/cms/icp-brasil.js";
import { verifyDetachedSignedData } from "./fixtures/detached-cms.js";
import { digestAlgorithm } from "../src/crypto/config.js";
import {
  documentValidationLayer,
  trustStoreLayer,
  validateDocument,
} from "../src/document-validation.js";
import type { TrustStoreSource } from "../src/document-validation.js";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  pdfEngineLayer,
  webCryptoLayer,
} from "../src/engine.js";
import {
  evidenceFetcherHttpLayer,
  networkPolicyLayer,
  requestOcsp,
  requestTimestampForImprint,
} from "../src/evidence-fetcher.js";
import {
  decodeSignatureContents,
  embedPreparedSignature,
  signatureContents,
  signedBytes,
} from "../src/pdf-contents.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import { Codecs } from "../src/wasm/codecs.js";
import { PdfCore } from "../src/wasm/pdf-core.js";
import {
  localEvidenceServers,
  validationFixture,
} from "../../../tooling/testing/evidence-servers.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const run = promisify(execFile);

const opensslConfig = `[req]
distinguished_name = dn
[dn]
[ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign,digitalSignature
subjectKeyIdentifier = hash
[leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,nonRepudiation
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
`;

const baseLayer = Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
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

const workspace = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-ecdsa-bt-"))),
  (dir) => Effect.promise(() => rm(dir, { force: true, recursive: true })),
);

const readPdfFixture = () =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(
          new URL("../../../crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf", import.meta.url),
        ),
      ),
  );

const customValidationLayer = (rootDer: Uint8Array) => {
  const anchor: TrustStoreSource["anchors"][number] = {
    id: "test-ecdsa-ca",
    name: "Test ECDSA CA",
    kind: "custom",
    certificate: Buffer.from(rootDer).toString("base64"),
    sha256: createHash("sha256").update(rootDer).digest("hex"),
    notAfter: "2036-12-31T00:00:00.000Z",
  };
  const store = trustStoreLayer({
    id: "test-ecdsa",
    version: "1",
    source: "openssl",
    retrievedAt: "2026-12-11",
    anchors: [anchor],
  }).pipe(Layer.provide(webCryptoLayer));
  return documentValidationLayer.pipe(Layer.provideMerge(Layer.merge(baseLayer, store)));
};

const generateEcdsaPki = (dir: string) =>
  Effect.promise(async () => {
    const extPath = join(dir, "ext.cnf");
    await writeFile(extPath, opensslConfig);
    await run("openssl", [
      "ecparam",
      "-name",
      "prime256v1",
      "-genkey",
      "-noout",
      "-out",
      join(dir, "ca.key"),
    ]);
    await run("openssl", [
      "req",
      "-x509",
      "-key",
      join(dir, "ca.key"),
      "-out",
      join(dir, "ca.pem"),
      "-subj",
      "/CN=SignatureKit-ECDSA-CA/O=Licitei",
      "-days",
      "365",
      "-config",
      extPath,
      "-extensions",
      "ca",
    ]);
    await run("openssl", [
      "x509",
      "-in",
      join(dir, "ca.pem"),
      "-outform",
      "DER",
      "-out",
      join(dir, "ca.der"),
    ]);

    const issueLeaf = async (name: string, curve: string, serial: string) => {
      const key = join(dir, `${name}.key`);
      const csr = join(dir, `${name}.csr`);
      const pem = join(dir, `${name}.pem`);
      const der = join(dir, `${name}.der`);
      const p12 = join(dir, `${name}.p12`);
      await run("openssl", ["ecparam", "-name", curve, "-genkey", "-noout", "-out", key]);
      await run("openssl", [
        "req",
        "-new",
        "-key",
        key,
        "-out",
        csr,
        "-subj",
        `/CN=SignatureKit-${name}/O=Licitei`,
        "-config",
        extPath,
      ]);
      await run("openssl", [
        "x509",
        "-req",
        "-in",
        csr,
        "-CA",
        join(dir, "ca.pem"),
        "-CAkey",
        join(dir, "ca.key"),
        "-set_serial",
        serial,
        "-days",
        "365",
        "-extfile",
        extPath,
        "-extensions",
        "leaf",
        "-out",
        pem,
      ]);
      await run("openssl", ["x509", "-in", pem, "-outform", "DER", "-out", der]);
      await run("openssl", [
        "pkcs12",
        "-export",
        "-inkey",
        key,
        "-in",
        pem,
        "-certfile",
        join(dir, "ca.pem"),
        "-passout",
        "pass:changeit",
        "-out",
        p12,
      ]);
      return {
        p12: new Uint8Array(await readFile(p12)),
        der: new Uint8Array(await readFile(der)),
      };
    };

    const p256 = await issueLeaf("ec256", "prime256v1", "0x10256");
    const p384 = await issueLeaf("ec384", "secp384r1", "0x10384");
    return {
      caDer: new Uint8Array(await readFile(join(dir, "ca.der"))),
      caPemPath: join(dir, "ca.pem"),
      p256,
      p384,
    };
  });

const extractCmsAndSignedBytes = Effect.fn(function* (pdf: Uint8Array) {
  const core = yield* PdfCore;
  const codecs = yield* Codecs;
  const report = yield* core.signatures(pdf, "verification");
  const dictionary = report.dictionaries.find(({ kind }) => kind === "signature");
  if (dictionary === undefined || dictionary.byteRangeValues === undefined) {
    return yield* Effect.die("Missing signature dictionary in signed PDF.");
  }
  const contents = yield* signatureContents(pdf, dictionary);
  const padded = yield* decodeSignatureContents(contents);
  const cms = yield* codecs.unpad(padded, "cms.parse");
  return {
    cms,
    data: signedBytes(pdf, dictionary.byteRangeValues),
  };
});

describe("ECDSA P-256 and P-384 A1 signing", () => {
  it.live(
    "signs detached CMS and full PAdES PDFs with ECDSA P-256 and P-384 and verifies with OpenSSL and SignatureKit",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* workspace;
          const pki = yield* generateEcdsaPki(dir);
          const a1 = yield* A1Sessions;
          const a1Keys = yield* A1Keys;
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const verification = yield* PdfVerification;
          const digest = yield* Digest.Digest;
          const signature = yield* Signature.Signature;
          const codecs = yield* Codecs;
          const sourcePdf = yield* readPdfFixture();
          const payload = new TextEncoder().encode("SignatureKit ECDSA detached payload\n");
          const validationLayer = customValidationLayer(pki.caDer);

          const cases: ReadonlyArray<{
            readonly label: string;
            readonly p12: Uint8Array<ArrayBuffer>;
            readonly hash: "sha256" | "sha384";
            readonly keyBits: 256 | 384;
            readonly expectedOid: string;
          }> = [
            {
              label: "p256",
              p12: pki.p256.p12,
              hash: "sha256",
              keyBits: 256,
              expectedOid: "ecdsa-with-SHA256",
            },
            {
              label: "p384",
              p12: pki.p384.p12,
              hash: "sha384",
              keyBits: 384,
              expectedOid: "ecdsa-with-SHA384",
            },
          ];

          for (const entry of cases) {
            const session = yield* a1.open({
              pfx: Redacted.make(entry.p12),
              password: Redacted.make("changeit"),
            });
            const cert = yield* a1Keys.certificate(session);
            expect(cert.hash).toBe(entry.hash);

            const signer = yield* makeDetachedSigner(
              {
                certificateDer: cert.certificateDer,
                chainDer: [...cert.chainDer],
                hashAlgorithm: entry.hash,
              },
              signature,
              codecs,
            );
            const messageDigest = yield* digest.digest(digestAlgorithm(entry.hash), payload);
            const detached = yield* signer({
              messageDigest,
              icpBrasil: IcpBrasilPadesPolicy.adRbV11,
            });
            const cms = yield* detached.sign((attrs) =>
              a1Keys.sign(session.sessionId, session.generation, attrs),
            );
            expect(yield* detached.verify(cms)).toBe(true);

            const cmsFile = join(dir, `${entry.label}-detached.der`);
            const dataFile = join(dir, `${entry.label}-data.bin`);
            const verifiedFile = join(dir, `${entry.label}-verified.bin`);
            yield* Effect.promise(async () => {
              await writeFile(cmsFile, cms);
              await writeFile(dataFile, payload);
              await run("openssl", [
                "cms",
                "-verify",
                "-binary",
                "-inform",
                "DER",
                "-in",
                cmsFile,
                "-content",
                dataFile,
                "-CAfile",
                pki.caPemPath,
                "-purpose",
                "any",
                "-out",
                verifiedFile,
              ]);
            });
            const printed = yield* Effect.promise(() =>
              run("openssl", ["cms", "-cmsout", "-print", "-inform", "DER", "-in", cmsFile]),
            );
            expect(printed.stdout).toContain(entry.expectedOid);

            const cmsVerified = yield* verifyDetachedSignedData({
              cms,
              content: payload,
              trustedRoots: [pki.caDer],
            });
            expect(cmsVerified).toMatchObject({ valid: true, chainValid: true });

            const revision = yield* documents.open(sourcePdf);
            const prepared = yield* pdf.prepare(revision, {
              session,
              field: {
                kind: "create",
                name: `Sign-${entry.label}`,
                page: 0,
                rect: [32, 28, 192, 76],
              },
              appearance: { kind: "visible" },
              policy: "icpBrasilAdRbV11",
            });
            const receipt = yield* pdf.confirm(prepared.preparationId);
            const signedPdf = yield* documents.export(receipt.signedRevision.handle);

            const extracted = yield* extractCmsAndSignedBytes(signedPdf);
            const pdfCmsFile = join(dir, `${entry.label}-pdf-cms.der`);
            const pdfDataFile = join(dir, `${entry.label}-pdf-data.bin`);
            const pdfOutFile = join(dir, `${entry.label}-pdf-out.bin`);
            yield* Effect.promise(async () => {
              await writeFile(pdfCmsFile, extracted.cms);
              await writeFile(pdfDataFile, extracted.data);
              await run("openssl", [
                "cms",
                "-verify",
                "-binary",
                "-inform",
                "DER",
                "-in",
                pdfCmsFile,
                "-content",
                pdfDataFile,
                "-CAfile",
                pki.caPemPath,
                "-purpose",
                "any",
                "-out",
                pdfOutFile,
              ]);
            });

            const verifyReport = yield* verification.verify(receipt.signedRevision, {
              trust: [pki.caDer],
            });
            expect(verifyReport.signatures[0]).toMatchObject({
              integrity: "valid",
              trust: "trusted",
              ltvLevel: "B-B",
            });

            const docReport = yield* validateDocument(signedPdf, { mode: "offline" }).pipe(
              Effect.provide(validationLayer),
            );
            expect(docReport.signatures[0]).toMatchObject({
              integrity: { status: "intact", digestAlgorithm: entry.hash },
              trust: { status: "trusted", anchor: "test-ecdsa-ca" },
              algorithms: {
                digest: entry.hash,
                signature: "ecdsa",
                keyBits: entry.keyBits,
                weak: false,
              },
            });
          }
        }),
      ).pipe(Effect.provide(baseLayer)),
  );
});

describe("CAdES-B-T signature timestamp attribute", () => {
  it.live(
    "attaches id-aa-signatureTimeStampToken, verifies with OpenSSL, reports B-T, and upgrades cleanly to B-LTA",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* workspace;
          const servers = yield* localEvidenceServers;
          const a1 = yield* A1Sessions;
          const a1Keys = yield* A1Keys;
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const verification = yield* PdfVerification;
          const digest = yield* Digest.Digest;
          const signature = yield* Signature.Signature;
          const codecs = yield* Codecs;
          const core = yield* PdfCore;
          const [ca, signerDer, signerP12, tsaDer, sourcePdf] = yield* Effect.all([
            validationFixture("ca.der"),
            validationFixture("signer.der"),
            validationFixture("signer.p12"),
            validationFixture("tsa.der"),
            readPdfFixture(),
          ]);

          const session = yield* a1.open({
            pfx: Redacted.make(signerP12),
            password: Redacted.make("changeit"),
          });
          const cert = yield* a1Keys.certificate(session);

          const prepared = yield* core.prepareSignature(sourcePdf, {
            field: { kind: "create", name: "CadesBT", page: 0, rect: [32, 28, 192, 76] },
            appearance: { kind: "none" },
            date: "D:20261211120000Z",
            contentsCapacity: 16384,
          });
          const detachedSigner = yield* makeDetachedSigner(
            {
              certificateDer: cert.certificateDer,
              chainDer: [...cert.chainDer],
              hashAlgorithm: "sha256",
            },
            signature,
            codecs,
          );
          const detached = yield* detachedSigner({
            messageDigest: prepared.sha256,
            icpBrasil: IcpBrasilPadesPolicy.adRbV11,
          });
          const baseCms = yield* detached.sign((attrs) =>
            a1Keys.sign(session.sessionId, session.generation, attrs),
          );
          const parsedBase = yield* codecs.signedData(
            { cms: baseCms, at: new Date() },
            "cms.parse",
          );
          const sigBytes = parsedBase.signer?.signature;
          if (sigBytes === undefined) return yield* Effect.die("Missing CMS signature bytes.");

          const sigImprint = yield* digest.digest(Digest.sha256, sigBytes);
          const tstToken = yield* requestTimestampForImprint({
            imprint: sigImprint,
            tsaUrl: servers.tsaUrl,
            trustedRoots: [ca],
            hashAlgorithm: "sha256",
          });
          const cadesBtCms = yield* (yield* Codecs).attachSignatureTimestamp(baseCms, tstToken);

          const caPemPath = join(dir, "ca.pem");
          const btCmsPath = join(dir, "cades-bt.der");
          const rangeDataPath = join(dir, "pdf-range.bin");
          const verifiedPath = join(dir, "verified.bin");
          const rangeData = signedBytes(prepared.pdf, prepared.byteRange);
          yield* Effect.promise(async () => {
            const caDerPath = join(dir, "ca.der");
            await writeFile(caDerPath, ca);
            await run("openssl", ["x509", "-inform", "DER", "-in", caDerPath, "-out", caPemPath]);
            await writeFile(btCmsPath, cadesBtCms);
            await writeFile(rangeDataPath, rangeData);
            await run("openssl", [
              "cms",
              "-verify",
              "-binary",
              "-inform",
              "DER",
              "-in",
              btCmsPath,
              "-content",
              rangeDataPath,
              "-CAfile",
              caPemPath,
              "-purpose",
              "any",
              "-out",
              verifiedPath,
            ]);
          });
          const printed = yield* Effect.promise(() =>
            run("openssl", ["cms", "-cmsout", "-print", "-inform", "DER", "-in", btCmsPath]),
          );
          expect(printed.stdout).toMatch(
            /id-smime-aa-timeStampToken|1\.2\.840\.113549\.1\.9\.16\.2\.14/,
          );

          const signedPdfBytes = yield* embedPreparedSignature(prepared, cadesBtCms);
          const signedRev = yield* documents.open(signedPdfBytes);
          const at = new Date(Date.now() + 60_000);

          const ocsp = yield* requestOcsp({
            certificate: signerDer,
            issuer: ca,
            url: servers.ocspUrl,
          });
          const tsaOcsp = yield* requestOcsp({
            certificate: tsaDer,
            issuer: ca,
            url: servers.ocspUrl,
          });
          const unconsulted = yield* verification.verify(signedRev, {
            trust: [ca],
            tsaTrust: [ca],
            at,
          });
          expect(unconsulted.signatures[0]).toMatchObject({
            integrity: "valid",
            trust: "trusted",
            timestampEvidence: { kind: "unverified", reason: "tsaRevocationNotChecked" },
            evaluationTime: { at, source: "caller" },
            ltvLevel: "B-B",
          });
          const btReport = yield* verification.verify(signedRev, {
            trust: [ca],
            tsaTrust: [ca],
            tsaRevocation: { ocsp: [tsaOcsp] },
            at,
          });
          expect(btReport.signatures[0]).toMatchObject({
            integrity: "valid",
            trust: "trusted",
            timestampEvidence: { kind: "verified" },
            evaluationTime: { source: "signatureTimestamp" },
            ltvLevel: "B-T",
          });

          const withoutTsaTrust = yield* verification.verify(signedRev, {
            trust: [ca],
            at,
          });
          expect(withoutTsaTrust.signatures[0]).toMatchObject({
            integrity: "valid",
            timestampEvidence: { kind: "unverified", reason: "tsaTrustMissing" },
            ltvLevel: "B-B",
          });

          const docReport = yield* validateDocument(signedPdfBytes, {
            mode: "offline",
            at,
          }).pipe(Effect.provide(customValidationLayer(ca)));
          expect(docReport.signatures[0]).toMatchObject({
            integrity: { status: "intact" },
            time: {
              signatureTimestamp: {
                status: "indeterminate",
                tsaRevocation: { status: "notChecked" },
              },
              source: "validationTime",
            },
            ltv: { level: "B-B" },
          });

          const ltRev = yield* pdf.addValidationData(signedRev, {
            certificates: [signerDer, tsaDer, ca],
            ocsp: [ocsp, tsaOcsp],
            crls: [],
          });
          const ltReport = yield* verification.verify(ltRev, {
            trust: [ca],
            tsaTrust: [ca],
            at,
          });
          expect(ltReport.signatures[0]).toMatchObject({
            integrity: "valid",
            timestampEvidence: { kind: "verified" },
            evaluationTime: { source: "signatureTimestamp" },
            ltvLevel: "B-LT",
          });

          const docImprint = yield* pdf.prepareDocumentTimestamp(ltRev);
          const docToken = yield* requestTimestampForImprint({
            imprint: docImprint,
            tsaUrl: servers.tsaUrl,
            trustedRoots: [ca],
            hashAlgorithm: "sha256",
          });
          const ltaRev = yield* pdf.addDocumentTimestamp(ltRev, docToken);
          const ltaReport = yield* verification.verify(ltaRev, {
            trust: [ca],
            tsaTrust: [ca],
            at,
          });
          expect(ltaReport.signatures[0]).toMatchObject({
            integrity: "valid",
            timestampEvidence: { kind: "verified" },
            evaluationTime: { source: "signatureTimestamp" },
            ltvLevel: "B-LTA",
          });
        }),
      ).pipe(Effect.provide(baseLayer)),
  );
});
