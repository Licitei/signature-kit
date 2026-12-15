import { expect, it } from "@effect/vitest";
import { A1Sessions, Documents } from "@signature-kit/engine/engine";
import type { EvidenceFetcher } from "@signature-kit/engine/evidence-fetcher";
import { signIcpBrasilPdf } from "@signature-kit/engine/icp-brasil";
import type { IcpBrasilPdfOptions } from "@signature-kit/engine/icp-brasil";
import type { RevisionRef } from "@signature-kit/engine/rpc-signing";
import { PdfVerification } from "@signature-kit/engine/pdf-verification";
import { Effect, Layer, Redacted } from "effect";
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
import { rewriteWithQpdf } from "../../../tooling/testing/verify-pdf.js";
import { signingLayer, sourcePdf } from "./fixtures/pdf-signing.js";

const options = {
  field: { kind: "existing", name: "Contratante" },
  appearance: { kind: "visible" },
} as const;

it("requires EvidenceFetcher at compile time only for AD-RV and AD-RA", () => {
  const programs = (
    revision: RevisionRef,
    rb: Extract<IcpBrasilPdfOptions, { readonly policy: "AD-RB" }>,
    rt: Extract<IcpBrasilPdfOptions, { readonly policy: "AD-RT" }>,
    long: Extract<IcpBrasilPdfOptions, { readonly policy: "AD-RV" | "AD-RA" }>,
    any: IcpBrasilPdfOptions,
  ) => ({
    rb: signIcpBrasilPdf(revision, rb),
    rt: signIcpBrasilPdf(revision, rt),
    long: signIcpBrasilPdf(revision, long),
    any: signIcpBrasilPdf(revision, any),
  });
  type Requirements<Key extends keyof ReturnType<typeof programs>> = Extract<
    Effect.Services<ReturnType<typeof programs>[Key]>,
    EvidenceFetcher
  >;
  expectTypeOf<Requirements<"rb">>().toBeNever();
  expectTypeOf<Requirements<"rt">>().toBeNever();
  expectTypeOf<Requirements<"long">>().toEqualTypeOf<EvidenceFetcher>();
  expectTypeOf<Requirements<"any">>().toEqualTypeOf<EvidenceFetcher>();
});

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
          const evidence = yield* verify.verify(revision, { trust: [ca], tsaTrust: [ca] });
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
            profileEvidence: { observedLevel: level, verifiedLevel: level, policyHashValid: true },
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
