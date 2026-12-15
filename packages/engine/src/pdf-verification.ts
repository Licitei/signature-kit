import { Context, Effect, Layer } from "effect";
import { Digest, Signature } from "effect/crypto";
import { Documents } from "./engine.js";
import { DocumentStore, PdfRevisions } from "./engine-internals.js";
import type {
  ComparisonReport,
  LocalError,
  PdfVerificationReport,
  PdfVerifyOptions,
  RevisionRef,
} from "./rpc.js";
import {
  comparePdfRevisionsCore,
  partsHavePrefix,
  readVerification,
} from "./verification-evidence.js";
import { Codecs } from "./wasm/codecs.js";

export class PdfVerification extends Context.Service<
  PdfVerification,
  {
    readonly verify: (
      revision: RevisionRef,
      options?: PdfVerifyOptions,
    ) => Effect.Effect<PdfVerificationReport, LocalError>;
    readonly compare: (
      sent: RevisionRef,
      returned: RevisionRef,
      options?: PdfVerifyOptions,
    ) => Effect.Effect<ComparisonReport, LocalError>;
  }
>()("@signature-kit/engine/PdfVerification") {}

export const pdfVerificationLayer = Layer.effect(
  PdfVerification,
  Effect.gen(function* () {
    const documents = yield* Documents;
    const engine = yield* PdfRevisions;
    const store = yield* DocumentStore;
    const services = {
      codecs: yield* Codecs,
      digest: yield* Digest.Digest,
      signature: yield* Signature.Signature,
    };
    return PdfVerification.of({
      verify: (revision, options) =>
        engine.withRevision(revision, (source) =>
          Effect.gen(function* () {
            const { parts, hash } = yield* store.loadRevision(revision.handle);
            const signing = yield* source.signing;
            const result = yield* readVerification(
              signing,
              services,
              parts,
              options,
              hash.checkpoint,
            );
            return { signatures: result.signatures };
          }),
        ),
      compare: Effect.fn(function* (sent, returned, options) {
        yield* documents.validate(sent);
        const base = yield* store.loadRevision(sent.handle);
        return yield* engine.withRevision(returned, (target) =>
          Effect.gen(function* () {
            const result = yield* store.loadRevision(returned.handle);
            const prefix = partsHavePrefix(
              base.parts,
              base.byteLength,
              result.parts,
              result.byteLength,
            );
            return yield* comparePdfRevisionsCore(
              yield* target.signing,
              services,
              prefix,
              base.byteLength,
              result.parts,
              options,
              base.hash.checkpoint,
              base.hash.state,
            );
          }),
        );
      }),
    });
  }),
);
