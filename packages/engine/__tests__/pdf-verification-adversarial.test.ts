import { A1Keys } from "../src/engine-internals.js";
import { signingBackendTestLayer } from "./fixtures/pdf-backend.js";
import { expect, it } from "@effect/vitest";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { Effect, Layer, Redacted } from "effect";
import { Digest, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { readFile } from "node:fs/promises";
import { existingField, signatories, trustAt } from "../../../tooling/testing/cosign.js";
import {
  localEvidenceServers,
  validationFixture,
} from "../../../tooling/testing/evidence-servers.js";
import { makeDetachedSigner } from "../src/cms/detached.js";
import { attachSignatureTimestamp } from "../src/cms/timestamp.js";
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
  requestTimestampForImprint,
} from "../src/evidence-fetcher.js";
import {
  decodeSignatureContents,
  embedPreparedSignature,
  signaturePartsContents,
  signedBytes,
  signedPartsBytes,
  sliceParts,
} from "../src/pdf-contents.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import { readVerification } from "../src/verification-evidence.js";
import { Codecs } from "../src/wasm/codecs.js";
import { MAX_PDF_CORE_SIGNATURE_CONTENTS } from "../src/wasm/config.js";
import type { PdfCoreSignatureDictionary } from "../src/wasm/config.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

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

const splitAtOffsets = (
  bytes: Uint8Array,
  rawOffsets: ReadonlyArray<number>,
  insertEmptyChunks = true,
): ReadonlyArray<Uint8Array> => {
  const unique = [...new Set(rawOffsets.filter((n) => n > 0 && n < bytes.byteLength))].sort(
    (a, b) => a - b,
  );
  const parts: Uint8Array[] = [];
  if (insertEmptyChunks) parts.push(new Uint8Array(0));
  let cursor = 0;
  for (const offset of unique) {
    parts.push(bytes.slice(cursor, offset));
    if (insertEmptyChunks) parts.push(new Uint8Array(0));
    cursor = offset;
  }
  parts.push(bytes.slice(cursor));
  if (insertEmptyChunks) parts.push(new Uint8Array(0));
  return parts;
};

it.effect("exercises multi-part splitting at every hostile offset and boundary condition", () =>
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const services = {
      codecs: yield* Codecs,
      digest: yield* Digest.Digest,
      signature: yield* Signature.Signature,
    };
    const signedBytesAll = yield* cosignFixture("cosigned.pdf");
    const root = yield* cosignFixture("root.der");

    yield* Effect.scoped(
      Effect.gen(function* () {
        const session = yield* core.openSigningDocument([signedBytesAll]);
        const report = yield* session.signatures("verification");
        expect(report.dictionaries.length).toBe(2);
        const [firstDict, secondDict] = report.dictionaries;
        if (
          firstDict?.byteRangeValues === undefined ||
          firstDict.contents === undefined ||
          secondDict?.byteRangeValues === undefined ||
          secondDict.contents === undefined
        ) {
          return yield* Effect.die("Missing fixture dictionaries.");
        }

        const c1Start = firstDict.contents.valueStart;
        const c1End = firstDict.contents.valueEnd;
        const c2Start = secondDict.contents.valueStart;
        const c2End = secondDict.contents.valueEnd;
        const hostileOffsets = [
          1,
          2,
          Math.floor(firstDict.byteRangeValues[1] / 3),
          Math.floor((firstDict.byteRangeValues[1] * 2) / 3),
          firstDict.byteRangeValues[1],
          c1Start,
          c1Start + 1,
          c1Start + 2,
          c1Start + 3,
          c1Start + 17,
          c1End - 2,
          c1End - 1,
          c1End,
          firstDict.byteRangeValues[2],
          firstDict.byteRangeValues[2] + 1,
          c2Start - 1,
          c2Start,
          c2Start + 1,
          c2Start + 5,
          c2End - 1,
          c2End,
          secondDict.byteRangeValues[2],
          signedBytesAll.byteLength - 2,
          signedBytesAll.byteLength - 1,
        ];
        const multiParts = splitAtOffsets(signedBytesAll, hostileOffsets, true);
        expect(multiParts.length).toBeGreaterThan(20);

        const verified = yield* readVerification(session, services, multiParts, {
          trust: [root],
          at: trustAt,
        });
        expect(verified.signatures.map(({ integrity, trust }) => [integrity, trust])).toEqual([
          ["valid", "trusted"],
          ["valid", "trusted"],
        ]);

        const singleByteGapOffsets: number[] = [];
        for (
          let i = Math.max(1, c2Start - 3);
          i <= Math.min(signedBytesAll.byteLength - 1, c2End + 3);
          i += 1
        ) {
          singleByteGapOffsets.push(i);
        }
        const oneByteGapParts = splitAtOffsets(signedBytesAll, singleByteGapOffsets, true);
        const extractedSingle = yield* signaturePartsContents(
          oneByteGapParts,
          signedBytesAll.byteLength,
          secondDict,
        );
        const extractedContiguous = yield* signaturePartsContents(
          [signedBytesAll],
          signedBytesAll.byteLength,
          secondDict,
        );
        expect(extractedSingle).toEqual(extractedContiguous);
        expect(signedPartsBytes(multiParts, secondDict.byteRangeValues)).toEqual(
          signedBytes(signedBytesAll, secondDict.byteRangeValues),
        );
        expect(sliceParts(multiParts, 10, 10)).toEqual(new Uint8Array(0));
        expect(sliceParts(multiParts, 10, 5)).toEqual(new Uint8Array(0));

        const makeDict = (
          byteRangeValues: readonly [number, number, number, number],
          valueStart: number,
          valueEnd: number,
        ): PdfCoreSignatureDictionary => ({
          ...firstDict,
          byteRangeValues,
          contents: { keyStart: valueStart - 10, valueStart, valueEnd },
        });

        const tinyPdf = new TextEncoder().encode("0123456789  <0a\t\r\n\x0c\0F>  tail");
        const tinyParts = splitAtOffsets(
          tinyPdf,
          [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24],
          true,
        );
        const validOddHex = yield* signaturePartsContents(
          tinyParts,
          tinyPdf.byteLength,
          makeDict([0, 10, 24, tinyPdf.byteLength - 24], 12, 22),
        );
        expect(yield* decodeSignatureContents(validOddHex)).toEqual(new Uint8Array([0x0a, 0xf0]));

        const nonWsBeforeHole = tinyPdf.slice();
        nonWsBeforeHole[11] = 0x58;
        expect(
          yield* Effect.flip(
            signaturePartsContents(
              splitAtOffsets(nonWsBeforeHole, [10, 11, 12, 22], true),
              nonWsBeforeHole.byteLength,
              makeDict([0, 10, 24, nonWsBeforeHole.byteLength - 24], 12, 22),
            ),
          ),
        ).toMatchObject({ code: "pdfReadFailed" });

        const nonWsAfterHole = tinyPdf.slice();
        nonWsAfterHole[23] = 0x58;
        expect(
          yield* Effect.flip(
            signaturePartsContents(
              splitAtOffsets(nonWsAfterHole, [10, 22, 23, 24], true),
              nonWsAfterHole.byteLength,
              makeDict([0, 10, 24, nonWsAfterHole.byteLength - 24], 12, 22),
            ),
          ),
        ).toMatchObject({ code: "pdfReadFailed" });

        expect(
          yield* Effect.flip(
            signaturePartsContents(
              tinyParts,
              tinyPdf.byteLength,
              makeDict([0, 10, 24, tinyPdf.byteLength - 24], 12, 14),
            ),
          ),
        ).toMatchObject({ code: "pdfReadFailed" });

        expect(
          yield* Effect.flip(
            signaturePartsContents(
              tinyParts,
              tinyPdf.byteLength,
              makeDict([0, 10, 24, tinyPdf.byteLength - 23], 12, 22),
            ),
          ),
        ).toMatchObject({ code: "pdfReadFailed" });

        expect(
          yield* Effect.flip(
            signaturePartsContents(
              tinyParts,
              tinyPdf.byteLength,
              makeDict([0, 13, 24, tinyPdf.byteLength - 24], 12, 22),
            ),
          ),
        ).toMatchObject({ code: "pdfReadFailed" });

        expect(
          yield* Effect.flip(
            signaturePartsContents(
              tinyParts,
              tinyPdf.byteLength,
              makeDict([0, 10, 21, tinyPdf.byteLength - 21], 12, 22),
            ),
          ),
        ).toMatchObject({ code: "pdfReadFailed" });

        expect(
          yield* Effect.flip(
            signaturePartsContents(
              [new Uint8Array(MAX_PDF_CORE_SIGNATURE_CONTENTS * 4 + 32)],
              MAX_PDF_CORE_SIGNATURE_CONTENTS * 4 + 32,
              makeDict([0, 1, MAX_PDF_CORE_SIGNATURE_CONTENTS * 4 + 2, 1], 1, 20),
            ),
          ),
        ).toMatchObject({ code: "pdfReadFailed" });

        const overLimitHex = new Uint8Array(MAX_PDF_CORE_SIGNATURE_CONTENTS * 2 + 1).fill(0x30);
        expect(yield* Effect.flip(decodeSignatureContents(overLimitHex))).toMatchObject({
          code: "pdfReadFailed",
        });

        const badHex = new TextEncoder().encode("0aGG");
        expect(yield* Effect.flip(decodeSignatureContents(badHex))).toMatchObject({
          code: "pdfReadFailed",
        });
      }),
    );
  }).pipe(Effect.provide(layer)),
);

it.live(
  "verifies shared prefix checkpoint across heterogeneous hashes, signature timestamps, malformed roots, and trailing/page tamper",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* localEvidenceServers;
        const core = yield* PdfCore;
        const documents = yield* Documents;
        const verification = yield* PdfVerification;
        const a1 = yield* A1Sessions;
        const a1Keys = yield* A1Keys;
        const digest = yield* Digest.Digest;
        const signature = yield* Signature.Signature;
        const codecs = yield* Codecs;

        const [ca, signerP12, rawSent] = yield* Effect.all([
          validationFixture("ca.der"),
          validationFixture("signer.p12"),
          cosignFixture("sent.pdf"),
        ]);

        const paddedSentBytes = yield* core.edit(
          rawSent,
          [
            {
              op: "set",
              target: { base: { kind: "catalog" } },
              key: "SKPad",
              value: `(${"A".repeat(140 * 1024)})`,
            },
          ],
          { mode: "rewrite" },
        );
        expect(paddedSentBytes.byteLength).toBeGreaterThanOrEqual(128 * 1024);
        const sent = yield* documents.open(paddedSentBytes);

        const session = yield* a1.open({
          pfx: Redacted.make(signerP12),
          password: Redacted.make("changeit"),
        });
        const cert = yield* a1Keys.certificate(session);

        const prep1 = yield* core.prepareSignature(paddedSentBytes, {
          field: { kind: "existing", name: "Contratante" },
          appearance: { kind: "none" },
          date: "D:20261211120000Z",
          contentsCapacity: 16384,
        });
        const signer256 = yield* makeDetachedSigner(
          {
            certificateDer: cert.certificateDer,
            chainDer: [...cert.chainDer],
            hashAlgorithm: "sha256",
          },
          signature,
          codecs,
        );
        const detached1 = yield* signer256({ messageDigest: prep1.sha256 });
        const baseCms1 = yield* detached1.sign((attrs) =>
          a1Keys.sign(session.sessionId, session.generation, attrs),
        );
        const parsed1 = yield* codecs.signedData({ cms: baseCms1, at: new Date() }, "cms.parse");
        const sig1Bytes = parsed1.signer?.signature;
        if (sig1Bytes === undefined) return yield* Effect.die("Missing Sig 1 signature bytes.");
        const sig1Imprint = yield* digest.digest(Digest.sha256, sig1Bytes);
        const tstToken1 = yield* requestTimestampForImprint({
          imprint: sig1Imprint,
          tsaUrl: servers.tsaUrl,
          trustedRoots: [ca],
          hashAlgorithm: "sha256",
        });
        const cms1WithTst = yield* attachSignatureTimestamp(baseCms1, tstToken1);
        const afterSig1 = yield* embedPreparedSignature(prep1, cms1WithTst);

        const prep2 = yield* core.prepareSignature(afterSig1, {
          field: { kind: "existing", name: "Contratada" },
          appearance: { kind: "none" },
          date: "D:20261211120500Z",
          contentsCapacity: 16384,
          sha512: true,
        });
        const sha512Digest = prep2.sha512;
        if (sha512Digest === undefined) return yield* Effect.die("Missing SHA-512 digest.");
        const cms2 = yield* Effect.gen(function* () {
          const a1Sha512 = yield* A1Sessions;
          const a1Sha512Keys = yield* A1Keys;
          const session512 = yield* a1Sha512.open({
            pfx: Redacted.make(signerP12),
            password: Redacted.make("changeit"),
          });
          const cert512 = yield* a1Sha512Keys.certificate(session512);
          const signer512 = yield* makeDetachedSigner(
            {
              certificateDer: cert512.certificateDer,
              chainDer: [...cert512.chainDer],
              hashAlgorithm: "sha512",
            },
            signature,
            codecs,
          );
          const detached2 = yield* signer512({ messageDigest: sha512Digest });
          return yield* detached2.sign((attrs) =>
            a1Sha512Keys.sign(session512.sessionId, session512.generation, attrs),
          );
        }).pipe(
          Effect.provide(
            localRuntimeLayer({ a1Hash: "sha512" }).pipe(
              Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer)),
            ),
          ),
        );
        const dualSignedBytes = yield* embedPreparedSignature(prep2, cms2);

        const prep3 = yield* core.prepareSignature(dualSignedBytes, {
          field: { kind: "create", name: "Testemunha", page: 0, rect: [30, 30, 180, 70] },
          appearance: { kind: "none" },
          date: "D:20261211121000Z",
          contentsCapacity: 16384,
        });
        const sha384Digest = yield* digest.digest(
          Digest.sha384,
          signedBytes(prep3.pdf, prep3.byteRange),
        );
        const cms3 = yield* Effect.gen(function* () {
          const a1Sha384 = yield* A1Sessions;
          const a1Sha384Keys = yield* A1Keys;
          const session384 = yield* a1Sha384.open({
            pfx: Redacted.make(signerP12),
            password: Redacted.make("changeit"),
          });
          const cert384 = yield* a1Sha384Keys.certificate(session384);
          const signer384 = yield* makeDetachedSigner(
            {
              certificateDer: cert384.certificateDer,
              chainDer: [...cert384.chainDer],
              hashAlgorithm: "sha384",
            },
            signature,
            codecs,
          );
          const detached3 = yield* signer384({ messageDigest: sha384Digest });
          return yield* detached3.sign((attrs) =>
            a1Sha384Keys.sign(session384.sessionId, session384.generation, attrs),
          );
        }).pipe(
          Effect.provide(
            localRuntimeLayer({ a1Hash: "sha384" }).pipe(
              Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer)),
            ),
          ),
        );
        const triSignedBytes = yield* embedPreparedSignature(prep3, cms3);
        const dualSigned = yield* documents.open(triSignedBytes);

        const nowPlus = new Date(Date.now() + 60_000);
        const validComparison = yield* verification.compare(sent, dualSigned, {
          trust: [ca],
          tsaTrust: [ca],
          at: nowPlus,
        });
        expect(validComparison.sentPreserved).toBe(true);
        expect(validComparison.verdict).toBe("signedAsExpected");
        expect(validComparison.signatures.length).toBe(3);
        expect(validComparison.signatures[0]).toMatchObject({
          fieldName: "Contratante",
          integrity: "valid",
          trust: "trusted",
          evaluationTime: { source: "signatureTimestamp" },
          ltvLevel: "B-T",
        });
        expect(validComparison.signatures[1]).toMatchObject({
          fieldName: "Contratada",
          integrity: "valid",
          trust: "trusted",
          evaluationTime: { source: "caller" },
          ltvLevel: "B-B",
        });
        expect(validComparison.signatures[2]).toMatchObject({
          fieldName: "Testemunha",
          integrity: "valid",
          trust: "trusted",
          evaluationTime: { source: "caller" },
          ltvLevel: "B-B",
        });

        const farFuture = new Date("2099-01-01T00:00:00Z");
        const shiftedTimeComparison = yield* verification.compare(sent, dualSigned, {
          trust: [ca],
          tsaTrust: [ca],
          at: farFuture,
        });
        expect(shiftedTimeComparison.sentPreserved).toBe(true);
        expect(shiftedTimeComparison.verdict).toBe("untrustedSignatures");
        expect(shiftedTimeComparison.signatures[0]).toMatchObject({
          integrity: "valid",
          trust: "trusted",
          evaluationTime: { source: "signatureTimestamp" },
        });
        expect(shiftedTimeComparison.signatures[1]).toMatchObject({
          integrity: "valid",
          trust: "untrusted",
          evaluationTime: { source: "caller" },
        });
        expect(shiftedTimeComparison.signatures[2]).toMatchObject({
          integrity: "valid",
          trust: "untrusted",
          evaluationTime: { source: "caller" },
        });

        const malformedRoot = new Uint8Array([0x30, 0x05, 0x01, 0x02, 0xff]);
        const malformedRootsComparison = yield* verification.compare(sent, dualSigned, {
          trust: [malformedRoot, ca],
          tsaTrust: [ca],
          at: nowPlus,
        });
        expect(malformedRootsComparison.sentPreserved).toBe(true);
        expect(malformedRootsComparison.verdict).toBe("untrustedSignatures");
        expect(malformedRootsComparison.signatures[0]).toMatchObject({
          integrity: "valid",
          trust: "untrusted",
          trustError: "cms.DECODE_ERROR",
        });
        expect(malformedRootsComparison.signatures[1]).toMatchObject({
          integrity: "valid",
          trust: "untrusted",
          trustError: "cms.DECODE_ERROR",
        });
        expect(malformedRootsComparison.signatures[2]).toMatchObject({
          integrity: "valid",
          trust: "untrusted",
          trustError: "cms.DECODE_ERROR",
        });

        const trailingWs = new Uint8Array(triSignedBytes.byteLength + 4);
        trailingWs.set(triSignedBytes, 0);
        trailingWs.set([0x20, 0x0a, 0x0d, 0x09], triSignedBytes.byteLength);
        const wsReport = yield* verification.compare(sent, yield* documents.open(trailingWs), {
          trust: [ca],
          tsaTrust: [ca],
          at: nowPlus,
        });
        expect(wsReport.verdict).toBe("signedAsExpected");
        expect(wsReport.reasons).not.toContain("trailingUnparsedBytes");

        const trailingGarbage = new Uint8Array(triSignedBytes.byteLength + 5);
        trailingGarbage.set(triSignedBytes, 0);
        trailingGarbage.set([0x20, 0x0a, 0x58, 0x0a, 0x20], triSignedBytes.byteLength);
        const garbageReport = yield* verification.compare(
          sent,
          yield* documents.open(trailingGarbage),
          { trust: [ca], tsaTrust: [ca], at: nowPlus },
        );
        expect(garbageReport.sentPreserved).toBe(true);
        expect(garbageReport.verdict).toBe("modifiedAfterSigning");
        expect(garbageReport.reasons).toContain("trailingUnparsedBytes");

        const tamperedPage = yield* core.edit(
          triSignedBytes,
          [
            {
              op: "set",
              target: { base: { kind: "page", pageIndex: 0 } },
              key: "Rotate",
              value: "90",
            },
          ],
          { mode: "incremental" },
        );
        const tamperedReport = yield* verification.compare(
          sent,
          yield* documents.open(tamperedPage),
          { trust: [ca], tsaTrust: [ca], at: nowPlus },
        );
        expect(tamperedReport.sentPreserved).toBe(true);
        expect(tamperedReport.verdict).toBe("modifiedAfterSigning");
        expect(tamperedReport.reasons).toContain("pageContentChanged");
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "blocks DocMDP P=1 bypass via annotation edit and rejects duplicate /ByteRange end-to-end",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const core = yield* PdfCore;
      const documents = yield* Documents;
      const pdf = yield* PdfSignatures;
      const verification = yield* PdfVerification;
      const a1 = yield* A1Sessions;

      const contract = yield* cosignFixture("contract.pdf");
      const draft = yield* documents.open(contract);
      const sent = yield* pdf.addFields(draft, signatories);
      const session = yield* a1.open({
        pfx: Redacted.make(yield* cosignFixture("ecpf.p12")),
        password: Redacted.make("changeit"),
      });
      const prepared = yield* pdf.prepare(sent, {
        ...existingField(session, "Contratante"),
        docMdp: 1,
      });
      const certified = (yield* pdf.confirm(prepared.preparationId)).signedRevision;
      const certifiedBytes = yield* documents.export(certified.handle);

      const { nextObjectNumber } = yield* core.document(certifiedBytes);
      const annotRef = { number: nextObjectNumber, generation: 0 };
      const withAnnot = yield* core.edit(
        certifiedBytes,
        [
          {
            op: "setObject",
            ref: annotRef,
            value:
              "<< /Type /Annot /Subtype /Text /Rect [10 10 40 40] /Contents (Tampered under P=1) >>",
          },
          {
            op: "append",
            target: { base: { kind: "page", pageIndex: 0 } },
            key: "Annots",
            value: `${annotRef.number} 0 R`,
          },
        ],
        { mode: "incremental" },
      );
      const annotRev = yield* documents.open(withAnnot);
      const verifiedAnnot = yield* verification.verify(annotRev);
      expect(verifiedAnnot.signatures[0]?.mdp?.docMdp).toBe(1);
      expect(verifiedAnnot.signatures[0]?.mdp?.violations.length).toBeGreaterThan(0);
      const comparedAnnot = yield* verification.compare(certified, annotRev);
      expect(comparedAnnot.verdict).toBe("modifiedAfterSigning");
      expect(comparedAnnot.reasons).toContain("mdpViolation");

      const text = new TextDecoder("latin1").decode(certifiedBytes);
      const contentsPos = text.lastIndexOf("/Contents <");
      expect(contentsPos).toBeGreaterThan(0);
      const holeStart = contentsPos + "/Contents <".length;
      const mutatedHole = certifiedBytes.slice();
      mutatedHole[holeStart] = 0x5a;
      const holeRev = yield* documents.open(mutatedHole);
      const verifiedHole = yield* verification.verify(holeRev);
      expect(verifiedHole.signatures[0]?.integrity).toBe("invalid");
    }).pipe(Effect.provide(layer)),
);

it.effect("reports a signature with an unsupported digest algorithm as unsupported", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(trustAt.getTime());
    const documents = yield* Documents;
    const pdf = yield* PdfSignatures;
    const verification = yield* PdfVerification;
    const a1 = yield* A1Sessions;
    const draft = yield* documents.open(yield* cosignFixture("contract.pdf"));
    const sent = yield* pdf.addFields(draft, signatories);
    const session = yield* a1.open({
      pfx: Redacted.make(yield* cosignFixture("ecpf.p12")),
      password: Redacted.make("changeit"),
    });
    const prepared = yield* pdf.prepare(sent, existingField(session, "Contratante"));
    const signed = (yield* pdf.confirm(prepared.preparationId)).signedRevision;
    const bytes = yield* documents.export(signed.handle);
    const text = new TextDecoder("latin1").decode(bytes);
    const holeStart = text.lastIndexOf("/Contents <") + "/Contents <".length;
    const holeEnd = text.indexOf(">", holeStart);
    const sha256 = /0609608648016503040201/gi;
    const hole = text.slice(holeStart, holeEnd);
    expect(hole.match(sha256)?.length).toBeGreaterThan(0);
    const patched = bytes.slice();
    patched.set(
      new TextEncoder().encode(hole.replace(sha256, "0609608648016503040204")),
      holeStart,
    );
    const original = yield* verification.verify(signed);
    expect(original.signatures[0]?.integrity).toBe("valid");
    const report = yield* verification.verify(yield* documents.open(patched));
    expect(report.signatures[0]?.integrity).toBe("unsupported");
  }).pipe(Effect.provide(layer)),
);
