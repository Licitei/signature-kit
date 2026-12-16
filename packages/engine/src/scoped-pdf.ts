import { Cause, Effect, Exit, Schema, Scope, Semaphore } from "effect";
import {
  makeObserver,
  currentEvents,
  signFailed,
  toByteBucket,
  toEventErrorCode,
} from "./events.js";
import type { Observer } from "./events.js";
import { LocalError, signingOptions } from "./rpc-signing.js";
import type {
  A1Details,
  A1SessionInfo,
  A1OpenInput,
  A1SessionBinding,
  A1Signer,
  A1SignDocument,
  Handle,
  RevisionRef,
  PdfPreparation,
  PreparationId,
  PdfReceipt,
  WorkerPrepareOptions,
} from "./rpc-signing.js";
import type { PdfOptimizeToTargetResult, PdfSplitResult } from "./rpc.js";
import { PdfCoreOptimizeOptionsSchema } from "./wasm/tool-schemas.js";

type Documents = {
  readonly open: (bytes: Uint8Array) => Effect.Effect<RevisionRef, LocalError>;
  readonly release: (handle: Handle) => Effect.Effect<void, LocalError>;
  readonly export: (handle: Handle) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
};

const settledCodes: ReadonlySet<LocalError["code"]> = new Set([
  "staleHandle",
  "unknownHandle",
  "runtimeClosed",
  "sessionClosed",
  "staleGeneration",
  "preparationUnknown",
]);

export const failures = (exits: ReadonlyArray<Exit.Exit<void>>): Effect.Effect<void> => {
  const [first, ...rest] = exits.flatMap((exit) => (Exit.isFailure(exit) ? [exit.cause] : []));
  return first === undefined
    ? Effect.void
    : Effect.failCause(rest.reduce((all, cause) => Cause.combine(all, cause), first));
};

export const finalizeRelease = <E extends LocalError>(release: Effect.Effect<void, E>) =>
  release.pipe(
    Effect.catch((error) =>
      settledCodes.has(error.code)
        ? Effect.void
        : Effect.logDebug("SignatureKit could not release a scoped resource").pipe(
            Effect.annotateLogs("signatureKit.code", toEventErrorCode(error)),
          ),
    ),
  );

const acquireWithRollback = <A, E, R>(
  create: (rollback: Scope.Scope) => Effect.Effect<A, E, R>,
  release: (value: A) => Effect.Effect<void>,
): Effect.Effect<A, E, R | Scope.Scope> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const rollback = yield* Scope.make();
      const exit = yield* Effect.exit(restore(create(rollback)));
      if (Exit.isFailure(exit)) {
        yield* Scope.close(rollback, exit);
        return yield* Effect.failCause(exit.cause);
      }
      yield* Effect.addFinalizer(() => release(exit.value));
      return exit.value;
    }),
  );

export const PdfFitOptionsSchema = Schema.Struct({
  maxBytes: Schema.Int.check(Schema.isGreaterThan(0)),
  reserveSignature: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  split: Schema.optional(Schema.Boolean),
  options: Schema.optional(PdfCoreOptimizeOptionsSchema),
}).check(
  Schema.makeFilter(
    ({ maxBytes, reserveSignature = 0 }) =>
      reserveSignature < maxBytes || "reserveSignature must leave room below maxBytes",
  ),
);
export type PdfFitOptions = typeof PdfFitOptionsSchema.Type;

export const makeFitPdf = (
  documents: Pick<Documents, "release">,
  optimize: (
    revision: RevisionRef,
    maxBytes: number,
    options: PdfFitOptions["options"],
  ) => Effect.Effect<PdfOptimizeToTargetResult, LocalError>,
  split: (
    revision: RevisionRef,
    plan: { kind: "maxBytes"; maxBytes: number },
  ) => Effect.Effect<PdfSplitResult, LocalError>,
) =>
  Effect.fn(function* (original: RevisionRef, settings: PdfFitOptions) {
    const { options } = settings;
    const maxBytes = settings.maxBytes - (settings.reserveSignature ?? 0);
    if (original.byteLength <= maxBytes)
      return { parts: [{ revision: original, overBudget: false }], achieved: true };
    const release = ({ handle }: RevisionRef) => finalizeRelease(documents.release(handle));

    const { revision } = yield* Effect.acquireRelease(
      optimize(original, maxBytes, options),
      ({ revision }) => release(revision),
    );
    const overBudget = revision.byteLength > maxBytes;
    if (!overBudget || settings.split !== true)
      return { parts: [{ revision, overBudget }], achieved: !overBudget };
    const result = yield* Effect.acquireRelease(
      split(revision, { kind: "maxBytes", maxBytes }),
      ({ revisions }) =>
        Effect.forEach(revisions, (revision) => Effect.exit(release(revision))).pipe(
          Effect.flatMap(failures),
        ),
    );
    const flags = new Set(result.overBudget);
    const parts = result.revisions.map((revision, index) => ({
      revision,
      overBudget: flags.has(index),
    }));
    return { parts, achieved: flags.size === 0 };
  });

export const makeWithA1 =
  <Services>(
    generation: {
      readonly withPermit: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    },
    documents: Omit<Documents, "open"> & {
      readonly open: (
        bytes: Uint8Array,
        rollback: Scope.Scope,
      ) => Effect.Effect<RevisionRef, LocalError>;
    },
    sessions: {
      readonly open: (
        input: A1OpenInput,
        rollback: Scope.Scope,
      ) => Effect.Effect<A1SessionInfo, LocalError>;
      readonly close: (generation: number) => Effect.Effect<void, LocalError>;
      readonly details: (binding: A1SessionBinding) => Effect.Effect<A1Details, LocalError>;
    },
    signatures: {
      readonly prepare: (
        revision: RevisionRef,
        options: WorkerPrepareOptions,
        rollback: Scope.Scope,
      ) => Effect.Effect<PdfPreparation, LocalError, Services>;
      readonly confirm: (id: PreparationId) => Effect.Effect<PdfReceipt, LocalError>;
      readonly release: (id: PreparationId) => Effect.Effect<void, LocalError>;
    },
    observer?: Observer,
  ) =>
  <A, E, R>(input: A1OpenInput, use: (signer: A1Signer<Services>) => Effect.Effect<A, E, R>) =>
    generation.withPermit(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* acquireWithRollback(
            (rollback) => sessions.open(input, rollback),
            ({ generation }) => finalizeRelease(sessions.close(generation)),
          );
          const lock = yield* Semaphore.make(1);
          const { observe } = observer ?? makeObserver(yield* currentEvents);
          const release = ({ handle }: RevisionRef) => finalizeRelease(documents.release(handle));
          const signPdf = Effect.fn(
            function* (request: A1SignDocument) {
              const options = signingOptions(request, session);
              if (options === undefined) return yield* new LocalError({ code: "fieldNotFound" });
              const revision = yield* acquireWithRollback(
                (rollback) => documents.open(request.pdf, rollback),
                release,
              );
              const prepared = yield* acquireWithRollback(
                (rollback) => signatures.prepare(revision, options, rollback),
                ({ preparationId, previewRevision }) =>
                  finalizeRelease(signatures.release(preparationId)).pipe(
                    Effect.ensuring(release(previewRevision)),
                  ),
              );
              const receipt = yield* Effect.acquireRelease(
                signatures.confirm(prepared.preparationId),
                ({ signedRevision }) => release(signedRevision),
              );
              const pdf = yield* documents.export(receipt.signedRevision.handle);
              return { pdf, receipt };
            },
            Effect.scoped,
            (effect, request) =>
              lock.withPermit(
                observe(
                  "pdf.sign",
                  effect,
                  ({ pdf }) => {
                    const appearance = request.appearance;
                    const stamp =
                      appearance?.kind === "stampConfig" ? appearance.config : request.stamp;
                    return {
                      type: "pdf.signed",
                      format: "pades",
                      policy: request.policy ?? "cades",
                      byteBucket: toByteBucket(pdf.byteLength),
                      appearanceKind:
                        appearance?.kind === "stampConfig"
                          ? "stamp"
                          : (appearance?.kind ?? (stamp === undefined ? "none" : "stamp")),
                      stampPreset: typeof stamp === "string" ? stamp : stamp?.preset,
                    };
                  },
                  signFailed("pades"),
                ),
              ),
          );
          yield* Effect.addFinalizer(() => lock.withPermit(Effect.void));
          return yield* use({
            profile: session.profile,
            details: () => sessions.details(session),
            signPdf,
          });
        }),
      ),
    );
