import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { expect, it } from "@effect/vitest";
import { composeFileLayer } from "@signature-kit/engine/wasm/compose";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { Cause, Effect, Exit, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { readFile } from "node:fs/promises";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  webCryptoLayer,
  pdfEngineLayer,
} from "../src/engine.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const layer = Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer))),
  Layer.provideMerge(
    composeFileLayer.pipe(Layer.provide([NodeServices.layer, Digest.layerWebCrypto])),
  ),
);
const read = (path: string) =>
  Effect.promise(async () => new Uint8Array(await readFile(new URL(path, import.meta.url))));

const random = (seed: number) => {
  let state = seed;
  return (bound: number) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state % bound;
  };
};

const keywords = [
  "/Length",
  "/ByteRange",
  "/Prev",
  "/Size",
  "/Count",
  "/Kids",
  "startxref",
  "/Contents",
];
const replacements = ["0", "-1", "99999999999", "[]", "1 0 R", "<<>>", "/Name"];
const latin1 = new TextDecoder("latin1");

const mutate = (source: Uint8Array, next: (bound: number) => number): Uint8Array => {
  const kind = next(4);
  if (kind === 0) {
    const bytes = source.slice();
    for (let flips = 1 + next(16); flips > 0; flips--) bytes[next(bytes.length)] = next(256);
    return bytes;
  }
  if (kind === 1) return source.slice(0, next(source.length));
  if (kind === 2) {
    const at = next(source.length);
    const from = next(source.length);
    const chunk = source.subarray(from, from + next(4096));
    const bytes = new Uint8Array(source.length + chunk.length);
    bytes.set(source.subarray(0, at));
    bytes.set(chunk, at);
    bytes.set(source.subarray(at), at + chunk.length);
    return bytes;
  }
  const text = latin1.decode(source);
  const keyword = keywords[next(keywords.length)] ?? "/Length";
  const at = text.indexOf(keyword, next(text.length));
  if (at < 0) return source.slice(0, source.length - 1);
  const end = at + keyword.length;
  const mutated = `${text.slice(0, end)} ${replacements[next(replacements.length)]}${text.slice(end + 6)}`;
  return Uint8Array.from(mutated, (character) => character.charCodeAt(0) & 0xff);
};

it.effect(
  "fails closed with typed errors on mutated sources and signed outputs",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00Z"));
      const documents = yield* Documents;
      const pdf = yield* PdfSignatures;
      const verification = yield* PdfVerification;
      const a1 = yield* A1Sessions;
      const session = yield* a1.open({
        pfx: Redacted.make(yield* read("../../../tooling/testing/fixtures/local/ecpf.p12")),
        password: Redacted.make("changeit"),
      });
      const prepare = (revision: Parameters<typeof pdf.prepare>[0], name: string) =>
        pdf.prepare(revision, {
          session,
          field: { kind: "create", name, page: 0, rect: [10, 10, 230, 80] },
          appearance: { kind: "badge" },
          policy: "icpBrasilAdRbV11",
        });
      const plain = yield* read("../../../crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf");
      const first = yield* prepare(yield* documents.open(plain), "Seed");
      const signed = yield* documents.export(
        (yield* pdf.confirm(first.preparationId)).signedRevision.handle,
      );
      const next = random(20_261_208);
      const outcomes = { signed: 0, typed: 0 };
      for (let round = 0; round < 240; round++) {
        const mutated = mutate(round % 2 === 0 ? plain : signed, next);
        const exit = yield* Effect.exit(
          Effect.gen(function* () {
            const source = yield* documents.open(mutated);
            yield* verification.verify(source);
            const preparation = yield* prepare(source, `Mutant${round}`);
            const receipt = yield* pdf.confirm(preparation.preparationId);
            const report = yield* verification.verify(receipt.signedRevision);
            expect(report.signatures.at(-1)?.integrity).toBe("valid");
            yield* documents.release(receipt.signedRevision.handle);
            yield* documents.release(source.handle);
          }),
        );
        if (Exit.isSuccess(exit)) outcomes.signed++;
        else {
          expect(Cause.hasDies(exit.cause), Cause.pretty(exit.cause)).toBe(false);
          expect(Cause.hasInterrupts(exit.cause)).toBe(false);
          outcomes.typed++;
        }
      }
      expect(outcomes.signed).toBeGreaterThan(0);
      expect(outcomes.typed).toBeGreaterThan(0);
    }).pipe(Effect.provide(layer)),
  60_000,
);
