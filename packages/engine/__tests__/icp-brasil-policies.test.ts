import { expect, it } from "@effect/vitest";
import { A1Sessions, Documents } from "@signature-kit/engine/engine";
import { signDetachedCms } from "@signature-kit/engine/cades";
import type { ExternalSigner, SignatureTimestamp } from "@signature-kit/engine/cades";
import type { EvidenceFetcher } from "@signature-kit/engine/evidence-fetcher";
import { collectValidationData, signIcpBrasilPdf } from "@signature-kit/engine/icp-brasil";
import type { nodePdfSigningLayer } from "@signature-kit/engine/node";
import type {
  PdfTimestamps,
  pdfSignaturesLayer,
  pdfTimestampSignaturesLayer,
} from "@signature-kit/engine/pdf-signatures";
import type { IcpBrasilPdfOptions } from "@signature-kit/engine/icp-brasil";
import type { RevisionRef } from "@signature-kit/engine/rpc-signing";
import { PdfSignatures } from "@signature-kit/engine/pdf-signatures";
import { PdfVerification } from "@signature-kit/engine/pdf-verification";
import { Effect, Fiber, Layer, Redacted, Schedule } from "effect";
import { createHash } from "node:crypto";
import { expectTypeOf } from "vitest";
import {
  DocumentValidation,
  offlineDocumentValidationLayer,
  trustStoreLayer,
  encodeValidationReport,
  decodeValidationReport,
} from "@signature-kit/engine/document-validation";
import {
  localEvidenceServers,
  validationFixture,
} from "../../../tooling/testing/evidence-servers.js";
import { localHttpServer } from "../../../tooling/testing/local-http.js";
import { rewriteWithQpdf } from "../../../tooling/testing/verify-pdf.js";
import { offlineSigningLayer, signingLayer, sourcePdf } from "./fixtures/pdf-signing.js";

const options = {
  field: { kind: "existing", name: "Contratante" },
  appearance: { kind: "visible" },
} as const;

it("requires EvidenceFetcher for AD-RV/AD-RA and PdfTimestamps for every timestamped policy", () => {
  const programs = (
    revision: RevisionRef,
    rb: Extract<IcpBrasilPdfOptions, { readonly policy: "AD-RB" }>,
    rt: Extract<IcpBrasilPdfOptions, { readonly policy: "AD-RT" }>,
    short: Extract<IcpBrasilPdfOptions, { readonly policy: "AD-RB" | "AD-RT" }>,
    long: Extract<IcpBrasilPdfOptions, { readonly policy: "AD-RV" | "AD-RA" }>,
    any: IcpBrasilPdfOptions,
  ) => ({
    rb: signIcpBrasilPdf(revision, rb),
    rt: signIcpBrasilPdf(revision, rt),
    short: signIcpBrasilPdf(revision, short),
    long: signIcpBrasilPdf(revision, long),
    any: signIcpBrasilPdf(revision, any),
  });
  type Requirements<Key extends keyof ReturnType<typeof programs>> = Extract<
    Effect.Services<ReturnType<typeof programs>[Key]>,
    EvidenceFetcher
  >;
  expectTypeOf<Requirements<"rb">>().toBeNever();
  expectTypeOf<Requirements<"rt">>().toBeNever();
  expectTypeOf<Requirements<"short">>().toBeNever();
  expectTypeOf<Requirements<"long">>().toEqualTypeOf<EvidenceFetcher>();
  expectTypeOf<Requirements<"any">>().toEqualTypeOf<EvidenceFetcher>();
  type Timestamps<Key extends keyof ReturnType<typeof programs>> = Extract<
    Effect.Services<ReturnType<typeof programs>[Key]>,
    PdfTimestamps
  >;
  expectTypeOf<Timestamps<"rb">>().toBeNever();
  expectTypeOf<Timestamps<"rt">>().toEqualTypeOf<PdfTimestamps>();
  expectTypeOf<Timestamps<"short">>().toEqualTypeOf<PdfTimestamps>();
  expectTypeOf<Timestamps<"long">>().toEqualTypeOf<PdfTimestamps>();
  expectTypeOf<Timestamps<"any">>().toEqualTypeOf<PdfTimestamps>();
  expectTypeOf<
    Extract<Layer.Success<ReturnType<typeof pdfTimestampSignaturesLayer>>, PdfTimestamps>
  >().toEqualTypeOf<PdfTimestamps>();
  expectTypeOf<Extract<Layer.Success<typeof pdfSignaturesLayer>, PdfTimestamps>>().toBeNever();
  expectTypeOf<
    Extract<Layer.Success<ReturnType<typeof nodePdfSigningLayer>>, PdfTimestamps>
  >().toEqualTypeOf<PdfTimestamps>();
});

it("requires EvidenceFetcher only where a timestamp can be requested", () => {
  type Fetcher<T> = Extract<T, EvidenceFetcher>;
  expectTypeOf<
    Fetcher<Layer.Services<ReturnType<typeof pdfTimestampSignaturesLayer>>>
  >().toEqualTypeOf<EvidenceFetcher>();
  expectTypeOf<Fetcher<Layer.Services<typeof pdfSignaturesLayer>>>().toBeNever();
  expectTypeOf<Layer.Services<ReturnType<typeof nodePdfSigningLayer>>>().toBeNever();
  const cades = (content: Uint8Array, signer: ExternalSigner, timestamp: SignatureTimestamp) => ({
    offline: signDetachedCms(content, { signer, policy: "AD-RB" }),
    timestamped: signDetachedCms(content, { signer, policy: "AD-RT", timestamp }),
  });
  type Cades = ReturnType<typeof cades>;
  expectTypeOf<Fetcher<Effect.Services<Cades["offline"]>>>().toBeNever();
  expectTypeOf<Fetcher<Effect.Services<Cades["timestamped"]>>>().toEqualTypeOf<EvidenceFetcher>();
});

it.live(
  "signs AD-RB on the offline layer and refuses an untyped AD-RT prepare before any TSA request",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* localEvidenceServers;
        const ca = yield* validationFixture("ca.der");
        const pfx = yield* validationFixture("signer.p12");
        const timestamp = { tsaUrl: servers.tsaUrl, trustedRoots: [ca] } as const;
        const { report, refused } = yield* Effect.gen(function* () {
          const session = yield* (yield* A1Sessions).open({
            pfx: Redacted.make(pfx),
            password: Redacted.make("changeit"),
          });
          const source = yield* (yield* Documents).open(yield* sourcePdf);
          const basic = yield* signIcpBrasilPdf(source, { ...options, session, policy: "AD-RB" });
          return {
            report: yield* (yield* PdfVerification).verify(basic, { trust: [ca] }),
            refused: yield* Effect.flip(
              (yield* PdfSignatures).prepare(source, {
                ...options,
                session,
                policy: "AD-RT",
                timestamp,
              }),
            ),
          };
        }).pipe(Effect.provide(offlineSigningLayer));
        expect(report.signatures[0]).toMatchObject({ integrity: "valid", ltvLevel: "B-B" });
        expect(refused).toMatchObject({ _tag: "LocalError", code: "operationUnavailable" });
        expect(servers.requests).toHaveLength(0);
      }),
    ),
  60_000,
);

it.live("keeps the TSA fetch code and HTTP status on a failed AD-RT PDF signature", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const tsa = yield* localHttpServer(async () => ({ status: 403, body: "denied" }));
      const ca = yield* validationFixture("ca.der");
      const pfx = yield* validationFixture("signer.p12");
      const tsaUrl = `${tsa.baseUrl}/tsa-secret?token=alice#fragment`;
      const failure = yield* Effect.gen(function* () {
        const session = yield* (yield* A1Sessions).open({
          pfx: Redacted.make(pfx),
          password: Redacted.make("changeit"),
        });
        const source = yield* (yield* Documents).open(yield* sourcePdf);
        return yield* Effect.flip(
          signIcpBrasilPdf(source, {
            ...options,
            session,
            policy: "AD-RT",
            timestamp: { tsaUrl, trustedRoots: [ca] },
          }),
        );
      }).pipe(Effect.provide(signingLayer));
      expect(failure).toMatchObject({
        _tag: "LocalError",
        code: "signFailed",
        cmsCode: "cms.TIMESTAMP_ERROR",
        evidenceCode: "status",
        status: 403,
      });
      expect(tsa.requests).toHaveLength(1);
      const serialized = `${JSON.stringify(failure)} ${failure.message}`;
      for (const secret of ["tsa-secret", "alice", "fragment"])
        expect(serialized).not.toContain(secret);
    }),
  ),
);

it.live(
  "builds each ICP-Brasil profile, then validates the signed policy and offline evidence",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* localEvidenceServers;
        const ca = yield* validationFixture("ca.der");
        const store = trustStoreLayer({
          id: "test",
          version: "1",
          source: "openssl",
          retrievedAt: "2026-12-12",
          anchors: [
            {
              id: "ca",
              name: "Test CA",
              kind: "custom",
              certificate: Buffer.from(ca).toString("base64"),
              sha256: createHash("sha256").update(ca).digest("hex"),
              notAfter: "2036-12-12T00:00:00Z",
            },
          ],
        });
        const timestamp = { tsaUrl: servers.tsaUrl, trustedRoots: [ca] } as const;
        const validation = { trustedRoots: [ca], ocspUrl: servers.ocspUrl } as const;
        const session = yield* (yield* A1Sessions).open({
          pfx: Redacted.make(yield* validationFixture("signer.p12")),
          password: Redacted.make("changeit"),
        });
        const source = yield* (yield* Documents).open(yield* sourcePdf);
        const verify = yield* PdfVerification;
        const tsaGood = yield* validationFixture("tsa-good.der");
        for (const [policy, level, oid] of [
          ["AD-RB", "B-B", "11.1.3"],
          ["AD-RT", "B-T", "12.1.3"],
          ["AD-RV", "B-LT", "13.1.4"],
          ["AD-RA", "B-LTA", "14.1.4"],
        ] as const) {
          const input = { session, ...options };
          const revision = yield* signIcpBrasilPdf(
            source,
            policy === "AD-RB"
              ? { ...input, policy }
              : policy === "AD-RT"
                ? { ...input, policy, timestamp }
                : { ...input, policy, timestamp, validation },
          );
          const requests = servers.requests.length;
          const evidence = yield* verify.verify(revision, {
            trust: [ca],
            tsaTrust: [ca],
            tsaRevocation: { ocsp: [tsaGood] },
          });
          expect(evidence.signatures[0]).toMatchObject({
            integrity: "valid",
            ltvLevel: level,
            trust: "trusted",
          });
          const offline = yield* DocumentValidation.use((service) =>
            service.validate(revision, { mode: "offline" }),
          ).pipe(Effect.provide(offlineDocumentValidationLayer.pipe(Layer.provide(store))));
          const [signature] = offline.signatures;
          expect(signature).toMatchObject({
            policy: {
              oid: "2.16.76.1.7.1." + oid,
              family: "PAdES",
              kind: policy === "AD-RV" ? "AD-RC" : policy,
            },
            profileEvidence: {
              observedLevel: level,
              verifiedLevel: policy === "AD-RT" ? "B-B" : level,
              policyHashValid: true,
            },
          });
          expect(yield* decodeValidationReport(yield* encodeValidationReport(offline))).toEqual(
            offline,
          );
          if (policy === "AD-RV" || policy === "AD-RA") {
            const bytes = yield* (yield* Documents).read(revision);
            const raw = Buffer.from(bytes).toString("latin1");
            const contents = /\/Contents\s*<([0-9A-Fa-f]+)>/.exec(raw)?.[1];
            expect(contents).toBeDefined();
            const key = createHash("sha1")
              .update(Buffer.from(contents ?? "", "hex"))
              .digest("hex")
              .toUpperCase();
            const decoded = Buffer.from(
              yield* rewriteWithQpdf(bytes, ["--qdf", "--object-streams=disable"]),
            ).toString("latin1");
            expect(decoded).toContain("/" + key);
            const refs = (name: string) =>
              decoded
                .match(new RegExp("/" + name + "\\s*\\[([^\\]]+)\\]"))?.[1]
                ?.match(/[0-9]+ 0 R/g);
            expect(refs("Certs")).toHaveLength(3);
            expect(refs("OCSPs")).toHaveLength(2);
            expect(refs("Cert")).toEqual(refs("Certs"));
            expect(refs("OCSP")).toEqual(refs("OCSPs"));
            expect(offline.verdict.indication).toBe("TOTAL-PASSED");
            expect(signature).toMatchObject({
              legalLevel: "advanced",
              profileEvidence: { complete: true, missing: [] },
              ltv: { selfContained: true },
              revocation: { status: "good", origin: "embedded" },
            });
          } else {
            expect(offline.verdict.status).toBe("indeterminate");
            expect(signature?.legalLevel).toBeUndefined();
          }
          expect(servers.requests).toHaveLength(requests);
        }
        expect(servers.requests.filter(({ pathname }) => pathname === "/ocsp")).toHaveLength(4);
        const revoked = yield* Effect.flip(
          signIcpBrasilPdf(source, {
            ...options,
            session,
            policy: "AD-RV",
            timestamp,
            validation: { trustedRoots: [ca], crlUrl: servers.crlUrl },
          }),
        );
        expect(revoked).toMatchObject({ code: "validationDataFailed" });
      }).pipe(Effect.provide(signingLayer)),
    ),
);

it.live(
  "collects ICP-Brasil validation data from the leased revision when the caller releases it mid-fetch",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* localEvidenceServers;
        const ca = yield* validationFixture("ca.der");
        const gate = Promise.withResolvers<void>();
        const proxy = yield* localHttpServer(async (request) => {
          await gate.promise;
          const response = await fetch(servers.ocspUrl, {
            method: "POST",
            headers: { "content-type": "application/ocsp-request" },
            body: new Uint8Array(request.bodyBytes),
          });
          return {
            status: response.status,
            headers: { "content-type": "application/ocsp-response" },
            body: new Uint8Array(await response.arrayBuffer()),
          };
        });
        const documents = yield* Documents;
        const session = yield* (yield* A1Sessions).open({
          pfx: Redacted.make(yield* validationFixture("signer.p12")),
          password: Redacted.make("changeit"),
        });
        const source = yield* documents.open(yield* sourcePdf);
        const revision = yield* signIcpBrasilPdf(source, {
          session,
          ...options,
          policy: "AD-RT",
          timestamp: { tsaUrl: servers.tsaUrl, trustedRoots: [ca] },
        });
        const fiber = yield* collectValidationData(
          revision,
          options.field.name,
          { trustedRoots: [ca], ocspUrl: `${proxy.baseUrl}/ocsp` },
          [ca],
        ).pipe(Effect.forkChild);
        yield* Effect.suspend(() =>
          proxy.requests.length > 0 ? Effect.void : Effect.fail("pending" as const),
        ).pipe(Effect.retry(Schedule.spaced("10 millis")));
        yield* documents.release(revision.handle);
        gate.resolve();
        const collected = yield* Fiber.join(fiber);
        expect(collected.ocsp).toHaveLength(2);
        expect(collected.vriKey).toMatch(/^[0-9A-F]{40}$/);
        expect(yield* Effect.flip(documents.export(revision.handle))).toMatchObject({
          code: "unknownHandle",
        });
      }).pipe(Effect.provide(signingLayer)),
    ),
);
