import { signingBackendTestLayer } from "./fixtures/pdf-backend.js";
import { expect, it } from "@effect/vitest";
import { Duration, Effect, Fiber, Layer, MutableRef, Redacted, Schedule, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  pdfEngineLayer,
  webCryptoLayer,
} from "../src/engine.js";
import {
  EvidenceFetcher,
  evidenceFetcherHttpLayer,
  networkPolicyLayer,
  requestOcsp,
  requestTimestampForImprint,
} from "../src/evidence-fetcher.js";
import { PdfSignatures, pdfTimestampSignaturesLayer } from "../src/pdf-signatures.js";
import {
  DocumentValidation,
  documentValidationLayer,
  encodeValidationReport,
  trustStoreLayer,
  validateDocument,
  ValidationOptionsSchema,
} from "../src/document-validation.js";
import type { ValidationOptions } from "../src/document-validation.js";
import { existingField } from "../../../tooling/testing/cosign.js";
import {
  localEvidenceServers,
  validationFixture,
} from "../../../tooling/testing/evidence-servers.js";
import { localHttpServer } from "../../../tooling/testing/local-http.js";
import type { LocalRequest, LocalResponse } from "../../../tooling/testing/local-http.js";
import { renewedAuthorities } from "../../../tooling/testing/renewed-authorities.js";
import { codecsTestLayer } from "./fixtures/codecs.js";
import { codecsLayer } from "../src/wasm/codecs.js";
import { PdfCoreError, PdfCoreErrorCodeValue } from "../src/wasm/config.js";

const run = promisify(execFile);

const runtime = pdfTimestampSignaturesLayer().pipe(
  Layer.provideMerge(
    evidenceFetcherHttpLayer.pipe(
      Layer.provide([FetchHttpClient.layer, networkPolicyLayer({ allowPrivateHosts: true })]),
    ),
  ),
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(signingBackendTestLayer),
);

const pki = Effect.fn(function* (
  parent?: { readonly config: string },
  authority = "127.0.0.1",
  caIssuers?: string,
) {
  const answers = new Set<Promise<LocalResponse>>();
  const dir = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-online-"))),
    (path) =>
      Effect.promise(async () => {
        await Promise.allSettled(answers);
        await rm(path, { force: true, recursive: true });
      }),
  );
  const state = {
    ocspDelayMillis: 0,
    crlDelayMillis: 0,
    crlOnly: false,
    badOcsp: false,
    unknownOcsp: false,
    ocspDays: 1,
    ocspGate: Promise.resolve(),
  };
  const file = (name: string) => join(dir, name);
  const sequence = MutableRef.make(0);
  const answer = async (request: LocalRequest): Promise<LocalResponse> => {
    if (request.method === "GET" && request.pathname === "/crl") {
      await new Promise((resolve) => setTimeout(resolve, state.crlDelayMillis));
      await run("openssl", ["ca", "-config", file("ca.cnf"), "-gencrl", "-out", file("crl.pem")], {
        cwd: dir,
      });
      await run("openssl", [
        "crl",
        "-in",
        file("crl.pem"),
        "-outform",
        "DER",
        "-out",
        file("crl.der"),
      ]);
      return {
        status: 200,
        headers: { "content-type": "application/pkix-crl" },
        body: await readFile(file("crl.der")),
      };
    }
    if (request.method === "POST" && request.pathname === "/ocsp" && !state.crlOnly) {
      await new Promise((resolve) => setTimeout(resolve, state.ocspDelayMillis));
      await state.ocspGate;
      const requestNumber = MutableRef.incrementAndGet(sequence);
      const query = file(`ocsp-${requestNumber}.der`);
      const reply = file(`ocsp-${requestNumber}-reply.der`);
      await writeFile(query, request.bodyBytes);
      await run(
        "openssl",
        [
          "ocsp",
          "-index",
          state.unknownOcsp ? "unknown.txt" : "index.txt",
          "-CA",
          "ca.pem",
          "-rsigner",
          "ca.pem",
          "-rkey",
          "ca.key",
          "-reqin",
          query,
          "-respout",
          reply,
          "-resp_no_certs",
          "-ndays",
          String(state.ocspDays),
        ],
        { cwd: dir },
      );
      const response = await readFile(reply);
      if (state.badOcsp)
        response[response.length - 16] = response.readUInt8(response.length - 16) ^ 1;
      return {
        status: 200,
        headers: { "content-type": "application/ocsp-response" },
        body: response,
      };
    }
    return { status: 404 };
  };
  const server = yield* localHttpServer((request) => {
    const pending = answer(request);
    answers.add(pending);
    return pending;
  });
  const base = server.baseUrl.replace("127.0.0.1", authority);
  yield* Effect.promise(async () => {
    await run(
      "openssl",
      [
        "req",
        ...(parent === undefined ? ["-x509", "-days", "30"] : ["-new"]),
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-sha256",
        "-subj",
        parent === undefined ? "/CN=Online Test CA" : "/CN=Intermediate",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign,digitalSignature",
        "-keyout",
        "ca.key",
        "-out",
        parent === undefined ? "ca.pem" : "ca.csr",
      ],
      { cwd: dir },
    );
    if (parent !== undefined) {
      await run(
        "openssl",
        [
          "ca",
          "-config",
          parent.config,
          "-batch",
          "-notext",
          "-extensions",
          "intermediate",
          "-in",
          "ca.csr",
          "-out",
          "ca.pem",
        ],
        { cwd: dir },
      );
    }
    await writeFile(file("index.txt"), "");
    await writeFile(file("unknown.txt"), "");
    await writeFile(file("serial"), "1000\n");
    await writeFile(file("crlnumber"), "1000\n");
    await writeFile(
      file("ca.cnf"),
      [
        "[ca]",
        "default_ca=local",
        "[local]",
        `database=${file("index.txt")}`,
        `new_certs_dir=${dir}`,
        `certificate=${file("ca.pem")}`,
        `private_key=${file("ca.key")}`,
        `serial=${file("serial")}`,
        `crlnumber=${file("crlnumber")}`,
        "default_md=sha256",
        "default_days=30",
        "default_crl_days=1",
        "policy=policy",
        "x509_extensions=leaf",
        "[policy]",
        "commonName=supplied",
        "[intermediate]",
        "basicConstraints=critical,CA:TRUE",
        "keyUsage=critical,keyCertSign,cRLSign,digitalSignature",
        `authorityInfoAccess=OCSP;URI:${base}/ocsp`,
        "[leaf]",
        "basicConstraints=critical,CA:FALSE",
        "keyUsage=critical,digitalSignature,nonRepudiation",
        "subjectAltName=otherName:2.16.76.1.3.1;UTF8:0101199012345678909",
        `authorityInfoAccess=OCSP;URI:${base}/ocsp${caIssuers === undefined ? "" : `,caIssuers;URI:${caIssuers}`}`,
        `crlDistributionPoints=URI:${base}/crl`,
        "",
      ].join("\n"),
    );
    await run(
      "openssl",
      [
        "req",
        "-new",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        "/CN=Online Test Signer:12345678909",
        "-keyout",
        "signer.key",
        "-out",
        "signer.csr",
      ],
      { cwd: dir },
    );
    await run(
      "openssl",
      [
        "ca",
        "-config",
        file("ca.cnf"),
        "-batch",
        "-notext",
        "-in",
        "signer.csr",
        "-out",
        "signer.pem",
      ],
      { cwd: dir },
    );
    await run(
      "openssl",
      [
        "pkcs12",
        "-export",
        "-inkey",
        "signer.key",
        "-in",
        "signer.pem",
        ...(caIssuers === undefined ? ["-certfile", "ca.pem"] : []),
        "-passout",
        "pass:changeit",
        "-out",
        "signer.p12",
      ],
      { cwd: dir },
    );
    await run("openssl", ["x509", "-in", "ca.pem", "-outform", "DER", "-out", "ca.der"], {
      cwd: dir,
    });
  });
  const ca = new Uint8Array(yield* Effect.promise(() => readFile(file("ca.der"))));
  const p12 = new Uint8Array(yield* Effect.promise(() => readFile(file("signer.p12"))));
  yield* Effect.promise(() =>
    run("openssl", ["x509", "-in", "signer.pem", "-outform", "DER", "-out", "signer.der"], {
      cwd: dir,
    }),
  );
  const signer = new Uint8Array(yield* Effect.promise(() => readFile(file("signer.der"))));
  const revoke = Effect.promise(() =>
    run(
      "openssl",
      [
        "ca",
        "-config",
        file("ca.cnf"),
        "-revoke",
        file("signer.pem"),
        "-crl_reason",
        "keyCompromise",
      ],
      { cwd: dir },
    ),
  );
  return {
    config: file("ca.cnf"),
    ca,
    p12,
    signer,
    ocspUrl: `${base}/ocsp`,
    revoke,
    state,
    requests: server.requests,
  };
});

const signedRevision = (
  p12: Uint8Array<ArrayBuffer>,
  timestamp?: { readonly tsaUrl: string; readonly trustedRoots: readonly [Uint8Array] },
) =>
  Effect.gen(function* () {
    const a1 = yield* A1Sessions;
    const documents = yield* Documents;
    const pdf = yield* PdfSignatures;
    const source = yield* documents.open(
      new Uint8Array(
        yield* Effect.promise(() =>
          readFile(new URL("../../../tooling/testing/fixtures/cosign/sent.pdf", import.meta.url)),
        ),
      ),
    );
    const session = yield* a1.open({
      pfx: Redacted.make(p12),
      password: Redacted.make("changeit"),
    });
    const options = existingField(session, "Contratante");
    const prepared = yield* pdf.prepare(
      source,
      timestamp === undefined ? options : { ...options, policy: "AD-RT", timestamp },
    );
    return (yield* pdf.confirm(prepared.preparationId)).signedRevision;
  });

const signed = (p12: Uint8Array<ArrayBuffer>) =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    return yield* documents.export((yield* signedRevision(p12)).handle);
  });

const anchored = (...roots: ReadonlyArray<Uint8Array>) =>
  trustStoreLayer({
    id: "online",
    version: "1",
    source: "test",
    retrievedAt: "2026-12-08",
    anchors: roots.map((root, index) => ({
      id: `online-${index}`,
      name: `Online Test Root ${index}`,
      kind: "custom",
      certificate: Buffer.from(root).toString("base64"),
      sha256: createHash("sha256").update(root).digest("hex"),
      notAfter: "2036-01-01T00:00:00.000Z",
    })),
  }).pipe(Layer.provide(webCryptoLayer));

const validation = (ca: Uint8Array) => documentValidationLayer.pipe(Layer.provide(anchored(ca)));

const online = {
  mode: "online",
  network: { hosts: ["127.0.0.1"], timeout: Duration.seconds(5) },
} satisfies ValidationOptions;

it.live("rejects evidence redirects before contacting the target", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const target = yield* localHttpServer(async () => ({ status: 200, body: "redirected" }));
      const source = yield* localHttpServer(async ({ pathname }) => ({
        status: Number(pathname.slice(1)),
        headers: { location: target.baseUrl },
      }));
      const fetcher = yield* EvidenceFetcher;
      const statuses = [301, 302, 303, 307, 308];
      for (const status of statuses) {
        const url = new URL(String(status), source.baseUrl).href;
        expect(yield* Effect.flip(fetcher.crl(url))).toMatchObject({ code: "status", status });
        expect(yield* Effect.flip(fetcher.ocsp(url, new Uint8Array([1])))).toMatchObject({
          code: "status",
          status,
        });
      }
      expect(source.requests).toHaveLength(statuses.length * 2);
      expect(target.requests).toHaveLength(0);
    }).pipe(Effect.provide(runtime)),
  ),
);

it.live(
  "compares canonical URL hosts without accepting credentials or implicit loopback aliases",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const accepts = Schema.is(ValidationOptionsSchema);
        expect(accepts({ mode: "online", network: {} })).toBe(false);
        for (const pattern of ["", "LoCaLhOsT", "localhost:80", "::1", "[::1]", "a@localhost"]) {
          expect(accepts({ mode: "online", network: { hosts: [pattern] } })).toBe(false);
        }
        for (const authority of ["LoCaLhOsT", "name:pass@localhost", "[::1]"]) {
          const fixture = yield* pki(undefined, authority);
          const pdf = yield* signed(fixture.p12);
          const check = (host: string) =>
            validateDocument(pdf, { mode: "online", network: { hosts: [host] } }).pipe(
              Effect.provide(validation(fixture.ca)),
            );
          expect((yield* check("127.0.0.1")).signatures[0]?.revocation.status).toBe("notChecked");
          expect(fixture.requests).toHaveLength(0);
          const signature = (yield* check("localhost")).signatures[0];
          if (authority === "LoCaLhOsT") {
            expect(signature?.revocation.status).toBe("good");
            expect(fixture.requests.map(({ pathname }) => pathname)).toEqual(["/ocsp"]);
          } else {
            expect(signature?.revocation.status).toBe("notChecked");
            expect(signature?.issues.map(({ code }) => code)).not.toContain(
              "revocationFetchFailed",
            );
            expect(fixture.requests).toHaveLength(0);
          }
        }
      }).pipe(Effect.provide(runtime)),
    ),
);

it.live("fetches revocation only in online mode and reports good, then revoked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* pki();
      const pdf = yield* signed(fixture.p12);
      const check = (options: ValidationOptions) =>
        validateDocument(pdf, options).pipe(Effect.provide(validation(fixture.ca)));

      const offline = yield* check({ mode: "offline" });
      expect(fixture.requests).toHaveLength(0);
      expect(offline.signatures[0]?.revocation.status).toBe("notChecked");
      expect(offline.verdict).toMatchObject({
        status: "indeterminate",
        subIndication: "TRY_LATER",
      });

      const accepts = Schema.is(ValidationOptionsSchema);
      expect(accepts({ mode: "online" })).toBe(false);
      expect(accepts({ mode: "online", network: { hosts: [] } })).toBe(false);
      const blocked = yield* check({ mode: "online", network: { hosts: ["example.org"] } });
      expect(blocked.signatures[0]?.revocation.status).toBe("notChecked");
      expect(fixture.requests).toHaveLength(0);

      const good = yield* check(online);
      expect(good.signatures[0]?.signer?.name).toBe("Online Test Signer");
      expect(yield* encodeValidationReport(good)).not.toContain("12345678909");
      expect(good.signatures[0]?.signer?.document).toEqual({
        kind: "cpf",
        masked: "***.456.789-**",
      });
      expect(good.signatures[0]?.time).toMatchObject({
        source: "validationTime",
        bestSignatureTime: good.validatedAt,
      });
      expect(good.signatures[0]?.revocation).toMatchObject({
        status: "good",
        source: "ocsp",
        origin: "fetched",
      });
      expect(good.signatures[0]?.trust.status).toBe("trusted");
      expect(["valid", "validWithWarnings"]).toContain(good.verdict.status);
      expect(fixture.requests.map(({ pathname }) => pathname)).toEqual(["/ocsp"]);

      const none = yield* check({ mode: "online", network: { ...online.network, maxFetches: 0 } });
      expect(none.signatures[0]?.revocation.status).toBe("notChecked");
      expect(fixture.requests).toHaveLength(1);

      fixture.state.crlOnly = true;
      const viaCrl = yield* check(online);
      expect(viaCrl.signatures[0]?.revocation).toMatchObject({ status: "good", source: "crl" });

      yield* fixture.revoke;
      fixture.state.crlOnly = false;
      const revoked = yield* check(online);
      expect(revoked.signatures[0]?.revocation.status).toBe("revoked");
      expect(revoked.verdict).toMatchObject({
        status: "indeterminate",
        indication: "INDETERMINATE",
        subIndication: "REVOKED_NO_POE",
        reason: "revokedNoProof",
      });

      fixture.state.ocspDelayMillis = 1500;
      const slow = yield* check({
        mode: "online",
        network: { ...online.network, timeout: Duration.millis(500) },
      });
      expect(slow.signatures[0]?.revocation).toMatchObject({
        status: "revoked",
        source: "crl",
        origin: "fetched",
      });
      expect(fixture.requests.map(({ pathname }) => pathname).slice(-2)).toEqual(["/ocsp", "/crl"]);

      fixture.state.crlDelayMillis = 1500;
      const unreachable = yield* check({
        mode: "online",
        network: { ...online.network, timeout: Duration.millis(500) },
      });
      expect(unreachable.signatures[0]?.revocation.status).toBe("notChecked");
      expect(unreachable.signatures[0]?.issues.map(({ code }) => code)).toContain(
        "revocationFetchFailed",
      );
      expect(unreachable.verdict).toMatchObject({
        status: "indeterminate",
        subIndication: "TRY_LATER",
      });
    }).pipe(Effect.provide(runtime)),
  ),
);

const stampWith =
  (pdf: PdfSignatures["Service"], tsaUrl: string, ca: Uint8Array) =>
  (revision: Parameters<typeof pdf.prepareDocumentTimestamp>[0]) =>
    Effect.gen(function* () {
      const imprint = yield* pdf.prepareDocumentTimestamp(revision);
      const token = yield* requestTimestampForImprint({
        imprint,
        tsaUrl,
        trustedRoots: [ca],
        hashAlgorithm: "sha256",
      });
      return yield* pdf.addDocumentTimestamp(revision, token);
    });

it.live("requires embedded revocation for the intermediate even when online checks pass", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = yield* pki();
      const intermediate = yield* pki(root);
      const servers = yield* localEvidenceServers;
      const documents = yield* Documents;
      const pdf = yield* PdfSignatures;
      const tsaRoot = yield* validationFixture("ca.der");
      const stamp = stampWith(pdf, servers.tsaUrl, tsaRoot);
      const stamped = yield* stamp(yield* signedRevision(intermediate.p12));
      const leaf = yield* requestOcsp({
        certificate: intermediate.signer,
        issuer: intermediate.ca,
        url: intermediate.ocspUrl,
      });
      const check = (ocsp: Uint8Array[], options: ValidationOptions) =>
        Effect.gen(function* () {
          const revision = yield* pdf.addValidationData(stamped, {
            certificates: [intermediate.signer, intermediate.ca, root.ca],
            ocsp,
            crls: [],
          });
          const bytes = yield* documents.export((yield* stamp(revision)).handle);
          const report = yield* validateDocument(bytes, options).pipe(
            Effect.provide(documentValidationLayer.pipe(Layer.provide(anchored(root.ca, tsaRoot)))),
          );
          return report.signatures[0];
        });
      const live = yield* check([leaf], online);
      expect(root.requests.map(({ pathname }) => pathname)).toEqual(["/ocsp"]);
      expect(live).toMatchObject({
        trust: { status: "trusted" },
        revocation: { status: "good", origin: "embedded", chain: "checked" },
        ltv: { selfContained: false },
      });
      expect(live?.ltv.missing).toContain("caRevocation");
      expect(live?.ltv.missing).not.toContain("timestamp");
      expect(live?.ltv.missing).not.toContain("revocation");
      const issuer = yield* requestOcsp({
        certificate: intermediate.ca,
        issuer: root.ca,
        url: root.ocspUrl,
      });
      const embedded = yield* check([leaf, issuer], { mode: "offline" });
      expect(embedded?.ltv.selfContained).toBe(false);
      expect(embedded?.ltv.missing).toEqual(["tsaRevocation", "archiveTimestamp"]);
      expect(embedded?.legalLevel).toBeUndefined();
      const tsa = yield* requestOcsp({
        certificate: yield* validationFixture("tsa.der"),
        issuer: tsaRoot,
        url: servers.ocspUrl,
      });
      expect((yield* check([leaf, issuer, tsa], { mode: "offline" }))?.ltv.selfContained).toBe(
        true,
      );
    }).pipe(Effect.provide(runtime)),
  ),
);

it.live("validates a B-LTA document offline from its own evidence", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* localEvidenceServers;
      const documents = yield* Documents;
      const pdf = yield* PdfSignatures;
      const [ca, signer, tsa] = yield* Effect.all([
        validationFixture("ca.der"),
        validationFixture("signer.der"),
        validationFixture("tsa.der"),
      ]);
      const timestamp = stampWith(pdf, servers.tsaUrl, ca);
      const base = yield* signedRevision(yield* validationFixture("signer.p12"));
      const stamped = yield* timestamp(base);
      const longTerm = yield* pdf.addValidationData(stamped, {
        certificates: [signer, tsa, ca],
        ocsp: [
          yield* requestOcsp({ certificate: signer, issuer: ca, url: servers.ocspUrl }),
          yield* requestOcsp({ certificate: tsa, issuer: ca, url: servers.ocspUrl }),
        ],
        crls: [],
      });
      const archived = yield* timestamp(longTerm);
      const bytes = yield* documents.export(archived.handle);
      const requests = servers.requests.length;
      const report = yield* validateDocument(bytes, { mode: "offline" }).pipe(
        Effect.provide(documentValidationLayer.pipe(Layer.provide(anchored(ca)))),
      );
      expect(servers.requests).toHaveLength(requests);
      expect(report.signatures.map(({ kind }) => kind)).toEqual([
        "signature",
        "documentTimestamp",
        "documentTimestamp",
      ]);
      const [signature] = report.signatures;
      expect(signature).toMatchObject({
        integrity: { status: "intact" },
        trust: { status: "trusted" },
        revocation: { status: "good", source: "ocsp", origin: "embedded" },
        ltv: { level: "B-LTA", selfContained: true },
        time: { source: "documentTimestamp" },
        modifications: { status: "permitted" },
      });
      expect(["valid", "validWithWarnings"]).toContain(report.verdict.status);
      expect(report.verdict.indication).toBe("TOTAL-PASSED");
    }).pipe(Effect.provide(runtime)),
  ),
);

it.live(
  "does not call a document timestamp broken when its chain search stopped at the limit",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* localEvidenceServers;
        const ca = yield* validationFixture("ca.der");
        const base = yield* signedRevision(yield* validationFixture("signer.p12"));
        const stamped = yield* stampWith(yield* PdfSignatures, servers.tsaUrl, ca)(base);
        const bytes = yield* (yield* Documents).export(stamped.handle);
        const { timestamp } = yield* renewedAuthorities;
        const report = yield* validateDocument(bytes, { mode: "offline" }).pipe(
          Effect.provide(documentValidationLayer.pipe(Layer.provide(anchored(...timestamp, ca)))),
        );
        const [signature, stamp] = report.signatures;
        expect(signature?.issues.map(({ code }) => code)).toContain("chainSearchLimitReached");
        expect(signature?.issues.map(({ code }) => code)).not.toContain("forgedTrustAnchor");
        expect(stamp).toMatchObject({
          kind: "documentTimestamp",
          integrity: { status: "intact" },
          trust: { status: "untrusted" },
          time: { signatureTimestamp: { status: "indeterminate" } },
          verdict: { status: "indeterminate", reason: "chainSearchLimitReached" },
        });
        const documentCodes = report.issues.map(({ code }) => code);
        expect(documentCodes).toContain("timestampChainSearchLimitReached");
        expect(documentCodes).not.toContain("documentTimestampInvalid");
        expect(documentCodes).not.toContain("timestampUntrusted");
      }).pipe(Effect.provide(runtime)),
    ),
);

it.live("tells a cut-off timestamp chain search from an unknown timestamp authority", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* localEvidenceServers;
      const signer = yield* pki();
      const tsaRoot = yield* validationFixture("ca.der");
      const { handle } = yield* (yield* PdfSignatures).addValidationData(
        yield* signedRevision(signer.p12, { tsaUrl: servers.tsaUrl, trustedRoots: [tsaRoot] }),
        { certificates: [], ocsp: [yield* validationFixture("tsa-good.der")], crls: [] },
      );
      const bytes = yield* (yield* Documents).export(handle);
      const authorities = (yield* renewedAuthorities).timestamp;
      const [first = tsaRoot, ...others] = authorities;
      const read = (...roots: ReadonlyArray<Uint8Array>) =>
        validateDocument(bytes, { mode: "offline" }).pipe(
          Effect.provide(
            documentValidationLayer.pipe(Layer.provide(anchored(signer.ca, ...roots))),
          ),
          Effect.map(({ signatures: [signature] }) => ({
            integrity: signature?.integrity.status,
            trust: signature?.trust.status,
            timestamp: signature?.time.signatureTimestamp?.status,
            issues: signature?.issues.flatMap(({ code }) =>
              code.startsWith("timestamp") ? [code] : [],
            ),
          })),
        );
      const signed = { integrity: "intact", trust: "trusted" };
      expect(yield* read(...authorities, tsaRoot)).toEqual({
        ...signed,
        timestamp: "indeterminate",
        issues: ["timestampChainSearchLimitReached"],
      });
      expect(
        yield* requestTimestampForImprint({
          tsaUrl: servers.tsaUrl,
          trustedRoots: [first, ...others, tsaRoot],
          imprint: new Uint8Array(32),
          hashAlgorithm: "sha256",
        }).pipe(Effect.flip),
      ).toMatchObject({ code: "cms.CHAIN_ERROR" });
      expect((yield* read()).issues).not.toContain("timestampChainSearchLimitReached");
      expect(yield* read(...authorities.slice(1), tsaRoot)).toEqual({
        ...signed,
        timestamp: "valid",
        issues: [],
      });
    }).pipe(Effect.provide(runtime)),
  ),
);

it.live("fetches the issuer when a trusted certificate with its name did not sign", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = yield* pki();
      const issuer: { der: Uint8Array } = { der: new Uint8Array() };
      const issuers = yield* localHttpServer(async () => ({
        status: 200,
        headers: { "content-type": "application/pkix-cert" },
        body: issuer.der,
      }));
      const intermediate = yield* pki(root, "127.0.0.1", `${issuers.baseUrl}/ca.der`);
      const namesake = yield* pki(yield* pki());
      issuer.der = intermediate.ca;
      const pdf = yield* signed(intermediate.p12);
      const read = (options: ValidationOptions, ...roots: ReadonlyArray<Uint8Array>) =>
        validateDocument(pdf, options).pipe(
          Effect.provide(documentValidationLayer.pipe(Layer.provide(anchored(...roots)))),
          Effect.map(({ signatures: [signature] }) => signature),
        );
      const reasons = (signature: Effect.Success<ReturnType<typeof read>>) =>
        signature?.issues.map(({ code }) => code);
      expect(reasons(yield* read({ mode: "offline" }, root.ca))).toContain("chainUntrusted");
      expect(reasons(yield* read({ mode: "offline" }, root.ca, namesake.ca))).toContain(
        "forgedTrustAnchor",
      );
      expect((yield* read(online, root.ca, namesake.ca))?.trust.status).toBe("trusted");
      expect(issuers.requests).toHaveLength(1);
    }).pipe(Effect.provide(runtime)),
  ),
);

it.live("keeps long-term evidence valid after the OCSP response expires", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* pki();
      const servers = yield* localEvidenceServers;
      const documents = yield* Documents;
      const pdf = yield* PdfSignatures;
      const tsaRoot = yield* validationFixture("ca.der");
      const timestamp = stampWith(pdf, servers.tsaUrl, tsaRoot);
      const stamped = yield* timestamp(yield* signedRevision(fixture.p12));
      const longTerm = yield* pdf.addValidationData(stamped, {
        certificates: [fixture.signer, fixture.ca],
        ocsp: [
          yield* requestOcsp({
            certificate: yield* validationFixture("tsa.der"),
            issuer: tsaRoot,
            url: servers.ocspUrl,
          }),
          yield* requestOcsp({
            certificate: fixture.signer,
            issuer: fixture.ca,
            url: fixture.ocspUrl,
          }),
        ],
        crls: [],
      });
      const bytes = yield* documents.export((yield* timestamp(longTerm)).handle);
      const later = new Date(Date.now() + 3 * 86_400_000);
      const report = yield* validateDocument(bytes, { mode: "offline", at: later }).pipe(
        Effect.provide(documentValidationLayer.pipe(Layer.provide(anchored(fixture.ca, tsaRoot)))),
      );
      expect(report.signatures[0]).toMatchObject({
        revocation: { status: "good", source: "ocsp", origin: "embedded" },
        time: { source: "documentTimestamp" },
        ltv: { level: "B-LTA", selfContained: true },
      });
      expect(report.signatures[0]?.verdict.indication).toBe("TOTAL-PASSED");
    }).pipe(Effect.provide(runtime)),
  ),
);

it.live("keys evidence caches by URL, bounds each lookup and refetches a stale cached CRL", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* pki();
      const pdf = yield* signed(fixture.p12);
      const budgets: Array<number | undefined> = [];
      const budgeted = Layer.effect(
        EvidenceFetcher,
        Effect.gen(function* () {
          const http = yield* EvidenceFetcher;
          return EvidenceFetcher.of({
            ...http,
            ocsp: (url, request, timeoutMillis) => {
              budgets.push(timeoutMillis);
              return http.ocsp(url, request, timeoutMillis);
            },
            crl: (url, timeoutMillis) => {
              budgets.push(timeoutMillis);
              return http.crl(url, timeoutMillis);
            },
          });
        }),
      );
      const patient = {
        mode: "online",
        network: { hosts: ["127.0.0.1"], timeout: Duration.seconds(30) },
      } satisfies ValidationOptions;
      const crls = () => fixture.requests.filter(({ pathname }) => pathname === "/crl").length;
      yield* Effect.gen(function* () {
        fixture.state.crlOnly = true;
        const viaCrl = yield* validateDocument(pdf, patient);
        expect(viaCrl.signatures[0]?.revocation).toMatchObject({ status: "good", source: "crl" });
        expect(crls()).toBe(1);
        expect(budgets.length).toBeGreaterThan(0);
        expect(new Set(budgets).size).toBe(1);
        const hurried = yield* validateDocument(pdf, {
          mode: "online",
          network: { hosts: ["127.0.0.1"], timeout: Duration.seconds(7) },
        });
        expect(hurried.signatures[0]?.revocation).toMatchObject({ status: "good", source: "crl" });
        expect(crls()).toBe(1);
        expect(new Set(budgets).size).toBe(1);
        yield* validateDocument(pdf, { ...patient, at: new Date(Date.now() + 2 * 86_400_000) });
        expect(crls()).toBe(2);
        fixture.state.crlDelayMillis = 2_000;
        const late = yield* validateDocument(pdf, {
          mode: "online",
          at: new Date(Date.now() + 4 * 86_400_000),
          network: { hosts: ["127.0.0.1"], timeout: Duration.millis(200) },
        });
        expect(late.signatures[0]?.issues.map(({ code }) => code)).toContain(
          "revocationFetchFailed",
        );
      }).pipe(
        Effect.provide(
          documentValidationLayer.pipe(Layer.provide([anchored(fixture.ca), budgeted])),
        ),
      );
    }).pipe(Effect.provide(runtime)),
  ),
);

it.live("discards bad OCSP signatures, falls back to CRL and rechecks cached OCSP validity", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* pki();
      const pdf = yield* signed(fixture.p12);
      yield* Effect.gen(function* () {
        fixture.state.badOcsp = true;
        const fallback = yield* validateDocument(pdf, online);
        expect(fallback.signatures[0]?.revocation).toMatchObject({ status: "good", source: "crl" });
        expect(fixture.requests.map(({ pathname }) => pathname)).toEqual(["/ocsp", "/crl"]);
        fixture.state.badOcsp = false;
        fixture.state.unknownOcsp = true;
        const unknown = yield* validateDocument(pdf, online);
        expect(unknown.signatures[0]?.revocation).toMatchObject({ status: "good", source: "crl" });
        fixture.state.unknownOcsp = false;
        for (const _i of Array.from({ length: 2 }, (_, index) => index)) {
          const report = yield* validateDocument(pdf, online);
          expect(report.signatures[0]?.revocation).toMatchObject({
            status: "good",
            source: "ocsp",
          });
        }
        expect(fixture.requests).toHaveLength(4);
        const expired = yield* validateDocument(pdf, {
          ...online,
          at: new Date(Date.now() + 2 * 86_400_000),
        });
        expect(expired.signatures[0]?.revocation.status).not.toBe("good");
        expect(fixture.requests.filter(({ pathname }) => pathname === "/ocsp")).toHaveLength(4);
      }).pipe(Effect.provide(validation(fixture.ca)));
    }).pipe(Effect.provide(runtime)),
  ),
);

it.live("shares one refetch between concurrent validations of a stale cached OCSP response", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* pki();
      const pdf = yield* signed(fixture.p12);
      const ocspRequests = () =>
        fixture.requests.filter(({ pathname }) => pathname === "/ocsp").length;
      yield* Effect.gen(function* () {
        const first = yield* validateDocument(pdf, online);
        expect(first.signatures[0]?.revocation).toMatchObject({ status: "good", source: "ocsp" });
        expect(ocspRequests()).toBe(1);
        fixture.state.ocspDays = 3;
        fixture.state.ocspDelayMillis = 200;
        const later = { ...online, at: new Date(Date.now() + 2 * 86_400_000) };
        const reports = yield* Effect.all(
          [validateDocument(pdf, later), validateDocument(pdf, later)],
          { concurrency: 2 },
        );
        expect(ocspRequests()).toBe(2);
        for (const report of reports) {
          expect(report.signatures[0]?.revocation).toMatchObject({
            status: "good",
            source: "ocsp",
          });
        }
        yield* validateDocument(pdf, later);
        expect(ocspRequests()).toBe(2);
      }).pipe(Effect.provide(validation(fixture.ca)));
    }).pipe(Effect.provide(runtime)),
  ),
);

it.live("fails with the codecs error instead of fetching evidence when codecs cannot load", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* pki();
      const pdf = yield* signed(fixture.p12).pipe(Effect.provide(runtime));
      const missing = yield* localHttpServer(async () => ({ status: 404 }));
      const unavailableCodecs = codecsLayer(
        Effect.tryPromise({
          try: async () => {
            const response = await fetch(`${missing.baseUrl}/codecs.wasm`);
            if (!response.ok) throw new Error(String(response.status));
            return WebAssembly.compile(await response.arrayBuffer());
          },
          catch: () => new PdfCoreError({ code: PdfCoreErrorCodeValue.wasmLoadFailed }),
        }),
      );
      const broken = documentValidationLayer.pipe(
        Layer.provide(anchored(fixture.ca)),
        Layer.provide(
          pdfEngineLayer.pipe(
            Layer.provideMerge(
              localRuntimeLayer().pipe(
                Layer.provideMerge(Layer.mergeAll(webCryptoLayer, unavailableCodecs)),
              ),
            ),
            Layer.provideMerge(signingBackendTestLayer),
          ),
        ),
        Layer.provide(
          evidenceFetcherHttpLayer.pipe(
            Layer.provide([FetchHttpClient.layer, networkPolicyLayer({ allowPrivateHosts: true })]),
          ),
        ),
      );
      const failure = yield* Effect.flip(
        validateDocument(pdf, online).pipe(Effect.provide(broken)),
      );
      expect(failure).toMatchObject({
        _tag: "LocalError",
        code: "operationUnavailable",
        pdfCode: PdfCoreErrorCodeValue.wasmLoadFailed,
      });
      expect(missing.requests.length).toBeGreaterThan(0);
      expect(fixture.requests).toHaveLength(0);
    }),
  ),
);

it.live("refetches an undecodable issuer certificate and snapshots the validation time", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = yield* pki();
      const aia: { body: Uint8Array; mutate: Date | undefined } = {
        body: new TextEncoder().encode("not a certificate"),
        mutate: undefined,
      };
      const issuers = yield* localHttpServer(async () => {
        aia.mutate?.setTime(Number.NaN);
        return {
          status: 200,
          headers: { "content-type": "application/pkix-cert" },
          body: aia.body,
        };
      });
      const intermediate = yield* pki(root, "127.0.0.1", `${issuers.baseUrl}/ca.der`);
      const pdf = yield* signed(intermediate.p12);
      yield* Effect.gen(function* () {
        const broken = yield* validateDocument(pdf, online);
        expect(broken.issues.map(({ code }) => code)).toContain("fetchedEvidenceUnusable");
        expect(broken.signatures[0]?.trust.status).toBe("untrusted");
        expect(issuers.requests).toHaveLength(1);
        aia.body = intermediate.ca;
        const at = new Date();
        const original = at.getTime();
        aia.mutate = at;
        const fixed = yield* validateDocument(pdf, { ...online, at });
        expect(issuers.requests).toHaveLength(2);
        expect(Number.isNaN(at.getTime())).toBe(true);
        expect(fixed.validatedAt.getTime()).toBe(original);
        expect(fixed.issues.map(({ code }) => code)).not.toContain("fetchedEvidenceUnusable");
        expect(fixed.signatures[0]?.trust.status).toBe("trusted");
      }).pipe(Effect.provide(validation(root.ca)));
    }).pipe(Effect.provide(runtime)),
  ),
);

it.live("completes online validation on the leased revision after the document is released", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* pki();
      const documents = yield* Documents;
      const revision = yield* signedRevision(fixture.p12);
      const gate = Promise.withResolvers<void>();
      fixture.state.ocspGate = gate.promise;
      yield* Effect.gen(function* () {
        const validation = yield* DocumentValidation;
        const fiber = yield* validation.validate(revision, online).pipe(Effect.forkChild);
        yield* Effect.suspend(() =>
          fixture.requests.some(({ pathname }) => pathname === "/ocsp")
            ? Effect.void
            : Effect.fail("pending" as const),
        ).pipe(Effect.retry(Schedule.spaced("10 millis")));
        yield* documents.release(revision.handle);
        gate.resolve();
        const report = yield* Fiber.join(fiber);
        expect(report.signatures[0]?.revocation).toMatchObject({ status: "good", source: "ocsp" });
        expect(yield* Effect.flip(documents.export(revision.handle))).toMatchObject({
          code: "unknownHandle",
        });
      }).pipe(Effect.ensuring(Effect.sync(gate.resolve)), Effect.provide(validation(fixture.ca)));
    }).pipe(Effect.provide(runtime)),
  ),
);
