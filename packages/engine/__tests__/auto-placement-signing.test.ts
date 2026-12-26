import { pdfCoreBackendLayer } from "@signature-kit/engine/wasm/pdf-signing-core";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { Effect, Layer, Redacted, Schema } from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeFileLayer } from "@signature-kit/engine/wasm/compose";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  pdfEngineLayer,
  webCryptoLayer,
} from "../src/engine.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import { AutoPlaceSigner, autoPlace } from "../src/placement.js";
import type { PdfVerificationReport, RevisionRef } from "../src/rpc.js";
import { signatureFieldsFor } from "../src/signature-placement.js";
import { codecsTestLayer } from "./fixtures/codecs.js";
import { timestampImprint } from "./fixtures/evidence.js";
import { validationFixture } from "../../../tooling/testing/evidence-servers.js";

const wasm = pdfCoreBackendLayer.pipe(
  Layer.provideMerge(
    Layer.merge(pdfCoreFileLayer, composeFileLayer).pipe(
      Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
    ),
  ),
);
const layer = Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(wasm),
);
const password = Redacted.make("changeit");
const certificate = Effect.promise(async () =>
  Redacted.make(
    new Uint8Array(
      await readFile(new URL("../../../tooling/testing/fixtures/local/ecpf.p12", import.meta.url)),
    ),
  ),
);
const corpus = new URL("./fixtures/auto-placement/", import.meta.url);
const Entry = Schema.Struct({ file: Schema.String, signers: Schema.Array(AutoPlaceSigner) });
const Manifest = Schema.Array(Entry);
const directory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-auto-placement-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
);
const pdfsigReady = spawnSync("pdfsig", ["-v"]).status === 0;

const files = [
  "side-by-side/contrato-01.pdf",
  "signature-table/ata-02.pdf",
  "rotated/documento-03.pdf",
  "sig-fields/contrato-campos-01.pdf",
  "scanned/recorte-01.pdf",
];

const signEverySigner = Effect.fnUntraced(function* (file: string) {
  const raw = yield* Effect.promise(() => readFile(new URL("manifest.json", corpus), "utf8"));
  const manifest = yield* Schema.decodeUnknownEffect(Manifest)(JSON.parse(raw));
  const entry = manifest.find((candidate) => candidate.file === file);
  if (entry === undefined) return yield* Effect.die(`missing ${file}`);
  const documents = yield* Documents;
  const pdf = yield* PdfSignatures;
  const a1 = yield* A1Sessions;
  const session = yield* a1.open({ pfx: yield* certificate, password });
  const bytes = new Uint8Array(yield* Effect.promise(() => readFile(new URL(file, corpus))));
  const source = yield* documents.open(bytes);
  const context = yield* pdf.placementContext(source);
  const plan = autoPlace(context, entry.signers, { rubrics: false });
  expect(plan.placements).toHaveLength(entry.signers.length);
  const created = plan.placements.flatMap(({ signer, placement, field }) =>
    field === undefined ? [{ name: `Signer-${signer}`, placement }] : [],
  );
  const [first, ...rest] = created;
  const withFields: RevisionRef =
    first === undefined
      ? source
      : yield* pdf.addFields(source, yield* signatureFieldsFor(context.pages, [first, ...rest]));
  const revision = yield* Effect.reduce(
    plan.placements,
    (): RevisionRef => withFields,
    (current, placement) =>
      Effect.gen(function* () {
        const preparation = yield* pdf.prepare(current, {
          session,
          field: {
            kind: "existing",
            name: placement.field ?? `Signer-${placement.signer}`,
          },
          appearance: { kind: "badge" },
          policy: "cades",
        });
        expect(preparation.widget.kind).toBe("visible");
        return (yield* pdf.confirm(preparation.preparationId)).signedRevision;
      }),
  );
  return { revision, signatures: plan.placements.length };
});

const acceptedBy = (report: PdfVerificationReport) => ({
  integrity: report.signatures.map(({ integrity }) => integrity),
  unknown: report.signatures.flatMap(({ changes }) => changes?.unknown ?? []),
  violations: report.signatures.flatMap(({ mdp }) => mdp?.violations ?? []),
  covering: report.signatures
    .flatMap(({ changes }) => changes?.recognised ?? [])
    .filter(({ coversSignedText }) => coversSignedText === true),
});
const accepted = (signatures: number) => ({
  integrity: Array.from({ length: signatures }, () => "valid"),
  unknown: [],
  violations: [],
  covering: [],
});

describe("auto placement end to end", () => {
  for (const file of files)
    it.effect(
      `signs every signer of ${file} where autoPlace put them and pdfsig accepts it`,
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00Z"));
          const { revision, signatures } = yield* signEverySigner(file);
          const documents = yield* Documents;
          const verification = yield* PdfVerification;
          const report = yield* verification.verify(revision);
          expect(acceptedBy(report)).toEqual(accepted(signatures));
          expect(pdfsigReady, "poppler-utils (pdfsig) must be installed").toBe(true);
          const folder = yield* directory;
          const signedFile = join(folder, "signed.pdf");
          const signedBytes = yield* documents.read(revision);
          yield* Effect.promise(() => writeFile(signedFile, signedBytes));
          const pdfsig = spawnSync("pdfsig", [signedFile], { encoding: "utf8", timeout: 60_000 });
          expect(pdfsig.status, pdfsig.stderr).toBe(0);
          expect(pdfsig.stdout.match(/Signature is Valid/gu)).toHaveLength(signatures);
        }).pipe(Effect.scoped, Effect.provide(layer)),
      60_000,
    );

  it.effect.each(["docx-libreoffice/contrato-03.pdf", "docx-libreoffice/contrato-04.pdf"])(
    "keeps every signature of %s valid through co-signatures, validation data and a timestamp",
    (file) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00Z"));
        const { revision, signatures } = yield* signEverySigner(file);
        expect(signatures).toBeGreaterThan(1);
        const pdf = yield* PdfSignatures;
        const verification = yield* PdfVerification;
        const ca = yield* validationFixture("ca.der");
        const preserved = yield* pdf.addValidationData(revision, {
          certificates: [ca],
          ocsp: [],
          crls: [],
        });
        const stamped = yield* pdf.addDocumentTimestamp(
          preserved,
          yield* timestampImprint(yield* pdf.prepareDocumentTimestamp(preserved)),
        );
        expect(acceptedBy(yield* verification.verify(revision))).toEqual(accepted(signatures));
        expect(acceptedBy(yield* verification.verify(preserved))).toEqual(accepted(signatures));
        expect(acceptedBy(yield* verification.verify(stamped, { tsaTrust: [ca] }))).toEqual(
          accepted(signatures + 1),
        );
      }).pipe(Effect.scoped, Effect.provide(layer)),
    60_000,
  );
});
