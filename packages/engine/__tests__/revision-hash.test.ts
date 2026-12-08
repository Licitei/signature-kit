import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { Hex } from "effect/encoding";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { A1Hash } from "../src/a1-certificate.js";
import { digestAlgorithm } from "../src/crypto/config.js";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  webCryptoLayer,
  pdfEngineLayer,
} from "../src/engine.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import { signingCorpus, signingOptions } from "../../../tooling/testing/pdf-signing-benchmark.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const coreLayer = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));
const layer = Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(coreLayer),
);

const vectors = {
  sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  sha384:
    "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7",
  sha512:
    "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
};

it.live.each(A1Hash.literals)("resumes %s at block and padding boundaries", (hash) =>
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const abc = new TextEncoder().encode("abc");
    expect(Hex.encode(yield* core.sha2(hash, undefined, abc))).toBe(vectors[hash]);

    const block = hash === "sha256" ? 64 : 128;
    const padding = block - (hash === "sha256" ? 8 : 16);
    const lengths = new Set([
      0,
      1,
      3,
      997,
      1211,
      3529,
      ...Array.from({ length: 12 }, (_, index) => index).flatMap((index) =>
        [padding - 1, padding, padding + 1, block - 1, block, block + 1].map(
          (delta) => index * block + delta,
        ),
      ),
    ]);
    for (const length of lengths) {
      const bytes = crypto.getRandomValues(new Uint8Array(length));
      const expected = yield* Effect.promise(() =>
        crypto.subtle.digest(digestAlgorithm(hash).name, bytes),
      );
      const oracle = execFileSync("openssl", ["dgst", `-${hash}`, "-binary"], {
        input: bytes,
      });
      expect(Hex.encode(oracle)).toBe(Hex.encode(new Uint8Array(expected)));
      const middle = Math.floor(length / block) * block;
      for (const split of new Set([
        0,
        Math.max(0, middle - 1),
        middle,
        Math.min(length, middle + 1),
        length,
      ])) {
        const state = yield* core.sha2(hash, undefined, bytes.subarray(0, split), undefined, false);
        const tail = bytes.subarray(split);
        const midpoint = Math.floor(tail.length / 2);
        const resumed = yield* core.sha2(
          hash,
          state,
          tail.subarray(0, midpoint),
          tail.subarray(midpoint),
        );
        expect(Hex.encode(resumed)).toBe(Hex.encode(oracle));
      }
    }
    const checkpoint = yield* core.sha2(hash, undefined, abc, undefined, false);
    const different = hash === "sha384" ? "sha512" : "sha384";
    yield* Effect.flip(core.sha2(different, checkpoint, abc));
    yield* Effect.flip(core.sha2(hash, checkpoint.subarray(0, checkpoint.length - 1), abc));
  }).pipe(Effect.provide(coreLayer)),
);

it.live("binds comparison checkpoints to the exact immutable sent prefix", () =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const pdf = yield* PdfSignatures;
    const verification = yield* PdfVerification;
    const a1 = yield* A1Sessions;
    const core = yield* PdfCore;
    const input = signingCorpus(core).find(({ name }) => name === "synthetic-21mib");
    if (input === undefined) return yield* Effect.die("Missing the large signing benchmark.");
    const bytes = new Uint8Array(yield* input.pdf);
    const offset = Math.floor(bytes.length / 2);
    expect(bytes[offset]).toBe(32);
    const sent = yield* documents.open(bytes);
    const expected = Hex.encode(
      new Uint8Array(yield* Effect.promise(() => crypto.subtle.digest("SHA-256", bytes))),
    );
    expect(yield* documents.digest(sent)).toBe(expected);
    bytes[offset] = 9;
    const exported = yield* documents.read(sent);
    exported[offset] = 9;
    expect((yield* documents.read(sent))[offset]).toBe(32);

    const pfx = yield* Effect.promise(() =>
      readFile(new URL("../../../tooling/testing/fixtures/cosign/ecpf.p12", import.meta.url)),
    );
    const session = yield* a1.open({
      pfx: Redacted.make(pfx),
      password: Redacted.make("changeit"),
    });
    const preparation = yield* pdf.prepare(sent, signingOptions(session));
    const { signedRevision } = yield* pdf.confirm(preparation.preparationId);
    const returned = yield* documents.read(signedRevision);
    const reopened = yield* documents.open(returned);
    expect(yield* verification.compare(sent, reopened)).toMatchObject({
      sentPreserved: true,
      verdict: "signedAsExpected",
      signatures: [{ integrity: "valid" }],
    });
    expect(yield* verification.compare(reopened, reopened)).toMatchObject({
      sentPreserved: true,
      verdict: "noSignatures",
      reasons: ["noNewSignatures"],
    });
    returned[offset] = 9;
    const damaged = yield* documents.open(returned);
    expect(yield* verification.compare(sent, damaged)).toMatchObject({
      sentPreserved: false,
      verdict: "differentDocument",
      signatures: [{ integrity: "invalid" }],
    });
    expect(yield* verification.verify(damaged)).toMatchObject({
      signatures: [{ integrity: "invalid" }],
    });
  }).pipe(Effect.provide(layer)),
);
