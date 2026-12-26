import { Context, Effect, Layer } from "effect";
import { Digest, Signature } from "effect/crypto";
import { PdfRevisions } from "./engine-internals.js";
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
    const engine = yield* PdfRevisions;
    const services = {
      codecs: yield* Codecs,
      digest: yield* Digest.Digest,
      signature: yield* Signature.Signature,
    };
    return PdfVerification.of({
      verify: (revision, options) =>
        engine.withRevision(
          revision,
          Effect.fnUntraced(function* (source) {
            const signing = yield* source.signing;
            const result = yield* readVerification(
              signing,
              services,
              source.parts,
              options,
              source.hash.checkpoint,
            );
            return {
              signatures: result.signatures,
              ...(result.usageRightsSignatures === undefined
                ? {}
                : { usageRightsSignatures: result.usageRightsSignatures }),
            };
          }),
        ),
      compare: (sent, returned, options) =>
        engine.withRevision(sent, (base) =>
          engine.withRevision(
            returned,
            Effect.fnUntraced(function* (target) {
              const prefix = partsHavePrefix(
                base.parts,
                base.byteLength,
                target.parts,
                target.byteLength,
              );
              return yield* comparePdfRevisionsCore(
                yield* target.signing,
                services,
                prefix,
                base.byteLength,
                target.parts,
                options,
                base.hash.checkpoint,
                base.hash.state,
              );
            }),
          ),
        ),
    });
  }),
);
