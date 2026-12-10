import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer, Redacted } from "effect";
import { Digest } from "effect/crypto";
import { execFile } from "node:child_process";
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
} from "../../dist/engine.js";
import { PdfSignatures, pdfSignaturesLayer } from "../../dist/pdf-signatures.js";
import { signatoryAppearance } from "../../dist/pdf-stamps.js";
import type { StampFit, StampSource } from "../../dist/pdf-stamps.js";
import { PdfVerification, pdfVerificationLayer } from "../../dist/pdf-verification.js";
import type { PdfPrepareOptions, RevisionRef } from "../../dist/rpc-signing.js";
import type { Signatory } from "../../dist/signatories.js";
import { codecsFileLayer } from "../../dist/wasm/codecs.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { fontLibraryFileLayer } from "../../dist/wasm/fonts.js";

const run = promisify(execFile);

export const signableLayer = Layer.mergeAll(
  pdfSignaturesLayer,
  pdfVerificationLayer,
  Layer.mergeAll(composeFileLayer, fontLibraryFileLayer).pipe(
    Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
  ),
).pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(
      Layer.provideMerge(
        Layer.mergeAll(webCryptoLayer, codecsFileLayer.pipe(Layer.provide(NodeServices.layer))),
      ),
    ),
  ),
  Layer.provideMerge(pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer))),
);

const fixture = (name: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(
          new URL(`../../../../tooling/testing/fixtures/cosign/${name}`, import.meta.url),
        ),
      ),
  );

export const trustRoot = fixture("root.der");

export const openSession = (holder: "ecpf" | "ecnpj") =>
  Effect.gen(function* () {
    const a1 = yield* A1Sessions;
    return yield* a1.open({
      pfx: Redacted.make(yield* fixture(`${holder}.p12`)),
      password: Redacted.make("changeit"),
    });
  });

export type SignStep = {
  readonly signatory: Signatory;
  readonly holder?: "ecpf" | "ecnpj";
  readonly declared?: boolean;
  readonly stamp?: StampSource;
  readonly rubric?: StampSource;
  readonly fit?: StampFit;
  readonly options?: Partial<PdfPrepareOptions>;
};

export const prepareAs = (revision: RevisionRef, step: SignStep) =>
  Effect.gen(function* () {
    const pdf = yield* PdfSignatures;
    const holder =
      step.holder ?? (step.signatory.document?.replace(/\D/g, "").length === 14 ? "ecnpj" : "ecpf");
    const session = yield* openSession(holder);
    const { signatory } = step;
    const facts = yield* pdf.stampFacts(session);
    const appearance = yield* signatoryAppearance({
      report: yield* pdf.fields(revision),
      id: signatory.id,
      facts,
      fields: signatory.role === undefined ? {} : { role: signatory.role },
      signatory: step.declared === true ? signatory : undefined,
      stamp: step.stamp,
      rubric: step.rubric,
      fit: step.fit,
    });
    const prepared = yield* pdf.prepare(revision, {
      session,
      policy: "cades",
      ...appearance,
      ...step.options,
    });
    return { prepared, facts };
  });

export const signAs = (revision: RevisionRef, step: SignStep) =>
  Effect.gen(function* () {
    const pdf = yield* PdfSignatures;
    const { prepared } = yield* prepareAs(revision, step);
    return (yield* pdf.confirm(prepared.preparationId)).signedRevision;
  });

export const exported = (revision: RevisionRef) =>
  Effect.flatMap(Documents, (documents) => documents.export(revision.handle));

export type Box = readonly [number, number, number, number];
export type Word = { readonly page: number; readonly box: Box; readonly text: string };

const withFile = <A>(bytes: Uint8Array, use: (file: string, dir: string) => Promise<A>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-signable-"))),
        (path) => Effect.promise(() => rm(path, { force: true, recursive: true })),
      );
      const file = join(dir, "document.pdf");
      yield* Effect.promise(() => writeFile(file, bytes));
      return yield* Effect.promise(() => use(file, dir));
    }),
  );

export const words = (bytes: Uint8Array) =>
  withFile(bytes, async (file) => {
    const { stdout } = await run("pdftotext", ["-bbox", file, "-"], { maxBuffer: 256 << 20 });
    return stdout
      .split("<page ")
      .slice(1)
      .flatMap((page, index) => {
        const height = Number(/height="([\d.]+)"/.exec(page)?.[1] ?? 0);
        return [
          ...page.matchAll(
            /xMin="([\d.-]+)" yMin="([\d.-]+)" xMax="([\d.-]+)" yMax="([\d.-]+)">([^<]*)</g,
          ),
        ].map(([, left, top, right, bottom, text]): Word => ({
          page: index,
          box: [Number(left), height - Number(bottom), Number(right), height - Number(top)],
          text: text ?? "",
        }));
      });
  });

export const plainText = (bytes: Uint8Array) =>
  withFile(
    bytes,
    async (file) =>
      (await run("pdftotext", ["-layout", file, "-"], { maxBuffer: 256 << 20 })).stdout,
  );

export const signatureReport = (bytes: Uint8Array) =>
  withFile(bytes, async (file) => {
    await run("qpdf", ["--check", file]);
    const { stdout } = await run("pdfsig", ["-nocert", file]);
    return {
      valid: stdout.match(/Signature Validation: Signature is Valid\./g)?.length ?? 0,
      coversWhole: /Total document signed/.test(stdout),
    };
  });

const pixelsAt = (bytes: Uint8Array, page: number, box: Box, inset: number, scale: number) =>
  withFile(bytes, async (file, dir) => {
    const out = join(dir, "page");
    const { stdout } = await run("pdfinfo", ["-f", String(page + 1), "-l", String(page + 1), file]);
    const height = Number(/Page\s+\d+ size:\s+[\d.]+ x ([\d.]+)/.exec(stdout)?.[1] ?? 841.89);
    await run("pdftoppm", [
      "-gray",
      "-r",
      String(72 * scale),
      "-f",
      String(page + 1),
      "-l",
      String(page + 1),
      "-x",
      String(Math.ceil((box[0] + inset) * scale)),
      "-y",
      String(Math.ceil((height - box[3] + inset) * scale)),
      "-W",
      String(Math.max(1, Math.floor((box[2] - box[0] - inset * 2) * scale))),
      "-H",
      String(Math.max(1, Math.floor((box[3] - box[1] - inset * 2) * scale))),
      "-singlefile",
      file,
      out,
    ]);
    const pgm = await readFile(`${out}.pgm`);
    const header = /^P5\s+(\d+)\s+(\d+)\s+(\d+)\s/.exec(pgm.subarray(0, 32).toString("latin1"));
    return pgm.subarray(header?.[0].length ?? 0);
  });

export const inkAt = (bytes: Uint8Array, page: number, box: Box, inset = 1.5) =>
  pixelsAt(bytes, page, box, inset, 2).pipe(
    Effect.map(
      (pixels) =>
        pixels.reduce((dark, value) => dark + (value < 200 ? 1 : 0), 0) /
        Math.max(pixels.length, 1),
    ),
  );

export const toneAt = (bytes: Uint8Array, page: number, box: Box) =>
  pixelsAt(bytes, page, box, 0, 4).pipe(
    Effect.map((pixels) =>
      Math.round(pixels.reduce((sum, value) => sum + value, 0) / Math.max(pixels.length, 1)),
    ),
  );

export const overlaps = (a: Box, b: Box, slack = 0.01) =>
  a[0] < b[2] - slack && b[0] < a[2] - slack && a[1] < b[3] - slack && b[1] < a[3] - slack;

export const inside = (inner: Box, outer: Box, slack = 0.5) =>
  inner[0] >= outer[0] - slack &&
  inner[1] >= outer[1] - slack &&
  inner[2] <= outer[2] + slack &&
  inner[3] <= outer[3] + slack;

export const verified = (revision: RevisionRef) =>
  Effect.flatMap(PdfVerification, (verification) => verification.verify(revision));
