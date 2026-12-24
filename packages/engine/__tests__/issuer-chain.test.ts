import { signingBackendTestLayer } from "./fixtures/pdf-backend.js";
import { expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as pkijs from "pkijs";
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
import { openA1RawSigner } from "../src/a1-raw.js";
import { signDetachedCms } from "../src/cades.js";
import { signIcpBrasilPdf } from "../src/icp-brasil.js";
import type { ValidationSources } from "../src/icp-brasil.js";
import { embedPreparedSignature, signedBytes } from "../src/pdf-contents.js";
import { PdfSignatures, pdfTimestampSignaturesLayer } from "../src/pdf-signatures.js";
import type { RevisionRef } from "../src/rpc.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import { Codecs } from "../src/wasm/codecs.js";
import { PdfCore } from "../src/wasm/pdf-core.js";
import { existingField } from "../../../tooling/testing/cosign.js";
import { localHttpServer } from "../../../tooling/testing/local-http.js";
import { codecsTestLayer } from "./fixtures/codecs.js";
import { timestampResponse } from "./fixtures/timestamp-response.js";

const now = new Date("2026-12-20T00:00:00.000Z");
const password = Redacted.make("changeit");
const hosts = ["inner.pki.example", "outer.pki.example", "root.pki.example"] as const;

const file = (path: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(new URL(`../../../tooling/testing/fixtures/${path}`, import.meta.url)),
      ),
  );
const fixture = (name: string) => file(`issuer-chain/${name}`);
const certificate = (name: string) =>
  Effect.map(fixture(name), (der) => pkijs.Certificate.fromBER(new Uint8Array(der)));

const publicationPoints = Effect.fn(function* (
  served: Readonly<Record<string, string>> = {},
  overrides: ReadonlyMap<string, Uint8Array> = new Map(),
  decoys: ReadonlyArray<pkijs.Certificate> = [],
) {
  yield* TestClock.setTime(now.getTime());
  const codecs = yield* Codecs;
  const { privateKey } = yield* codecs.pkcs12(yield* fixture("tsa.p12"), password);
  const signer = {
    certificate: yield* certificate("tsa.der"),
    certificateDer: yield* fixture("tsa.der"),
    privateKey: yield* Effect.promise(() =>
      crypto.subtle.importKey(
        "pkcs8",
        new Uint8Array(privateKey),
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["sign"],
      ),
    ),
  };
  const chain = [...decoys, yield* certificate("inner.der"), yield* certificate("outer.der")];
  const names = ["inner.crl", "outer.crl", "root.crl", "inner.p7c", "outer.p7c", "root.p7c"];
  const files = new Map<string, Uint8Array>(
    yield* Effect.forEach(names, (name) =>
      Effect.map(fixture(served[name] ?? name), (bytes) => [`/${name}`, bytes] as const),
    ),
  );
  const server = yield* localHttpServer(async ({ pathname, bodyBytes }) => {
    if (pathname === "/tsa")
      return {
        status: 200,
        body: await timestampResponse(bodyBytes, signer, {
          genTime: now,
          primitiveContent: true,
          chain,
        }),
      };
    const body = overrides.get(pathname) ?? files.get(pathname);
    return body === undefined ? { status: 404 } : { status: 200, body };
  });
  const fetchLocally = Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      const { pathname } = new URL(input instanceof Request ? input.url : input);
      return globalThis.fetch(`${server.baseUrl}${pathname}`, init);
    },
    globalThis.fetch,
  );
  return { fetchLocally, paths: () => server.requests.map(({ pathname }) => pathname) };
});

const runtime = Layer.merge(pdfTimestampSignaturesLayer(), pdfVerificationLayer).pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(signingBackendTestLayer),
  Layer.provideMerge(evidenceFetcherHttpLayer.pipe(Layer.provide(FetchHttpClient.layer))),
  Layer.provideMerge(networkPolicyLayer({})),
);

const signingInput = Effect.fn(function* (pfx: string) {
  const session = yield* (yield* A1Sessions).open({
    pfx: Redacted.make(yield* fixture(pfx)),
    password,
  });
  const source = yield* (yield* Documents).open(yield* file("cosign/sent.pdf"));
  return { source, input: existingField(session, "Contratante") };
});

const validateOnline = Effect.fn(function* (
  maxFetches: number,
  policy: "AD-RB" | "AD-RT" = "AD-RB",
) {
  const root = yield* fixture("root.der");
  const { source, input } = yield* signingInput("signer.p12");
  const signed =
    policy === "AD-RB"
      ? yield* signIcpBrasilPdf(source, { ...input, policy })
      : yield* signIcpBrasilPdf(source, {
          ...input,
          policy,
          timestamp: { tsaUrl: "http://inner.pki.example/tsa", trustedRoots: [root] },
        });
  const store = trustStoreLayer({
    id: "issuer-chain",
    version: "1",
    source: "fixtures",
    retrievedAt: "2026-12-20",
    anchors: [
      {
        id: "test-root",
        name: "Issuer Chain root",
        kind: "custom",
        certificate: Buffer.from(root).toString("base64"),
        sha256: createHash("sha256").update(root).digest("hex"),
        notAfter: "2036-11-20T00:00:00.000Z",
      },
    ],
  }).pipe(Layer.provide(webCryptoLayer));
  return yield* validateDocument(yield* (yield* Documents).export(signed.handle), {
    mode: "online",
    network: { hosts, maxFetches },
  }).pipe(Effect.provide(documentValidationLayer.pipe(Layer.provide(store))));
});

it.effect("walks AIA bundles that repeat the subject certificate up to the trusted root", () =>
  Effect.gen(function* () {
    const points = yield* publicationPoints();
    const report = yield* Effect.provideService(
      validateOnline(6),
      FetchHttpClient.Fetch,
      points.fetchLocally,
    );
    expect(points.paths()).toEqual([
      "/inner.p7c",
      "/outer.p7c",
      "/root.p7c",
      "/inner.crl",
      "/outer.crl",
      "/root.crl",
    ]);
    expect(report.signatures[0]?.trust.status).toBe("trusted");
    expect(report.verdict.status).toBe("valid");
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect.each([
  ["its own subject", { "inner.p7c": "signer.der" }, ["/inner.p7c"]],
  ["an unrelated certificate", { "inner.p7c": "outer.der" }, ["/inner.p7c"]],
  ["a certificate already visited", { "outer.p7c": "inner.p7c" }, ["/inner.p7c", "/outer.p7c"]],
] as const)("stops when an AIA URL returns %s", ([, served, requested]) =>
  Effect.gen(function* () {
    const points = yield* publicationPoints(served);
    const report = yield* Effect.provideService(
      validateOnline(20),
      FetchHttpClient.Fetch,
      points.fetchLocally,
    );
    expect(points.paths()).toEqual(requested);
    expect(report.verdict).toMatchObject({ status: "indeterminate" });
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect.each([
  ["inner.crl", { status: "valid", genTime: now }, "signatureTimestamp"],
  ["inner-revokes-tsa.crl", { status: "invalid" }, "validationTime"],
] as const)(
  "judges the timestamp authority with the revocation list fetched for the signer: %s",
  ([crl, signatureTimestamp, source]) =>
    Effect.gen(function* () {
      const points = yield* publicationPoints({ "inner.crl": crl });
      const report = yield* Effect.provideService(
        validateOnline(20, "AD-RT"),
        FetchHttpClient.Fetch,
        points.fetchLocally,
      );
      expect(points.paths()).toEqual([
        "/tsa",
        "/inner.p7c",
        "/outer.p7c",
        "/root.p7c",
        "/inner.crl",
        "/outer.crl",
        "/root.crl",
      ]);
      expect(report.signatures[0]).toMatchObject({
        trust: { status: "trusted" },
        revocation: { status: "good" },
        time: { signatureTimestamp, source },
      });
    }).pipe(Effect.scoped, Effect.provide(runtime)),
);

const signLongTerm = Effect.fn(function* (
  validation: Omit<ValidationSources, "trustedRoots">,
  trusted: "root" | "inner",
) {
  const root = yield* fixture("root.der");
  const points = yield* publicationPoints();
  const { source, input } = yield* signingInput("signer-with-chain.p12");
  const revision = yield* signIcpBrasilPdf(source, {
    ...input,
    policy: "AD-RV",
    timestamp: { tsaUrl: "http://inner.pki.example/tsa", trustedRoots: [root] },
    validation: { ...validation, trustedRoots: [yield* fixture(`${trusted}.der`)] },
  }).pipe(Effect.provideService(FetchHttpClient.Fetch, points.fetchLocally));
  const { signatures } = yield* (yield* PdfVerification).verify(revision, {
    trust: [root],
    tsaTrust: [root],
  });
  return { signature: signatures[0], paths: points.paths().filter((path) => path !== "/tsa") };
});

it.effect.each([
  ["each certificate's own distribution point", { hosts }, "root"],
  [
    "an explicit CRL URL for the signer only",
    { hosts, crlUrl: "http://inner.pki.example/inner.crl" },
    "root",
  ],
  ["a trust anchor that is an intermediate of the TSA chain", { hosts }, "inner"],
] as const)("collects long-term evidence from %s", ([, validation, trusted]) =>
  Effect.gen(function* () {
    const { signature, paths } = yield* signLongTerm(validation, trusted);
    expect(signature).toMatchObject({ integrity: "valid", ltvLevel: "B-LT" });
    expect([...new Set(paths)].sort()).toEqual(["/inner.crl", "/outer.crl", "/root.crl"]);
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

const authorities = Effect.fn(function* (names: ReadonlyArray<string>) {
  return trustStoreLayer({
    id: "separate-authorities",
    version: "1",
    source: "fixtures",
    retrievedAt: "2026-12-20",
    anchors: yield* Effect.forEach(names, (name) =>
      Effect.map(file(name), (root) => ({
        id: name,
        name,
        kind: "custom" as const,
        certificate: Buffer.from(root).toString("base64"),
        sha256: createHash("sha256").update(root).digest("hex"),
        notAfter: "2036-11-20T00:00:00.000Z",
      })),
    ),
  }).pipe(Layer.provide(webCryptoLayer));
});

type SeparateAuthorities = {
  readonly stamps: "signature" | "document" | "two documents";
  readonly served?: Readonly<Record<string, string>>;
  readonly signerCrl?: string;
  readonly tsaCrls?: ReadonlyArray<string>;
  readonly hosts?: readonly [string, ...string[]];
  readonly maxFetches?: number;
  readonly mode?: "offline";
  readonly omitIssuers?: true;
  readonly decoys?: ReadonlyArray<pkijs.Certificate>;
};

const withoutIssuers = Effect.fn(function* (token: Uint8Array) {
  const leaf = yield* fixture("tsa.der");
  const envelope = pkijs.ContentInfo.fromBER(new Uint8Array(token));
  const signed = new pkijs.SignedData({ schema: envelope.content });
  signed.certificates = [pkijs.Certificate.fromBER(new Uint8Array(leaf))];
  envelope.content = signed.toSchema(true);
  return new Uint8Array(envelope.toSchema().toBER(false));
});

const separateAuthorities = Effect.fn(function* (options: SeparateAuthorities) {
  const points = yield* publicationPoints(options.served, undefined, options.decoys);
  const report = yield* Effect.gen(function* () {
    const documents = yield* Documents;
    const pdf = yield* PdfSignatures;
    const root = yield* fixture("root.der");
    const session = yield* (yield* A1Sessions).open({
      pfx: Redacted.make(yield* file("tsa-revocation/signer.p12")),
      password,
    });
    const source = yield* documents.open(yield* file("cosign/sent.pdf"));
    const input = existingField(session, "Contratante");
    const timestamp = {
      tsaUrl: "http://inner.pki.example/tsa",
      trustedRoots: [root] satisfies [Uint8Array],
    };
    const stamp = Effect.fn(function* (revision: RevisionRef, omitIssuers?: true) {
      const imprint = yield* pdf.prepareDocumentTimestamp(revision);
      const token = yield* requestTimestampForImprint({
        ...timestamp,
        imprint,
        hashAlgorithm: "sha256",
      });
      return yield* pdf.addDocumentTimestamp(
        revision,
        omitIssuers === true ? yield* withoutIssuers(token) : token,
      );
    });
    const signed = yield* options.stamps === "signature"
      ? signIcpBrasilPdf(source, { ...input, policy: "AD-RT", timestamp })
      : signIcpBrasilPdf(source, { ...input, policy: "AD-RB" });
    const longTerm = yield* pdf.addValidationData(signed, {
      certificates: [yield* file("tsa-revocation/ca.der")],
      ocsp: [],
      crls: [
        yield* file(`tsa-revocation/${options.signerCrl ?? "good"}.crl`),
        ...(yield* Effect.forEach(options.tsaCrls ?? [], fixture)),
      ],
    });
    const stamped =
      options.stamps === "signature" ? longTerm : yield* stamp(longTerm, options.omitIssuers);
    const revision = options.stamps === "two documents" ? yield* stamp(stamped) : stamped;
    return yield* validateDocument(yield* documents.export(revision.handle), {
      mode: options.mode ?? "online",
      network: { hosts: options.hosts ?? hosts, maxFetches: options.maxFetches ?? 20 },
    }).pipe(
      Effect.provide(
        documentValidationLayer.pipe(
          Layer.provide(yield* authorities(["tsa-revocation/ca.der", "issuer-chain/root.der"])),
        ),
      ),
    );
  }).pipe(Effect.provideService(FetchHttpClient.Fetch, points.fetchLocally));
  return { report, paths: points.paths().filter((path) => path !== "/tsa") };
});
const tsaChain = ["/inner.crl", "/outer.crl", "/root.crl"];
const codes = ({ issues }: { readonly issues: ReadonlyArray<{ readonly code: string }> }) =>
  issues.map(({ code }) => code);

it.effect.each([
  ["lifted", "inner.crl", "valid", "signatureIntact"],
  ["still in force", "inner-holds-signer.crl", "indeterminate", "certificateOnHold"],
] as const)("asks again about an embedded hold that is %s", ([, served, status, reason]) =>
  Effect.gen(function* () {
    const points = yield* publicationPoints({ "inner.crl": served });
    const report = yield* Effect.gen(function* () {
      const { source, input } = yield* signingInput("signer-with-chain.p12");
      const signed = yield* signIcpBrasilPdf(source, { ...input, policy: "AD-RB" });
      const revision = yield* (yield* PdfSignatures).addValidationData(signed, {
        certificates: [],
        ocsp: [],
        crls: yield* Effect.forEach(["inner-holds-signer.crl", "outer.crl", "root.crl"], fixture),
      });
      return yield* validateDocument(yield* (yield* Documents).export(revision.handle), {
        mode: "online",
        network: { hosts, maxFetches: 20 },
      }).pipe(
        Effect.provide(
          documentValidationLayer.pipe(
            Layer.provide(yield* authorities(["issuer-chain/root.der"])),
          ),
        ),
      );
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, points.fetchLocally));
    expect(points.paths()).toEqual(["/inner.crl"]);
    expect(report.verdict).toMatchObject({ status, reason });
    expect(report.signatures[0]?.revocation).toMatchObject(
      status === "valid"
        ? { status: "good", origin: "fetched" }
        : { status: "revoked", reasonCode: 6, origin: "embedded" },
    );
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect("consults every authority of a signature timestamp outside the signer's chain", () =>
  Effect.gen(function* () {
    const { report, paths } = yield* separateAuthorities({ stamps: "signature" });
    expect(paths).toEqual(tsaChain);
    expect(report.signatures[0]).toMatchObject({
      time: {
        signatureTimestamp: {
          status: "valid",
          tsaRevocation: { status: "good", source: "crl", origin: "fetched", chain: "checked" },
        },
        source: "signatureTimestamp",
      },
      ltv: { level: "B-T", selfContained: false },
      legalLevel: "advanced",
    });
    expect(report.signatures[0]?.ltv.missing).toContain("tsaRevocation");
    expect(report.verdict.status).toBe("valid");
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect.each([
  ["revoked", { served: { "inner.crl": "inner-revokes-tsa.crl" } }, "invalid", "timestampInvalid"],
  [
    "notChecked",
    { hosts: ["other.pki.example"] },
    "indeterminate",
    "timestampRevocationNotChecked",
  ],
  ["notChecked", { maxFetches: 0 }, "indeterminate", "timestampRevocationNotChecked"],
  [
    "failed",
    { tsaCrls: ["root.crl"], served: { "inner.crl": "root.crl" } },
    "indeterminate",
    "timestampRevocationNotChecked",
  ],
] as const)(
  "judges a standalone signature without a timestamp whose authority is %s: %o",
  ([, options, status, code]) =>
    Effect.gen(function* () {
      const { report } = yield* separateAuthorities({ stamps: "signature", ...options });
      expect(report.signatures[0]).toMatchObject({
        time: { signatureTimestamp: { status }, source: "validationTime" },
        ltv: { level: "B-B" },
        verdict: { status: "validWithWarnings", indication: "TOTAL-PASSED" },
      });
      expect(report.signatures[0]?.legalLevel).toBeUndefined();
      expect(codes(report.signatures[0] ?? { issues: [] })).toContain(code);
    }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect("spends one budget on the signer and the timestamp authorities", () =>
  Effect.gen(function* () {
    const { report, paths } = yield* separateAuthorities({ stamps: "signature", maxFetches: 2 });
    expect(paths).toEqual(["/inner.crl", "/outer.crl"]);
    expect(report.signatures[0]?.time.signatureTimestamp).toMatchObject({
      status: "indeterminate",
      tsaRevocation: { status: "good", chain: "partial" },
    });
    expect(codes(report.signatures[0] ?? { issues: [] })).toContain(
      "timestampRevocationNotChecked",
    );
    expect(codes(report.signatures[0] ?? { issues: [] })).not.toContain("revocationFetchFailed");
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect("leaves a revoked signer indeterminate when its timestamp cannot be proven", () =>
  Effect.gen(function* () {
    const { report } = yield* separateAuthorities({
      stamps: "signature",
      signerCrl: "signer-key-compromise",
      hosts: ["other.pki.example"],
    });
    expect(report.verdict).toMatchObject({
      indication: "INDETERMINATE",
      subIndication: "REVOKED_NO_POE",
    });
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect("carries the authority's trust and revocation into the document timestamp row", () =>
  Effect.gen(function* () {
    const { report, paths } = yield* separateAuthorities({ stamps: "document" });
    expect(paths).toEqual(tsaChain);
    expect(report.signatures[0]).toMatchObject({
      time: { source: "documentTimestamp" },
      ltv: { level: "B-LTA" },
    });
    expect(report.signatures[1]).toMatchObject({
      verdict: { status: "valid", reason: "documentTimestampValid" },
      trust: { status: "trusted", anchor: "issuer-chain/root.der" },
      revocation: { status: "good", origin: "fetched", chain: "checked" },
    });
    expect(report.verdict.status).toBe("valid");
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect("drops a document timestamp whose authority is revoked online", () =>
  Effect.gen(function* () {
    const { report } = yield* separateAuthorities({
      stamps: "document",
      served: { "inner.crl": "inner-revokes-tsa.crl" },
    });
    expect(report.signatures[0]).toMatchObject({
      time: { source: "validationTime" },
      ltv: { level: "B-B" },
    });
    expect(report.signatures[1]).toMatchObject({
      verdict: { indication: "INDETERMINATE", subIndication: "REVOKED_NO_POE" },
      trust: { status: "trusted" },
      revocation: { status: "revoked", origin: "fetched", reasonCode: 1 },
    });
    expect(report.verdict).toMatchObject({
      status: "validWithWarnings",
      reason: "documentTimestampInvalid",
    });
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect("exempts only the last document timestamp from embedded authority evidence", () =>
  Effect.gen(function* () {
    const levels = yield* Effect.forEach([[], ["inner.crl", "outer.crl", "root.crl"]], (tsaCrls) =>
      Effect.map(
        separateAuthorities({ stamps: "two documents", tsaCrls }),
        ({ report }) => report.signatures[0]?.ltv.level,
      ).pipe(Effect.scoped),
    );
    expect(levels).toEqual(["B-T", "B-LTA"]);
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

const tsaIssuers = ["/inner.p7c", "/outer.p7c", "/root.p7c"];

it.effect("fetches the issuers a timestamp token omits within the shared budget", () =>
  Effect.gen(function* () {
    const { report, paths } = yield* separateAuthorities({ stamps: "document", omitIssuers: true });
    expect(paths).toEqual([...tsaIssuers, ...tsaChain]);
    expect(report.signatures[0]).toMatchObject({
      time: { source: "documentTimestamp" },
      ltv: { selfContained: false },
      profileEvidence: { verifiedLevel: "B-T" },
    });
    expect(report.signatures[1]?.trust.status).toBe("trusted");
    expect(report.verdict.status).toBe("valid");
    expect(codes(report)).not.toContain("modifiedAfterSigning");
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect("uses the issuers found in another timestamp of the document", () =>
  Effect.gen(function* () {
    const { report, paths } = yield* separateAuthorities({
      stamps: "two documents",
      omitIssuers: true,
      tsaCrls: ["inner.crl", "outer.crl", "root.crl"],
    });
    expect(paths).toEqual([]);
    expect(report.signatures[0]).toMatchObject({
      ltv: { level: "B-LTA", selfContained: true },
      legalLevel: "advanced",
    });
    expect(report.verdict.status).toBe("valid");
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect("reports a timestamp chain that cannot be built as untrusted, not as broken", () =>
  Effect.gen(function* () {
    const { report } = yield* separateAuthorities({
      stamps: "document",
      omitIssuers: true,
      mode: "offline",
    });
    expect(report.signatures[0]).toMatchObject({
      time: { source: "validationTime" },
      modifications: { status: "permitted" },
      ltv: { level: "B-B", selfContained: false },
      profileEvidence: { missing: expect.arrayContaining(["tsaRevocation"]) },
    });
    expect(report.signatures[0]?.legalLevel).toBeUndefined();
    expect(report.signatures[1]).toMatchObject({
      integrity: { status: "intact" },
      trust: { status: "untrusted" },
      verdict: {
        indication: "INDETERMINATE",
        subIndication: "NO_CERTIFICATE_CHAIN_FOUND",
        reason: "chainUntrusted",
      },
    });
    expect(report.verdict).toMatchObject({
      status: "validWithWarnings",
      reason: "timestampUntrusted",
    });
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect("does not call an exhausted budget a network failure", () =>
  Effect.gen(function* () {
    const { report, paths } = yield* separateAuthorities({
      stamps: "two documents",
      maxFetches: 1,
    });
    expect(paths).toEqual(["/inner.crl"]);
    const issues = report.signatures.flatMap(codes);
    expect(issues).toContain("revocationNotChecked");
    expect(issues).not.toContain("revocationFetchFailed");
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

const secondAuthority = Effect.gen(function* () {
  const certificateDer = yield* file("validation/tsa.der");
  const { privateKey } = yield* (yield* Codecs).pkcs12(yield* file("validation/tsa.p12"), password);
  const signer = {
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
  };
  return yield* localHttpServer(async ({ bodyBytes }) => ({
    status: 200,
    body: await timestampResponse(bodyBytes, signer, {
      genTime: new Date(now.getTime() - 60_000),
      primitiveContent: true,
    }),
  }));
});

it.effect.each([
  ["both tokens", "both", "valid", tsaChain],
  ["only the unverifiable one", "unverifiable", "indeterminate", []],
] as const)(
  "judges a signature that carries %s from its authorities",
  ([, tokens, status, requested]) =>
    Effect.gen(function* () {
      const points = yield* publicationPoints();
      const second = yield* secondAuthority;
      const fetchLocally = Object.assign(
        (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
          new URL(input instanceof Request ? input.url : input).pathname === "/second"
            ? globalThis.fetch(second.baseUrl, init)
            : points.fetchLocally(input, init),
        globalThis.fetch,
      );
      const report = yield* Effect.gen(function* () {
        const prepared = yield* (yield* PdfCore).prepareSignature(yield* file("cosign/sent.pdf"), {
          field: { kind: "existing", name: "Contratante" },
          appearance: { kind: "none" },
          date: "D:20261220000000Z",
          contentsCapacity: 24576,
        });
        const cms = yield* signDetachedCms(signedBytes(prepared.pdf, prepared.byteRange), {
          signer: yield* openA1RawSigner({
            pfx: yield* file("tsa-revocation/signer.p12"),
            password,
          }),
          policy: "AD-RT",
          timestamp: {
            tsaUrl: "http://inner.pki.example/tsa",
            trustedRoots: [yield* fixture("root.der")],
          },
        });
        const envelope = pkijs.ContentInfo.fromBER(new Uint8Array(cms));
        const signed = new pkijs.SignedData({ schema: envelope.content });
        const [signer] = signed.signerInfos;
        if (signer?.unsignedAttrs === undefined)
          return yield* Effect.die("The fixture signature has no timestamp.");
        const token = yield* requestTimestampForImprint({
          tsaUrl: "http://inner.pki.example/second",
          trustedRoots: [yield* file("validation/ca.der")],
          imprint: new Uint8Array(
            createHash("sha256").update(signer.signature.valueBlock.valueHexView).digest(),
          ),
          hashAlgorithm: "sha256",
        });
        signer.unsignedAttrs.attributes = [
          ...(tokens === "both" ? signer.unsignedAttrs.attributes : []),
          new pkijs.Attribute({
            type: "1.2.840.113549.1.9.16.2.14",
            values: [pkijs.ContentInfo.fromBER(new Uint8Array(token)).toSchema()],
          }),
        ];
        envelope.content = signed.toSchema(true);
        const documents = yield* Documents;
        const revision = yield* (yield* PdfSignatures).addValidationData(
          yield* documents.open(
            yield* embedPreparedSignature(
              prepared,
              new Uint8Array(envelope.toSchema().toBER(false)),
            ),
          ),
          { certificates: [], ocsp: [], crls: [yield* file("tsa-revocation/good.crl")] },
        );
        return yield* validateDocument(yield* documents.export(revision.handle), {
          mode: "online",
          network: { hosts, maxFetches: 20 },
        }).pipe(
          Effect.provide(
            documentValidationLayer.pipe(
              Layer.provide(
                yield* authorities([
                  "tsa-revocation/ca.der",
                  "issuer-chain/root.der",
                  "validation/ca.der",
                ]),
              ),
            ),
          ),
        );
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchLocally));
      expect(points.paths().filter((path) => path !== "/tsa")).toEqual(requested);
      expect(report.signatures[0]?.time.signatureTimestamp?.status).toBe(status);
      expect(report.signatures[0]?.legalLevel).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(runtime)),
);

const homonym = Effect.fn(function* (issuerName: string, identified = false) {
  const [inner, issuer] = [yield* certificate("inner.der"), yield* certificate(issuerName)];
  return yield* Effect.promise(async () => {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const twin = new pkijs.Certificate();
    twin.version = 2;
    twin.serialNumber = inner.serialNumber;
    twin.subject = inner.subject;
    twin.issuer = issuer.subject;
    twin.notBefore = inner.notBefore;
    twin.notAfter = inner.notAfter;
    twin.extensions = (inner.extensions ?? []).filter(({ critical }) => critical || identified);
    await twin.subjectPublicKeyInfo.importKey(keys.publicKey);
    await twin.sign(keys.privateKey, "SHA-256");
    return twin;
  });
});

it.effect("judges a timestamp authority on the chain that verified, not on a decoy before it", () =>
  Effect.gen(function* () {
    const { report, paths } = yield* separateAuthorities({
      stamps: "signature",
      decoys: [yield* homonym("root.der", true)],
    });
    expect(paths).toEqual(tsaChain);
    expect(report.signatures[0]?.time).toMatchObject({
      signatureTimestamp: {
        status: "valid",
        tsaRevocation: { status: "good", chain: "checked" },
      },
      source: "signatureTimestamp",
    });
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect("follows every fetched certificate that carries the issuer's name", () =>
  Effect.gen(function* () {
    const twin = yield* homonym("signer.der");
    const bundle = new pkijs.SignedData({
      version: 1,
      encapContentInfo: new pkijs.EncapsulatedContentInfo({ eContentType: pkijs.ContentInfo.DATA }),
      certificates: [twin, yield* certificate("inner.der")],
    });
    const envelope = new pkijs.ContentInfo({
      contentType: pkijs.ContentInfo.SIGNED_DATA,
      content: bundle.toSchema(true),
    });
    const points = yield* publicationPoints(
      {},
      new Map([["/inner.p7c", new Uint8Array(envelope.toSchema().toBER(false))]]),
    );
    const report = yield* Effect.provideService(
      validateOnline(20),
      FetchHttpClient.Fetch,
      points.fetchLocally,
    );
    expect(points.paths().slice(0, 3)).toEqual(["/inner.p7c", "/outer.p7c", "/root.p7c"]);
    expect(report.signatures[0]?.trust.status).toBe("trusted");
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);

it.effect("looks for issuers when the embedded chain does not verify", () =>
  Effect.gen(function* () {
    const points = yield* publicationPoints();
    const twin = new Uint8Array((yield* homonym("root.der")).toSchema(true).toBER(false));
    const signer = yield* openA1RawSigner({ pfx: yield* fixture("signer.p12"), password });
    const prepared = yield* (yield* PdfCore).prepareSignature(yield* file("cosign/sent.pdf"), {
      field: { kind: "existing", name: "Contratante" },
      appearance: { kind: "none" },
      date: "D:20261220000000Z",
      contentsCapacity: 16384,
    });
    const cms = yield* signDetachedCms(signedBytes(prepared.pdf, prepared.byteRange), {
      signer: { ...signer, chainDer: [twin] },
    });
    const report = yield* validateDocument(yield* embedPreparedSignature(prepared, cms), {
      mode: "online",
      network: { hosts, maxFetches: 20 },
    }).pipe(
      Effect.provide(
        documentValidationLayer.pipe(Layer.provide(yield* authorities(["issuer-chain/root.der"]))),
      ),
      Effect.provideService(FetchHttpClient.Fetch, points.fetchLocally),
    );
    expect(points.paths()).toEqual([
      "/inner.p7c",
      "/outer.p7c",
      "/root.p7c",
      "/inner.crl",
      "/outer.crl",
      "/root.crl",
    ]);
    expect(report.signatures[0]).toMatchObject({
      trust: { status: "trusted" },
      revocation: { status: "good", chain: "checked" },
    });
    expect(report.verdict.status).toBe("valid");
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);
