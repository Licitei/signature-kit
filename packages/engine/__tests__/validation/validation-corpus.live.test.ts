import { pdfBackendTestLayer } from "../fixtures/pdf-backend.js";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { localRuntimeLayer, pdfEngineLayer, webCryptoLayer } from "../../src/engine.js";
import {
  offlineDocumentValidationLayer,
  trustStoreLayer,
  validateDocument,
} from "../../src/document-validation.js";
import type { TrustStoreSource, ValidationReport } from "../../src/document-validation.js";
import { codecsTestLayer } from "../fixtures/codecs.js";

const run = promisify(execFile);
const corpus = process.env.SIGNATURE_KIT_VALIDATION_CORPUS ?? "";
const pyhanko = process.env.SIGNATURE_KIT_PYHANKO ?? "";
const output = process.env.SIGNATURE_KIT_VALIDATION_OUT;
const at = new Date("2027-01-02T00:00:00.000Z");

const anchors = await Promise.all(
  (process.env.SIGNATURE_KIT_VALIDATION_TRUST ?? "")
    .split(",")
    .filter((path) => path !== "")
    .map(async (path, index): Promise<TrustStoreSource["anchors"][number]> => {
      const der = new Uint8Array(await readFile(path));
      return {
        id: `corpus-${index}`,
        name: path,
        kind: "custom",
        certificate: Buffer.from(der).toString("base64"),
        sha256: createHash("sha256").update(der).digest("hex"),
        notAfter: "2040-01-01T00:00:00.000Z",
      };
    }),
);

const layer = offlineDocumentValidationLayer.pipe(
  Layer.provide(
    trustStoreLayer({
      id: "corpus",
      version: "1",
      source: "local",
      retrievedAt: "2026-12-08",
      anchors,
    }).pipe(Layer.provide(webCryptoLayer)),
  ),
  Layer.provideMerge(
    pdfEngineLayer.pipe(
      Layer.provideMerge(
        localRuntimeLayer().pipe(
          Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer)),
        ),
      ),
      Layer.provideMerge(pdfBackendTestLayer),
    ),
  ),
);

const tool = (command: string, args: ReadonlyArray<string>) =>
  Effect.promise(() =>
    run(command, [...args], { maxBuffer: 1 << 24 }).then(
      ({ stdout }) => stdout,
      (failure: { stdout?: string }) => failure.stdout ?? "",
    ),
  );

const pdfsigVerdicts = (stdout: string) =>
  stdout
    .split(/^Signature #\d+:$/m)
    .slice(1)
    .map((block) => /Signature Validation: Signature is Valid\./.test(block));

const pyhankoVerdicts = (stdout: string) =>
  stdout
    .split(/^=+\nField \d+: .*\n=+$/m)
    .slice(1)
    .map((block) => ({
      sound: /The signature is cryptographically sound\./.test(block),
      illegitimate: /modifications may be illegitimate|have been tampered with/i.test(block),
    }));

const pdfFiles = (dir: string) =>
  Effect.promise(() => readdir(dir)).pipe(
    Effect.map((names) => names.filter((name) => name.endsWith(".pdf")).sort()),
  );

describe("validation corpus", () => {
  it.effect("requires the corpus and pyHanko", () =>
    Effect.sync(() => {
      expect(corpus, "SIGNATURE_KIT_VALIDATION_CORPUS").not.toBe("");
      expect(pyhanko, "SIGNATURE_KIT_PYHANKO").not.toBe("");
    }),
  );

  it.effect(
    "agrees with pdfsig and pyHanko on signed documents",
    () =>
      Effect.gen(function* () {
        const rows: Array<Record<string, unknown>> = [];
        for (const name of yield* pdfFiles(corpus)) {
          const path = join(corpus, name);
          const report: ValidationReport = yield* validateDocument(
            new Uint8Array(yield* Effect.promise(() => readFile(path))),
            { mode: "offline", at },
          );
          const signatures = report.signatures.filter(({ kind }) => kind === "signature");
          const pdfsig = pdfsigVerdicts(yield* tool("pdfsig", ["-nocert", path]));
          const hanko = pyhankoVerdicts(
            yield* tool(pyhanko, [
              "sign",
              "validate",
              "--pretty-print",
              "--no-revocation-check",
              path,
            ]),
          );
          rows.push({
            name,
            verdict: report.verdict.status,
            ours: signatures.map(({ integrity, modifications, verdict }) => ({
              integrity: integrity.status,
              modifications: modifications.status,
              status: verdict.status,
              reason: verdict.reason,
            })),
            pdfsig,
            pyhanko: hanko,
          });
          expect(signatures.length, name).toBe(pdfsig.length);
          expect(
            signatures.map(({ integrity }) => integrity.status === "intact"),
            name,
          ).toEqual(pdfsig);
          if (hanko.length === 0) continue;
          expect(
            signatures.map(({ integrity }) => integrity.status === "intact"),
            name,
          ).toEqual(hanko.map(({ sound }) => sound));
          for (const [index, signature] of signatures.entries()) {
            if (signature.modifications.status === "forbidden") {
              expect(hanko[index]?.illegitimate, `${name}#${index}`).toBe(true);
            }
          }
        }
        if (output !== undefined) {
          yield* Effect.promise(() => writeFile(output, JSON.stringify(rows, null, 1)));
        }
      }).pipe(Effect.provide(layer)),
    600_000,
  );

  it.effect(
    "never reports hostile inputs as valid",
    () =>
      Effect.gen(function* () {
        const dir = join(corpus, "hostile");
        for (const name of yield* pdfFiles(dir)) {
          const report = yield* validateDocument(
            new Uint8Array(yield* Effect.promise(() => readFile(join(dir, name)))),
            { mode: "offline", at },
          );
          expect(["invalid", "indeterminate"], name).toContain(report.verdict.status);
          expect(
            report.verdict.status === "invalid" || report.signatures.length === 0,
            `${name} is only rejected for missing trust`,
          ).toBe(true);
        }
      }).pipe(Effect.provide(layer)),
    600_000,
  );
});
