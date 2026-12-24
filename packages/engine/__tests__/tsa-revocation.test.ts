import { signingBackendTestLayer } from "./fixtures/pdf-backend.js";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import { openA1RawSigner } from "../src/a1-raw.js";
import { signDetachedCms, verifyDetachedCms } from "../src/cades.js";
import {
  documentValidationLayer,
  trustStoreLayer,
  validateDocument,
} from "../src/document-validation.js";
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
import { signIcpBrasilPdf } from "../src/icp-brasil.js";
import { PdfSignatures, pdfTimestampSignaturesLayer } from "../src/pdf-signatures.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import type { PdfVerifyOptions, RevisionRef } from "../src/rpc.js";
import { embedPreparedSignature, signedBytes } from "../src/pdf-contents.js";
import { Codecs } from "../src/wasm/codecs.js";
import { PdfCore } from "../src/wasm/pdf-core.js";
import { existingField } from "../../../tooling/testing/cosign.js";
import { localHttpServer } from "../../../tooling/testing/local-http.js";
import { codecsTestLayer } from "./fixtures/codecs.js";
import { timestampResponse } from "./fixtures/timestamp-response.js";
import type { TimestampSigner } from "./fixtures/timestamp-response.js";

const permutations = <A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
  items.length < 2
    ? [items]
    : items.flatMap((item, index) =>
        permutations(items.toSpliced(index, 1)).map((rest) => [item, ...rest]),
      );

const genTime = new Date("2026-12-01T00:00:00.000Z");
const beforeRevocation = new Date("2026-12-03T00:00:00.000Z");
const afterRevocation = new Date("2026-12-07T00:00:00.000Z");
const afterSigning = new Date("2026-12-05T00:00:00.000Z");
const validatedAt = new Date("2026-12-20T00:00:00.000Z");
const password = Redacted.make("changeit");

const file = (path: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(new URL(`../../../tooling/testing/fixtures/${path}`, import.meta.url)),
      ),
  );
const fixture = (name: string) => file(`tsa-revocation/${name}`);

const evidence = evidenceFetcherHttpLayer.pipe(
  Layer.provide([FetchHttpClient.layer, networkPolicyLayer({ allowPrivateHosts: true })]),
);
const runtime = Layer.merge(pdfTimestampSignaturesLayer(), pdfVerificationLayer).pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(signingBackendTestLayer),
  Layer.provideMerge(evidence),
);

const authority = Effect.fn(function* (name: "tsa" | "other-tsa" | "signer") {
  const certificateDer = yield* fixture(`${name}.der`);
  const { privateKey } = yield* (yield* Codecs).pkcs12(yield* fixture(`${name}.p12`), password);
  return {
    certificate: pkijs.Certificate.fromBER(new Uint8Array(certificateDer)),
    certificateDer,
    privateKey: yield* Effect.promise(() =>
      crypto.subtle.importKey(
        "pkcs8",
        new Uint8Array(privateKey),
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["sign"],
      ),
    ),
  } satisfies TimestampSigner;
});

const timestampServer = Effect.gen(function* () {
  const signers = { tsa: yield* authority("tsa"), "other-tsa": yield* authority("other-tsa") };
  const state = { genTime };
  const server = yield* localHttpServer(async ({ pathname, bodyBytes }) => ({
    status: 200,
    headers: { "content-type": "application/timestamp-reply" },
    body: await timestampResponse(
      bodyBytes,
      pathname === "/tsa" ? signers.tsa : signers["other-tsa"],
      { genTime: state.genTime, primitiveContent: true },
    ),
  }));
  const ca = yield* fixture("ca.der");
  return {
    ca,
    at: (time: Date) =>
      Effect.suspend(() => {
        state.genTime = time;
        return TestClock.setTime(time.getTime());
      }),
    options: (name: "tsa" | "other-tsa") => ({
      tsaUrl: `${server.baseUrl}/${name}`,
      trustedRoots: [ca] satisfies [Uint8Array],
    }),
  };
});
type Servers = Effect.Success<typeof timestampServer>;

const sign = Effect.fn(function* (
  servers: Servers,
  policy: "AD-RB" | "AD-RT",
  docMdp?: 1,
  revision?: RevisionRef,
  pfx = "tsa-revocation/signer.p12",
  time = genTime,
) {
  yield* servers.at(time);
  const session = yield* (yield* A1Sessions).open({
    pfx: Redacted.make(yield* file(pfx)),
    password,
  });
  const source = revision ?? (yield* (yield* Documents).open(yield* file("cosign/sent.pdf")));
  const input = {
    ...existingField(session, "Contratante"),
    ...(docMdp === undefined ? {} : { docMdp }),
  };
  return policy === "AD-RB"
    ? yield* signIcpBrasilPdf(source, { ...input, policy })
    : yield* signIcpBrasilPdf(source, { ...input, policy, timestamp: servers.options("tsa") });
});

const stamp = Effect.fn(function* (
  servers: Servers,
  revision: RevisionRef,
  name: "tsa" | "other-tsa",
  time: Date,
) {
  yield* servers.at(time);
  const pdf = yield* PdfSignatures;
  const imprint = yield* pdf.prepareDocumentTimestamp(revision);
  const token = yield* requestTimestampForImprint({
    ...servers.options(name),
    imprint,
    hashAlgorithm: "sha256",
  });
  return yield* pdf.addDocumentTimestamp(revision, token);
});

const revocationList = (name: string) =>
  name === "unsigned"
    ? Effect.map(fixture("good.crl"), (crl) =>
        crl.map((byte, index) => (index === crl.length - 1 ? byte ^ 1 : byte)),
      )
    : fixture(`${name}.crl`);

const withCrls = Effect.fn(function* (revision: RevisionRef, crls: ReadonlyArray<string>) {
  return yield* (yield* PdfSignatures).addValidationData(revision, {
    certificates: [yield* fixture("ca.der")],
    ocsp: [],
    crls: yield* Effect.forEach(crls, revocationList),
  });
});
const withCrl = (revision: RevisionRef, crl: string | undefined) =>
  crl === undefined ? Effect.succeed(revision) : withCrls(revision, [crl]);

const validate = Effect.fn(function* (
  servers: Servers,
  revision: RevisionRef,
  tsaRevocation?: PdfVerifyOptions["tsaRevocation"],
) {
  yield* TestClock.setTime(validatedAt.getTime());
  const expiredRoot = yield* file("expired-signer/ca.der");
  const otherRoot = yield* file("issuer-chain/root.der");
  const store = trustStoreLayer({
    id: "tsa-revocation",
    version: "1",
    source: "fixtures",
    retrievedAt: "2026-12-20",
    anchors: [
      { id: "test-root", root: servers.ca },
      { id: "expired-signer", root: expiredRoot },
      { id: "issuer-chain", root: otherRoot },
    ].map(({ id, root }) => ({
      id,
      name: id,
      kind: "custom",
      certificate: Buffer.from(root).toString("base64"),
      sha256: createHash("sha256").update(root).digest("hex"),
      notAfter: "2036-11-20T00:00:00.000Z",
    })),
  }).pipe(Layer.provide(webCryptoLayer));
  const verification = yield* PdfVerification;
  const { signatures } = yield* verification.verify(revision, {
    trust: [servers.ca],
    tsaTrust: [servers.ca],
    ...(tsaRevocation === undefined ? {} : { tsaRevocation }),
  });
  const report = yield* validateDocument(yield* (yield* Documents).export(revision.handle), {
    mode: "offline",
  }).pipe(Effect.provide(documentValidationLayer.pipe(Layer.provide(store))));
  return { signatures, report };
});

const codes = ({ issues }: { readonly issues: ReadonlyArray<{ readonly code: string }> }) =>
  issues.map(({ code }) => code);

const standing = [
  "good",
  "after-unspecified",
  "after-affiliation-changed",
  "after-superseded",
  "after-cessation",
];
const inconclusive = [
  [undefined, "tsaRevocationNotChecked", "notChecked"],
  ["unsigned", "tsaRevocationUnknown", "failed"],
] as const;
const revoked = [
  "before-superseded",
  "after-key-compromise",
  "after-no-reason",
  "after-key-compromise-expired",
];

describe("signature timestamps", () => {
  it.effect.each(standing)("keeps the proof of time with TSA evidence %s", (crl) =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      const revision = yield* withCrl(yield* sign(servers, "AD-RT"), crl);
      const { signatures, report } = yield* validate(servers, revision);
      expect(signatures[0]).toMatchObject({
        integrity: "valid",
        timestampEvidence: { kind: "verified", genTime },
        evaluationTime: { at: genTime, source: "signatureTimestamp" },
      });
      expect(report.signatures[0]?.time).toMatchObject({
        signatureTimestamp: { status: "valid", genTime },
        bestSignatureTime: genTime,
        source: "signatureTimestamp",
      });
      expect(report.signatures[0]?.time.signatureTimestamp?.tsaRevocation).toMatchObject({
        status: "good",
        source: "crl",
        origin: "embedded",
        chain: "checked",
        ...(crl === "good" ? {} : { revokedAt: afterSigning }),
      });
      expect(report.verdict.status).toBe("valid");
      expect(report.signatures[0]?.ltv).toMatchObject({ level: "B-LT", selfContained: true });
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect.each(revoked)("drops the proof of time with TSA evidence %s", (crl) =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      const revision = yield* withCrl(yield* sign(servers, "AD-RT"), crl);
      const { signatures, report } = yield* validate(servers, revision);
      expect(signatures[0]).toMatchObject({
        integrity: "valid",
        timestampEvidence: { kind: "unverified", reason: "tsaRevoked" },
        evaluationTime: { at: validatedAt, source: "clock" },
        ltvLevel: "B-B",
      });
      expect(report.signatures[0]?.time).toMatchObject({
        claimed: genTime,
        signatureTimestamp: {
          status: "invalid",
          genTime,
          tsaRevocation: { status: "revoked", origin: "embedded" },
        },
        bestSignatureTime: validatedAt,
        source: "validationTime",
      });
      expect(codes(report.signatures[0] ?? { issues: [] })).toContain("timestampInvalid");
      expect(report.verdict.status).not.toBe("valid");
      expect(report.signatures[0]?.legalLevel).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect.each(inconclusive)(
    "keeps a standalone signature valid but uses no proof of time with TSA evidence %s",
    ([crl, reason, status]) =>
      Effect.gen(function* () {
        const servers = yield* timestampServer;
        const revision = yield* withCrl(yield* sign(servers, "AD-RT"), crl);
        const { signatures, report } = yield* validate(servers, revision);
        expect(signatures[0]).toMatchObject({
          integrity: "valid",
          timestampEvidence: { kind: "unverified", reason, genTime },
          evaluationTime: { at: validatedAt, source: "clock" },
          ltvLevel: "B-B",
        });
        expect(report.signatures[0]).toMatchObject({
          time: {
            signatureTimestamp: { status: "indeterminate", genTime, tsaRevocation: { status } },
            bestSignatureTime: validatedAt,
            source: "validationTime",
          },
          ltv: { level: "B-B", selfContained: false },
          profileEvidence: { verifiedLevel: "B-B", complete: false },
        });
        expect(report.signatures[0]?.ltv.missing).toContain("tsaRevocation");
        expect(report.signatures[0]?.legalLevel).toBeUndefined();
        expect(codes(report.signatures[0] ?? { issues: [] })).toContain(
          "timestampRevocationNotChecked",
        );
      }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect.each([
    ["after-key-compromise", beforeRevocation, "other-tsa", genTime, "signatureTimestamp"],
    ["after-key-compromise", afterRevocation, "other-tsa", afterRevocation, "documentTimestamp"],
    ["after-key-compromise", beforeRevocation, "tsa", validatedAt, "clock"],
    ["after-no-reason", beforeRevocation, "other-tsa", beforeRevocation, "documentTimestamp"],
  ] as const)(
    "judges a timestamp revoked %s with an archive timestamp from %s by %s",
    ([crl, time, name, evaluatedAt, evaluatedBy]) =>
      Effect.gen(function* () {
        const servers = yield* timestampServer;
        const evaluationTime = { at: evaluatedAt, source: evaluatedBy };
        const longTerm = yield* withCrl(yield* sign(servers, "AD-RT"), crl);
        const { signatures } = yield* validate(
          servers,
          yield* stamp(servers, longTerm, name, time),
        );
        expect(signatures[0]).toMatchObject({ integrity: "valid", evaluationTime });
      }).pipe(Effect.scoped, Effect.provide(runtime)),
  );
});

describe("document timestamps", () => {
  it.effect.each(standing)("keeps the proof of time with TSA evidence %s", (crl) =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      const signed = yield* sign(servers, "AD-RB");
      const revision = yield* stamp(servers, yield* withCrl(signed, crl), "tsa", genTime);
      const { signatures, report } = yield* validate(servers, revision);
      expect(signatures[0]).toMatchObject({
        evaluationTime: { at: genTime, source: "documentTimestamp" },
      });
      expect(signatures[1]).toMatchObject({
        integrity: "valid",
        trust: "trusted",
        timestampEvidence: { kind: "verified", genTime },
        revocation: { kind: "verified", source: "crl", result: { status: "good" } },
      });
      expect(report.signatures[1]).toMatchObject({
        verdict: { status: "valid", reason: "documentTimestampValid" },
        trust: { status: "trusted", anchor: "test-root" },
        revocation: { status: "good", source: "crl", origin: "embedded", chain: "checked" },
      });
      expect(report.signatures[1]?.chain).toHaveLength(2);
      expect(report.verdict.status).toBe("valid");
      expect(codes(report)).not.toContain("documentTimestampInvalid");
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect.each(inconclusive)(
    "keeps the row indeterminate and uses no proof of time with TSA evidence %s",
    ([crl, reason, status]) =>
      Effect.gen(function* () {
        const servers = yield* timestampServer;
        const signed = yield* sign(servers, "AD-RB", 1);
        const revision = yield* stamp(servers, yield* withCrl(signed, crl), "tsa", genTime);
        const { signatures, report } = yield* validate(servers, revision);
        expect(signatures[0]).toMatchObject({
          evaluationTime: { at: validatedAt, source: "clock" },
          ltvLevel: "B-B",
          mdp: { docMdp: 1, violations: [] },
        });
        expect(signatures[1]).toMatchObject({
          integrity: "valid",
          trust: "trusted",
          timestampEvidence: { kind: "unverified", reason, genTime },
          evaluationTime: { at: validatedAt, source: "clock" },
        });
        expect(report.signatures[1]).toMatchObject({
          verdict: {
            status: "indeterminate",
            subIndication: "TRY_LATER",
            reason: "revocationNotChecked",
          },
          trust: { status: "trusted" },
          revocation: { status },
        });
        expect(codes(report)).toContain("timestampRevocationNotChecked");
        expect(codes(report)).not.toContain("documentTimestampInvalid");
        expect(report.signatures[0]?.time.documentTimestamp).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect("does not prove a signer was revoked when signing from a later timestamp", () =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      const signed = yield* withCrl(yield* sign(servers, "AD-RB"), "signer-key-compromise");
      const revision = yield* stamp(servers, signed, "other-tsa", afterRevocation);
      const { report } = yield* validate(servers, revision);
      expect(report.signatures[0]).toMatchObject({
        time: { bestSignatureTime: afterRevocation, source: "documentTimestamp" },
        revocation: { status: "revoked", revokedAt: afterSigning },
      });
      expect(report.verdict).toEqual({
        status: "indeterminate",
        indication: "INDETERMINATE",
        subIndication: "REVOKED_NO_POE",
        reason: "revokedNoProof",
      });
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect.each([
    ["after", { status: "indeterminate", subIndication: "OUT_OF_BOUNDS_NO_POE" }],
    ["before", { status: "invalid", subIndication: "EXPIRED" }],
  ] as const)(
    "judges an expired signer with a later timestamp added %s signing",
    ([order, verdict]) =>
      Effect.gen(function* () {
        const servers = yield* timestampServer;
        const add = (revision: RevisionRef) =>
          stamp(servers, revision, "other-tsa", afterRevocation);
        const signWith = (revision?: RevisionRef) =>
          sign(servers, "AD-RB", undefined, revision, "expired-signer/signer.p12");
        const revision =
          order === "after"
            ? yield* add(yield* withCrl(yield* signWith(), "good"))
            : yield* withCrl(
                yield* signWith(
                  yield* add(yield* (yield* Documents).open(yield* file("cosign/sent.pdf"))),
                ),
                "good",
              );
        const { report } = yield* validate(servers, revision);
        expect(report.verdict).toMatchObject(verdict);
      }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect("fails a signature that covers a timestamp newer than the signer revocation", () =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      const source = yield* (yield* Documents).open(yield* file("cosign/sent.pdf"));
      const stamped = yield* stamp(servers, source, "other-tsa", afterRevocation);
      const signed = yield* sign(servers, "AD-RB", undefined, stamped);
      const { report } = yield* validate(servers, yield* withCrl(signed, "signer-key-compromise"));
      expect(report.verdict).toEqual({
        status: "invalid",
        indication: "TOTAL-FAILED",
        subIndication: "REVOKED",
        reason: "revoked",
      });
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect.each(revoked)("drops the proof of time with TSA evidence %s", (crl) =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      const signed = yield* sign(servers, "AD-RB", 1);
      const revision = yield* stamp(servers, yield* withCrl(signed, crl), "tsa", genTime);
      const { signatures, report } = yield* validate(servers, revision);
      expect(signatures[0]).toMatchObject({
        evaluationTime: { at: validatedAt, source: "clock" },
        ltvLevel: "B-B",
        mdp: { docMdp: 1, violations: [] },
      });
      expect(signatures[1]).toMatchObject({
        integrity: "valid",
        trust: "trusted",
        timestampEvidence: { kind: "unverified", reason: "tsaRevoked" },
        evaluationTime: { at: validatedAt, source: "clock" },
        revocation: { kind: "verified", source: "crl", result: { status: "revoked" } },
      });
      expect(report.signatures[1]?.verdict).toEqual({
        status: "indeterminate",
        indication: "INDETERMINATE",
        subIndication: "REVOKED_NO_POE",
        reason: "revokedNoProof",
      });
      expect(codes(report)).toContain("documentTimestampInvalid");
      expect(codes(report)).not.toContain("modifiedAfterSigning");
      expect(report.verdict.status).not.toBe("valid");
      const comparison = yield* (yield* PdfVerification).compare(signed, revision, {
        trust: [servers.ca],
        tsaTrust: [servers.ca],
      });
      expect(comparison.verdict).toBe("untrustedSignatures");
      expect(comparison.reasons).toContain("revokedSignature");
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );
});

const withEmbeddedCrl = (cms: Uint8Array, ...crls: ReadonlyArray<Uint8Array>) => {
  const envelope = pkijs.ContentInfo.fromBER(new Uint8Array(cms));
  const signed = new pkijs.SignedData({ schema: envelope.content });
  signed.crls = crls.map((crl) => pkijs.CertificateRevocationList.fromBER(new Uint8Array(crl)));
  envelope.content = signed.toSchema(true);
  return new Uint8Array(envelope.toSchema().toBER(false));
};

const reservedSignature = Effect.fn(function* (contentsCapacity: number) {
  const prepared = yield* (yield* PdfCore).prepareSignature(yield* file("cosign/sent.pdf"), {
    field: { kind: "existing", name: "Contratante" },
    appearance: { kind: "none" },
    date: "D:20261201000000Z",
    contentsCapacity,
  });
  return { prepared, content: signedBytes(prepared.pdf, prepared.byteRange) };
});

it.effect("claims no long-term level without a document security store", () =>
  Effect.gen(function* () {
    const servers = yield* timestampServer;
    yield* servers.at(genTime);
    const { prepared, content } = yield* reservedSignature(16384);
    const cms = yield* signDetachedCms(content, {
      signer: yield* openA1RawSigner({ pfx: yield* fixture("signer.p12"), password }),
    });
    const crl = yield* fixture("good.crl");
    const pdf = yield* embedPreparedSignature(prepared, withEmbeddedCrl(cms, crl));
    const revision = yield* stamp(
      servers,
      yield* (yield* Documents).open(pdf),
      "tsa",
      beforeRevocation,
    );
    const { signatures, report } = yield* validate(servers, revision, { crls: [crl] });
    expect(signatures[0]).toMatchObject({
      integrity: "valid",
      trust: "trusted",
      revocation: { kind: "verified", result: { status: "good" } },
      ltvLevel: "B-T",
    });
    expect(report.signatures[0]?.ltv.level).toBe("B-T");
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

const withoutProofOfTime = {
  time: { bestSignatureTime: validatedAt, source: "validationTime" },
};

it.effect.each([
  ["after-key-compromise", "revokedNoProof"],
  ["after-no-reason", "revokedNoProof"],
  ["good", "documentTimestampValid"],
] as const)(
  "judges a document timestamp with the %s list carried in the signature's CMS",
  ([crl, reason]) =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      yield* servers.at(genTime);
      const { prepared, content } = yield* reservedSignature(16384);
      const cms = yield* signDetachedCms(content, {
        signer: yield* openA1RawSigner({ pfx: yield* fixture("signer.p12"), password }),
        policy: "AD-RB",
      });
      const pdf = yield* embedPreparedSignature(
        prepared,
        withEmbeddedCrl(cms, yield* fixture(`${crl}.crl`)),
      );
      const signed = yield* withCrl(yield* (yield* Documents).open(pdf), "good");
      const { report } = yield* validate(
        servers,
        yield* stamp(servers, signed, "tsa", afterRevocation),
      );
      expect(report.signatures[1]?.verdict.reason).toBe(reason);
      expect(report.signatures[0]).toMatchObject(
        crl === "good"
          ? { ltv: { level: "B-LTA", selfContained: true } }
          : { ltv: { level: "B-B", selfContained: false }, ...withoutProofOfTime },
      );
      expect(report.signatures[0]?.legalLevel).toBe(crl === "good" ? "advanced" : undefined);
    }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect.each([
  ["before the revocation", genTime, beforeRevocation, "documentTimestampValid"],
  ["at the revocation", afterSigning, afterSigning, "revokedNoProof"],
  ["after the revocation", afterRevocation, beforeRevocation, "revokedNoProof"],
] as const)(
  "lets an archive timestamp keep a compromised authority's token only when issued %s",
  ([, inner, outer, reason]) =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      const signed = yield* withCrl(yield* sign(servers, "AD-RB"), "after-key-compromise");
      const archived = yield* stamp(
        servers,
        yield* stamp(servers, signed, "tsa", inner),
        "other-tsa",
        outer,
      );
      const { report } = yield* validate(servers, archived);
      expect(report.signatures[1]?.verdict.reason).toBe(reason);
      expect(report.signatures[2]?.verdict.reason).toBe("documentTimestampValid");
      expect(report.signatures[0]?.time.bestSignatureTime).toEqual(
        reason === "revokedNoProof" ? outer : inner,
      );
      expect(report.signatures[0]?.legalLevel).toBe(
        reason === "revokedNoProof" ? undefined : "advanced",
      );
    }).pipe(Effect.scoped, Effect.provide(runtime)),
);

const stampWithCrls = Effect.fn(function* (
  servers: Servers,
  revision: RevisionRef,
  time: Date,
  crls: ReadonlyArray<string>,
) {
  yield* servers.at(time);
  const pdf = yield* PdfSignatures;
  const token = yield* requestTimestampForImprint({
    ...servers.options("other-tsa"),
    imprint: yield* pdf.prepareDocumentTimestamp(revision),
    hashAlgorithm: "sha256",
  });
  return yield* pdf.addDocumentTimestamp(
    revision,
    withEmbeddedCrl(token, ...(yield* Effect.forEach(crls, revocationList))),
  );
});

describe("conflicting revocation evidence", () => {
  const onHold = {
    status: "indeterminate",
    indication: "INDETERMINATE",
    subIndication: "TRY_LATER",
    reason: "certificateOnHold",
  };
  const revokedVerdict = {
    status: "invalid",
    indication: "TOTAL-FAILED",
    subIndication: "REVOKED",
    reason: "revoked",
  };
  const noProof = {
    status: "indeterminate",
    indication: "INDETERMINATE",
    subIndication: "REVOKED_NO_POE",
    reason: "revokedNoProof",
  };
  const passed = { status: "valid", indication: "TOTAL-PASSED", reason: "signatureIntact" };
  const signAfterTimestamp = Effect.fn(function* (servers: Servers, crls: ReadonlyArray<string>) {
    const source = yield* (yield* Documents).open(yield* file("cosign/sent.pdf"));
    const stamped = yield* stampWithCrls(servers, source, afterRevocation, crls);
    return yield* sign(servers, "AD-RB", undefined, stamped);
  });

  it.effect.each([
    [["signer-key-compromise-expired"], revokedVerdict, afterSigning],
    [["clear", "signer-key-compromise-expired"], revokedVerdict, afterSigning],
    [["clear", "signer-hold"], onHold, afterSigning],
    [["clear", "signer-hold", "release"], passed, undefined],
    [["signer-hold", "release", "signer-key-compromise"], revokedVerdict, afterSigning],
    [["signer-key-compromise", "signer-later-key-compromise"], noProof, afterSigning],
    [["clear", "signer-key-compromise", "signer-later-key-compromise"], noProof, afterSigning],
  ] as const)("judges a signer alike in every order of %s", ([crls, verdict, revokedAt]) =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      const signed = yield* signAfterTimestamp(servers, []);
      for (const order of permutations<string>(crls)) {
        const { report } = yield* validate(servers, yield* withCrls(signed, order));
        expect(report.verdict, order.join()).toEqual(verdict);
        expect(report.signatures[1]?.revocation.revokedAt, order.join()).toEqual(revokedAt);
        expect(report.signatures[1]?.legalLevel, order.join()).toBe(
          verdict === passed ? "advanced" : undefined,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect.each([
    ["signer-key-compromise-expired", revokedVerdict],
    ["signer-hold", onHold],
    ["good", passed],
  ] as const)("lets no older list in a timestamp clear %s", ([crl, verdict]) =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      const signed = yield* signAfterTimestamp(servers, ["clear"]);
      const { report } = yield* validate(servers, yield* withCrls(signed, [crl]));
      expect(report.verdict).toEqual(verdict);
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect("accepts a signature proven to predate the hold of its signer", () =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      const signed = yield* sign(servers, "AD-RT");
      const { report } = yield* validate(servers, yield* withCrls(signed, ["signer-hold"]));
      expect(report.verdict).toMatchObject({
        status: "validWithWarnings",
        reason: "revokedAfterSigning",
      });
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect("does not let a later permanent revocation explain an earlier hold", () =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      const signed = yield* sign(
        servers,
        "AD-RT",
        undefined,
        undefined,
        undefined,
        afterRevocation,
      );
      for (const order of permutations(["signer-hold", "signer-later-key-compromise"])) {
        const { report } = yield* validate(servers, yield* withCrls(signed, order));
        expect(report.verdict, order.join()).toEqual(noProof);
        expect(report.signatures[0]?.legalLevel).toBeUndefined();
      }
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect.each([
    [["clear", "hold"], genTime, "certificateOnHold", "timestampRevocationNotChecked"],
    [["hold", "release"], genTime, "documentTimestampValid", undefined],
    [
      ["after-superseded", "later-superseded"],
      afterRevocation,
      "revokedNoProof",
      "documentTimestampInvalid",
    ],
    [["later-superseded", "release"], afterRevocation, "documentTimestampValid", undefined],
  ] as const)("judges a timestamp authority alike in every order of %s", ([crls, time, ...codes]) =>
    Effect.gen(function* () {
      const [reason, documentIssue] = codes;
      const servers = yield* timestampServer;
      const signed = yield* sign(servers, "AD-RB");
      for (const order of permutations<string>(crls)) {
        const stamped = yield* stamp(servers, yield* withCrls(signed, order), "tsa", time);
        const { report } = yield* validate(servers, stamped);
        expect(report.signatures[1]?.verdict.reason, order.join()).toBe(reason);
        expect(report.issues.map(({ code }) => code)).toEqual(
          documentIssue === undefined ? [] : [documentIssue],
        );
        expect(report.signatures[0]?.time.source).toBe(
          documentIssue === undefined ? "documentTimestamp" : "validationTime",
        );
        expect(report.signatures[0]?.legalLevel).toBe(
          documentIssue === undefined ? "advanced" : undefined,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );
});

describe("archive coverage", () => {
  const unrelated = ["../issuer-chain/root"];
  it.effect.each([
    ["the DSS before the archive", ["good"], [[]], "B-LTA"],
    ["the token of the only archive", [], [["good"]], "B-LT"],
    ["the token of the last archive", [], [[], ["good"]], "B-LT"],
    ["the token of an earlier archive", [], [["good"], []], "B-LTA"],
  ] as const)("reads the evidence in %s", ([, dss, archives, level]) =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      const signed = yield* withCrls(yield* sign(servers, "AD-RT"), [...unrelated, ...dss]);
      const archived = yield* Effect.reduce(
        archives,
        () => signed,
        (revision, crls) => stampWithCrls(servers, revision, afterRevocation, crls),
      );
      const { signatures, report } = yield* validate(servers, archived);
      expect(signatures[0]?.ltvLevel).toBe(level);
      expect(report.verdict.status).toBe("valid");
      expect(report.signatures[0]).toMatchObject({
        ltv: { level, selfContained: true },
        profileEvidence: { observedLevel: "B-LTA", verifiedLevel: level },
        legalLevel: "advanced",
      });
      expect(report.signatures[0]?.ltv.missing).toEqual(
        level === "B-LTA" ? [] : ["archiveTimestamp"],
      );
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );
});

describe("signatures in sequence", () => {
  const after = (milliseconds: number) => new Date(beforeRevocation.getTime() + milliseconds);
  const aroundRevocation = (seconds: number) => new Date(afterSigning.getTime() + seconds * 1_000);
  it.effect.each([
    [after(0), after(0), "good", "signatureIntact"],
    [after(60_000), after(0), "good", "signatureIntact"],
    [after(61_000), after(0), "good", "timestampOrderContradictory"],
    [afterRevocation, beforeRevocation, "good", "timestampOrderContradictory"],
    [afterRevocation, new Date("2026-12-08T00:00:00.000Z"), "signer-key-compromise", "revoked"],
    [genTime, new Date("2026-12-08T00:00:00.000Z"), "signer-key-compromise", "revokedNoProof"],
    [aroundRevocation(30), aroundRevocation(-30), "signer-key-compromise", "revokedNoProof"],
    [aroundRevocation(30), aroundRevocation(-31), "signer-key-compromise", "revoked"],
  ] as const)(
    "bounds a signature of %s with the earlier one of %s by its %s evidence",
    ([firstTime, secondTime, crl, reason]) =>
      Effect.gen(function* () {
        const servers = yield* timestampServer;
        const add = Effect.fn(function* (
          revision: RevisionRef,
          field: string,
          pfx: string,
          tsa: "tsa" | "other-tsa",
          time: Date,
        ) {
          yield* servers.at(time);
          const session = yield* (yield* A1Sessions).open({
            pfx: Redacted.make(yield* file(pfx)),
            password,
          });
          return yield* signIcpBrasilPdf(revision, {
            ...existingField(session, field),
            policy: "AD-RT",
            timestamp: servers.options(tsa),
          });
        });
        const source = yield* (yield* Documents).open(yield* file("cosign/sent.pdf"));
        const first = yield* add(
          source,
          "Contratante",
          "issuer-chain/signer-with-chain.p12",
          "tsa",
          firstTime,
        );
        const second = yield* add(
          first,
          "Contratada",
          "tsa-revocation/signer.p12",
          "other-tsa",
          secondTime,
        );
        const issuers = ["inner", "outer", "root"].map((name) => `../issuer-chain/${name}`);
        const { report } = yield* validate(servers, yield* withCrls(second, [crl, ...issuers]));
        const [prior, later] = report.signatures;
        expect(later?.verdict.reason).toBe(reason);
        expect(report.verdict.reason).toBe(reason);
        expect(prior?.verdict.reason).toBe("signatureIntact");
        expect([prior?.legalLevel, later?.legalLevel]).toEqual(
          reason === "signatureIntact" ? ["advanced", "advanced"] : [undefined, undefined],
        );
      }).pipe(Effect.scoped, Effect.provide(runtime)),
  );
});

const signWithContentTimestamp = Effect.fn(function* (
  servers: Servers,
  content: Uint8Array,
  contentTime: Date,
  stamped = content,
) {
  yield* servers.at(genTime);
  const cms = yield* signDetachedCms(content, {
    signer: yield* openA1RawSigner({ pfx: yield* fixture("signer.p12"), password }),
    policy: "AD-RB",
  });
  const envelope = pkijs.ContentInfo.fromBER(new Uint8Array(cms));
  const signed = new pkijs.SignedData({ schema: envelope.content });
  const [signer] = signed.signerInfos;
  const signedAttributes = signer?.signedAttrs;
  if (signer === undefined || signedAttributes === undefined)
    return yield* Effect.die("The fixture signature has no signed attributes.");
  const attribute = Effect.fn(function* (
    type: string,
    time: Date,
    bytes: Uint8Array,
    name: "tsa" | "other-tsa",
  ) {
    yield* servers.at(time);
    const token = yield* requestTimestampForImprint({
      ...servers.options(name),
      imprint: new Uint8Array(createHash("sha256").update(bytes).digest()),
      hashAlgorithm: "sha256",
    });
    return new pkijs.Attribute({
      type,
      values: [pkijs.ContentInfo.fromBER(new Uint8Array(token)).toSchema()],
    });
  });
  signedAttributes.attributes.push(
    yield* attribute("1.2.840.113549.1.9.16.2.20", contentTime, stamped, "other-tsa"),
  );
  const encoded = new Uint8Array(signedAttributes.toSchema().toBER(false));
  encoded[0] = 0x31;
  const { privateKey } = yield* authority("signer");
  const value = yield* Effect.promise(() =>
    crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, privateKey, encoded),
  );
  signer.signature = new asn1js.OctetString({ valueHex: value });
  signer.unsignedAttrs = new pkijs.SignedAndUnsignedAttributes({
    type: 1,
    attributes: [
      yield* attribute("1.2.840.113549.1.9.16.2.14", genTime, new Uint8Array(value), "tsa"),
    ],
  });
  envelope.content = signed.toSchema(true);
  return new Uint8Array(envelope.toSchema().toBER(false));
});
const beforeSigning = new Date("2026-11-30T00:00:00.000Z");

describe("content timestamps", () => {
  const validateContent = Effect.fn(function* (time: Date, crl: string, stamped?: Uint8Array) {
    const servers = yield* timestampServer;
    const { prepared, content } = yield* reservedSignature(24576);
    const cms = yield* signWithContentTimestamp(servers, content, time, stamped);
    const pdf = yield* embedPreparedSignature(prepared, cms);
    const revision = yield* withCrl(yield* (yield* Documents).open(pdf), crl);
    return yield* validate(servers, revision);
  });

  it.effect("keeps a signature whose content timestamp precedes its signature timestamp", () =>
    Effect.gen(function* () {
      const { signatures, report } = yield* validateContent(beforeSigning, "good");
      expect(signatures[0]).toMatchObject({
        contentTimestampEvidence: { kind: "verified", genTime: beforeSigning },
        timestampEvidence: { kind: "verified", genTime },
        createdAfter: beforeSigning,
      });
      expect(report.verdict.status).toBe("valid");
      expect(report.signatures[0]).toMatchObject({
        time: {
          contentTimestamp: { status: "valid", genTime: beforeSigning },
          bestSignatureTime: genTime,
          source: "signatureTimestamp",
        },
        ltv: { level: "B-LT", selfContained: true },
        legalLevel: "advanced",
      });
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect.each([
    [
      "good",
      {
        status: "indeterminate",
        indication: "INDETERMINATE",
        subIndication: "TIMESTAMP_ORDER_FAILURE",
        reason: "timestampOrderContradictory",
      },
    ],
    [
      "signer-key-compromise",
      {
        status: "invalid",
        indication: "TOTAL-FAILED",
        subIndication: "REVOKED",
        reason: "revoked",
      },
    ],
  ] as const)(
    "uses a content timestamp newer than the signature timestamp with %s signer evidence",
    ([crl, verdict]) =>
      Effect.gen(function* () {
        const { signatures, report } = yield* validateContent(afterRevocation, crl);
        expect(signatures[0]).toMatchObject({
          integrity: "valid",
          timestampEvidence: { kind: "unverified", reason: "timestampOrder", genTime },
          evaluationTime: { source: "clock" },
          ltvLevel: "B-B",
        });
        expect(report.verdict).toEqual(verdict);
        expect(report.signatures[0]).toMatchObject({
          ...withoutProofOfTime,
          ltv: { level: "B-B", selfContained: false },
        });
        expect(report.signatures[0]?.legalLevel).toBeUndefined();
        expect(codes(report.signatures[0] ?? { issues: [] })).not.toContain(
          "timestampRevocationNotChecked",
        );
      }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect("warns about a content timestamp issued over other bytes", () =>
    Effect.gen(function* () {
      const { signatures, report } = yield* validateContent(
        beforeSigning,
        "good",
        new Uint8Array([1]),
      );
      expect(signatures[0]).toMatchObject({
        contentTimestampEvidence: { kind: "unverified", reason: "invalidToken" },
        timestampEvidence: { kind: "verified", genTime },
      });
      expect(signatures[0]?.createdAfter).toBeUndefined();
      expect(report.verdict).toMatchObject({
        status: "validWithWarnings",
        reason: "contentTimestampNotVerified",
      });
      expect(report.signatures[0]?.legalLevel).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );
});

describe("detached CMS timestamps", () => {
  const content = new TextEncoder().encode("detached content");

  it.effect.each([
    [beforeSigning, { kind: "verified", genTime }, genTime],
    [afterRevocation, { kind: "unverified", reason: "timestampOrder", genTime }, validatedAt],
  ] as const)(
    "bounds the signature with a content timestamp from %s",
    ([time, timestampEvidence, evaluatedAt]) =>
      Effect.gen(function* () {
        const servers = yield* timestampServer;
        const cms = yield* signWithContentTimestamp(servers, content, time);
        yield* TestClock.setTime(validatedAt.getTime());
        const result = yield* verifyDetachedCms(content, cms, {
          trustedRoots: [servers.ca],
          tsaRevocation: { crls: [yield* fixture("good.crl")] },
        });
        expect(result).toMatchObject({
          valid: true,
          timestampEvidence,
          contentTimestampEvidence: { kind: "verified", genTime: time },
          createdAfter: time,
          evaluatedAt,
        });
        expect("path" in result.timestampEvidence).toBe(timestampEvidence.kind === "verified");
      }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  const verify = Effect.fn(function* (crl: string | undefined, from: "cms" | "option" = "cms") {
    const servers = yield* timestampServer;
    yield* servers.at(genTime);
    const signer = yield* openA1RawSigner({ pfx: yield* fixture("signer.p12"), password });
    const cms = yield* signDetachedCms(content, {
      signer,
      policy: "AD-RT",
      timestamp: servers.options("tsa"),
    });
    yield* TestClock.setTime(validatedAt.getTime());
    if (crl === undefined || from === "option") {
      return yield* verifyDetachedCms(content, cms, {
        trustedRoots: [servers.ca],
        ...(crl === undefined ? {} : { tsaRevocation: { crls: [yield* revocationList(crl)] } }),
      });
    }
    const bytes = withEmbeddedCrl(cms, yield* revocationList(crl));
    return yield* verifyDetachedCms(content, bytes, { trustedRoots: [servers.ca] });
  });

  it.effect.each(standing)("keeps the proof of time with TSA evidence %s", (crl) =>
    Effect.gen(function* () {
      expect(yield* verify(crl)).toMatchObject({
        valid: true,
        chainValid: true,
        evaluatedAt: genTime,
        timestampEvidence: { kind: "verified", genTime },
      });
      expect(yield* verify(crl, "option")).toMatchObject({
        evaluatedAt: genTime,
        timestampEvidence: { kind: "verified", genTime },
      });
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect.each(inconclusive)("uses no proof of time with TSA evidence %s", ([crl, reason]) =>
    Effect.gen(function* () {
      expect(yield* verify(crl)).toMatchObject({
        valid: true,
        evaluatedAt: validatedAt,
        timestampEvidence: { kind: "unverified", reason, genTime },
      });
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect.each(revoked)("drops the proof of time with TSA evidence %s", (crl) =>
    Effect.gen(function* () {
      expect(yield* verify(crl)).toMatchObject({
        valid: true,
        evaluatedAt: validatedAt,
        timestampEvidence: { kind: "unverified", reason: "tsaRevoked" },
      });
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect("reports the earliest of two later revocations in every order", () =>
    Effect.gen(function* () {
      const servers = yield* timestampServer;
      yield* servers.at(genTime);
      const cms = yield* signDetachedCms(content, {
        signer: yield* openA1RawSigner({ pfx: yield* fixture("signer.p12"), password }),
        policy: "AD-RT",
        timestamp: servers.options("tsa"),
      });
      yield* TestClock.setTime(validatedAt.getTime());
      for (const order of permutations([
        "signer-hold",
        "signer-key-compromise",
        "signer-later-key-compromise",
      ])) {
        const crls = yield* Effect.forEach(order, revocationList);
        const result = yield* verifyDetachedCms(content, withEmbeddedCrl(cms, ...crls), {
          trustedRoots: [servers.ca],
        });
        expect(result.laterRevocation, order.join()).toEqual({
          status: "revoked",
          at: afterSigning,
          reason: 1,
        });
      }
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );

  it.effect.each([
    ["good", undefined],
    ["signer-key-compromise", { at: afterSigning, reason: 1 }],
  ] as const)("reports a signer revoked after the proven time with %s evidence", ([crl, later]) =>
    Effect.gen(function* () {
      const result = yield* verify(crl);
      expect(result).toMatchObject({
        valid: true,
        chainValid: true,
        evaluatedAt: genTime,
        revocationStatus: later === undefined ? "checked" : "not_checked",
      });
      expect(result.laterRevocation).toEqual(
        later === undefined ? undefined : { status: "revoked", ...later },
      );
    }).pipe(Effect.scoped, Effect.provide(runtime)),
  );
});
