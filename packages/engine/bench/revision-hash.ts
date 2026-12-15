import { Context, Effect, Layer, Redacted } from "effect";
import { Hex } from "effect/encoding";
import { ComposeRuntime } from "../src/compose.js";
import { Codecs } from "../src/wasm/codecs.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "../src/wasm/config.js";
import { PdfTools, SigningPdfCore } from "../src/wasm/pdf-signing-core.js";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  webCryptoLayer,
  pdfEngineLayer,
} from "../src/engine.js";
import { PdfRevisions } from "../src/engine-internals.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import { PdfCore } from "../src/wasm/pdf-core.js";
import { existingField, signatories, trustAt } from "../../../tooling/testing/cosign.js";
import { signingCorpus } from "../../../tooling/testing/pdf-signing-benchmark.js";

const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const start = performance.now();
    const value = yield* effect;
    return { value, ms: performance.now() - start };
  });

const summary = (samples: readonly number[]) => {
  const sorted = [...samples].sort((left, right) => left - right);
  const half = Math.floor(sorted.length / 2);
  const mid = sorted[half] ?? 0;
  return {
    minMs: sorted[0],
    medianMs: sorted.length % 2 === 1 ? mid : (mid + (sorted[half - 1] ?? 0)) / 2,
    trials: sorted.length,
  };
};

const scenario = (
  bytes: Uint8Array<ArrayBuffer>,
  pfx: Uint8Array,
  root: Uint8Array,
  returnedBytes?: Uint8Array,
) =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const engine = yield* PdfRevisions;
    const a1 = yield* A1Sessions;
    const signatures = yield* PdfSignatures;
    const verification = yield* PdfVerification;
    const session = yield* a1.open({
      pfx: Redacted.make(new Uint8Array(pfx)),
      password: Redacted.make("changeit"),
    });
    const source = yield* documents.open(bytes);
    const sent = yield* signatures.addFields(source, signatories);
    yield* documents.digest(sent);
    const options = existingField(session, signatories[0].name);
    const unsent = yield* signatures.prepare(sent, options);
    const receipt = yield* signatures.confirm(unsent.preparationId);
    const second = yield* signatures.prepare(
      receipt.signedRevision,
      existingField(session, signatories[1].name),
    );
    const signed = yield* signatures.confirm(second.preparationId);
    const returned = yield* documents.open(
      returnedBytes ?? (yield* documents.read(signed.signedRevision)),
    );
    const appended = new Uint8Array(2048).fill(7);
    const resume = timed(
      engine.withRevision(sent, (revision) =>
        revision.digest("sha256", appended.subarray(0, 1024), appended.subarray(1024)),
      ),
    );
    const open = Effect.gen(function* () {
      const opened = yield* timed(documents.open(bytes));
      const ready = yield* timed(documents.digest(opened.value));
      yield* documents.release(opened.value.handle);
      return { open: opened.ms, digestReady: opened.ms + ready.ms };
    });
    const prepare = Effect.gen(function* () {
      const prepared = yield* timed(signatures.prepare(sent, options));
      const confirmed = yield* timed(signatures.confirm(prepared.value.preparationId));
      yield* signatures.release(prepared.value.preparationId);
      yield* documents.release(prepared.value.previewRevision.handle);
      yield* documents.release(confirmed.value.signedRevision.handle);
      return { prepare: prepared.ms, confirm: confirmed.ms };
    });
    const compare = timed(
      verification.compare(sent, returned, { trust: [root], at: trustAt }),
    ).pipe(
      Effect.tap(({ value }) =>
        value.verdict === "signedAsExpected" &&
        value.signatures.length === 2 &&
        value.signatures.every(({ trust }) => trust === "trusted")
          ? Effect.void
          : Effect.die(value),
      ),
    );
    return {
      resume,
      open,
      prepare,
      compare,
      exported: documents.read(returned),
    };
  });

export const measureRevisionHash = (pfx: Uint8Array, root: Uint8Array) =>
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const cryptoServices = Layer.merge(webCryptoLayer, Layer.succeed(Codecs, yield* Codecs));
    const input = signingCorpus(core).find(({ name }) => name === "synthetic-21mib");
    if (input === undefined) return yield* Effect.die("Missing the 21 MiB benchmark.");
    const bytes = new Uint8Array(yield* input.pdf);
    const backend = Context.make(PdfCore, core).pipe(
      Context.add(SigningPdfCore, Effect.succeed(core)),
      Context.add(PdfTools, { _tag: "Available", load: Effect.succeed(core) }),
      Context.add(ComposeRuntime, yield* ComposeRuntime),
    );
    const services = Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
      Layer.provideMerge(pdfEngineLayer),
    );
    const checkpointedServices = yield* Layer.build(
      services.pipe(
        Layer.provideMerge(localRuntimeLayer().pipe(Layer.provideMerge(cryptoServices))),
        Layer.provideMerge(Layer.succeedContext(backend)),
      ),
    );
    const withoutCheckpoints = Layer.succeed(
      SigningPdfCore,
      Effect.fail(
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.unsupportedFeature,
          operation: PdfCoreOperationValue.load,
          reason: "Checkpoint hashing is disabled for the full-hash baseline.",
        }),
      ),
    );
    const fullRuntime = yield* Layer.build(
      localRuntimeLayer().pipe(
        Layer.provideMerge(cryptoServices),
        Layer.provide(withoutCheckpoints),
      ),
    );
    const fullServices = yield* Layer.build(
      services.pipe(Layer.provideMerge(Layer.succeedContext(Context.merge(fullRuntime, backend)))),
    );
    const checkpointed = yield* scenario(bytes, pfx, root).pipe(
      Effect.provide(checkpointedServices),
    );
    const returnedBytes = yield* checkpointed.exported;
    const full = yield* scenario(bytes, pfx, root, returnedBytes).pipe(
      Effect.provide(fullServices),
    );

    const native = timed(
      Effect.promise(async () => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))),
    );
    const wasm = timed(core.sha2("sha256", undefined, bytes));
    const trials = new Map<string, number[]>();
    const record = (key: string, ms: number) => {
      const existing = trials.get(key) ?? [];
      existing.push(ms);
      trials.set(key, existing);
    };
    for (const trial of Array.from({ length: 14 }, (_, index) => index)) {
      const variants = [
        { name: "full", run: full },
        { name: "checkpointed", run: checkpointed },
      ];
      for (const { name, run } of trial % 2 === 0 ? variants : variants.reverse()) {
        const opened = yield* run.open;
        const digest = yield* run.resume;
        const prepared = yield* run.prepare;
        const compared = yield* run.compare;
        if (trial < 2) continue;
        record(`${name}.open`, opened.open);
        record(`${name}.openToDigestReady`, opened.digestReady);
        record(`${name}.byteRangeDigest`, digest.ms);
        record(`${name}.prepare`, prepared.prepare);
        record(`${name}.confirm`, prepared.confirm);
        record(`${name}.compare`, compared.ms);
      }
      const methods = [
        { name: "webCrypto", effect: native },
        { name: "wasm", effect: wasm },
      ];
      const results = [];
      for (const { name, effect } of trial % 2 === 0 ? methods : methods.reverse()) {
        const result = yield* effect;
        if (trial >= 2) record(`sha256.${name}`, result.ms);
        results.push(Hex.encode(result.value));
      }
      if (new Set(results).size !== 1)
        return yield* Effect.die("The SHA-256 implementations disagree.");
    }
    return Object.fromEntries(Array.from(trials, ([key, values]) => [key, summary(values)]));
  }).pipe(Effect.scoped);
