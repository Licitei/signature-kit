import { pdfBackendTestLayer } from "./fixtures/pdf-backend.js";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { expect, it } from "@effect/vitest";
import { composeFileLayer } from "@signature-kit/engine/wasm/compose";
import { Cause, Effect, Exit, Layer, MutableRef, Redacted } from "effect";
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
  Layer.provideMerge(pdfBackendTestLayer),
  Layer.provideMerge(
    composeFileLayer.pipe(Layer.provide([NodeServices.layer, Digest.layerWebCrypto])),
  ),
);
const read = (path: string) =>
  Effect.promise(async () => new Uint8Array(await readFile(new URL(path, import.meta.url))));

const random = (seed: number) => {
  const state = MutableRef.make(seed >>> 0);
  return (bound: number) => {
    const current = MutableRef.updateAndGet(state, (value) => (value + 0x6d2b79f5) >>> 0);
    const spread = Math.imul(current ^ (current >>> 15), current | 1);
    const mixed = spread ^ (spread + Math.imul(spread ^ (spread >>> 7), spread | 61));
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296) * bound);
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

const mutationKinds = ["flip", "truncate", "splice", "keyword"];
type Mutation = { readonly kind: string; readonly bytes: Uint8Array; readonly keyword?: string };

const mutate = (source: Uint8Array, next: (bound: number) => number): Mutation => {
  const kind = mutationKinds[next(mutationKinds.length)] ?? "flip";
  if (kind === "flip") {
    const bytes = source.slice();
    for (const _flip of Array.from({ length: 1 + next(16) })) bytes[next(bytes.length)] = next(256);
    return { kind, bytes };
  }
  if (kind === "truncate") return { kind, bytes: source.slice(0, next(source.length)) };
  if (kind === "splice") {
    const at = next(source.length);
    const from = next(source.length);
    const chunk = source.subarray(from, from + next(4096));
    const bytes = new Uint8Array(source.length + chunk.length);
    bytes.set(source.subarray(0, at));
    bytes.set(chunk, at);
    bytes.set(source.subarray(at), at + chunk.length);
    return { kind, bytes };
  }
  const text = latin1.decode(source);
  const keyword = keywords[next(keywords.length)] ?? "/Length";
  const at = text.indexOf(keyword, next(Math.max(1, text.lastIndexOf(keyword) + 1)));
  if (at < 0) return { kind, bytes: source.slice(0, source.length - 1) };
  const end = at + keyword.length;
  const mutated = `${text.slice(0, end)} ${replacements[next(replacements.length)]}${text.slice(end + 6)}`;
  return {
    kind,
    keyword,
    bytes: Uint8Array.from(mutated, (character) => character.charCodeAt(0) & 0xff),
  };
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
      const kinds = new Map<string, number>();
      const keywordHits = new Set<string>();
      for (const round of Array.from({ length: 240 }, (_, index) => index)) {
        const mutation = mutate(round % 2 === 0 ? plain : signed, next);
        kinds.set(mutation.kind, (kinds.get(mutation.kind) ?? 0) + 1);
        if (mutation.keyword !== undefined) keywordHits.add(mutation.keyword);
        const exit = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const source = yield* Effect.acquireRelease(documents.open(mutation.bytes), (ref) =>
                documents.release(ref.handle).pipe(Effect.ignore),
              );
              yield* verification.verify(source);
              const preparation = yield* Effect.acquireRelease(
                prepare(source, `Mutant${round}`),
                ({ preparationId, previewRevision }) =>
                  pdf
                    .release(preparationId)
                    .pipe(Effect.andThen(documents.release(previewRevision.handle)), Effect.ignore),
              );
              const receipt = yield* Effect.acquireRelease(
                pdf.confirm(preparation.preparationId),
                ({ signedRevision }) =>
                  documents.release(signedRevision.handle).pipe(Effect.ignore),
              );
              const report = yield* verification.verify(receipt.signedRevision);
              expect(report.signatures.at(-1)?.integrity).toBe("valid");
            }),
          ),
        );
        if (Exit.isSuccess(exit)) outcomes.signed++;
        else {
          expect(Cause.hasDies(exit.cause), Cause.pretty(exit.cause)).toBe(false);
          expect(Cause.hasInterrupts(exit.cause)).toBe(false);
          outcomes.typed++;
        }
      }
      for (const kind of mutationKinds) expect(kinds.get(kind) ?? 0).toBeGreaterThanOrEqual(40);
      expect(keywordHits).toEqual(new Set(keywords));
      expect(outcomes.signed).toBeGreaterThan(0);
      expect(outcomes.typed).toBeGreaterThan(0);
    }).pipe(Effect.provide(layer)),
  60_000,
);
