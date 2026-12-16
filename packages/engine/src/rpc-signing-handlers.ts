import { Context, Effect, Exit, Layer, Redacted, Ref } from "effect";
import { a1Details, readA1Certificate } from "./a1-raw.js";
import { Batches } from "./batches.js";
import type { ComposeFont } from "./composition/schemas.js";
import { fontKey } from "./contracts/fonts.js";
import {
  type Handle,
  type ObservabilityConfig,
  type PreparationId,
  PROTOCOL_VERSION,
  protocolMismatchError,
  type RevisionRef,
  SigningRpcs,
  type ToolMethod,
} from "./contracts/signing.js";
import { A1Sessions } from "./a1-sessions.js";
import { Documents } from "./documents.js";
import { LocalRuntime } from "./engine.js";
import { PdfEngine } from "./pdf-engine.js";
import { PdfSignatures, StampResolver } from "./pdf-signatures.js";
import { releaseCreated, releaseOnInterrupt, rollbackOnInterrupt } from "./rpc-ownership.js";
import * as Traced from "./tracing.js";

export class RegisteredFonts extends Context.Service<
  RegisteredFonts,
  Ref.Ref<ReadonlyMap<string, ComposeFont>>
>()("@signature-kit/engine/RegisteredFonts") {}

export const registeredFontsLayer = Layer.effect(
  RegisteredFonts,
  Ref.make<ReadonlyMap<string, ComposeFont>>(new Map()),
);

export class ServerPlatform extends Context.Service<
  ServerPlatform,
  {
    readonly offscreenCanvas: boolean;
    readonly installObservability: (config: ObservabilityConfig) => Effect.Effect<void>;
  }
>()("@signature-kit/engine/ServerPlatform") {}

type Claim = {
  readonly pending: number;
  readonly delivered: boolean;
  readonly orphan?: Handle | undefined;
};

const wipePfx = (pfx: Redacted.Redacted<Uint8Array>) =>
  Effect.sync(() => Redacted.value(pfx).fill(0));

export const signingHandlersLayer = (
  capabilities: ReadonlyArray<ToolMethod>,
  validationNetwork: boolean | undefined,
) =>
  SigningRpcs.toLayer(
    Effect.gen(function* () {
      const { instanceId } = yield* LocalRuntime;
      const documents = yield* Documents;
      const a1 = yield* A1Sessions;
      const resolve = yield* StampResolver;
      const pdf = yield* PdfEngine;
      const signatures = yield* PdfSignatures;
      const batches = yield* Batches;
      const platform = yield* ServerPlatform;
      const fonts = yield* RegisteredFonts;
      const claims = yield* Ref.make<ReadonlyMap<PreparationId, Claim>>(new Map());
      const claim = (preparationId: PreparationId, change: (claim: Claim) => Claim) =>
        Ref.modify(
          claims,
          (current): readonly [Handle | undefined, ReadonlyMap<PreparationId, Claim>] => {
            const next = new Map(current);
            const updated = change(current.get(preparationId) ?? { pending: 0, delivered: false });
            if (updated.pending > 0 || updated.delivered) next.set(preparationId, updated);
            else next.delete(preparationId);
            return [updated.pending > 0 || updated.delivered ? undefined : updated.orphan, next];
          },
        );
      const keepRevision = <E, R>(create: Effect.Effect<RevisionRef, E, R>, input?: RevisionRef) =>
        releaseOnInterrupt(create, releaseCreated(documents, input?.handle));
      return SigningRpcs.of({
        Hello: Effect.fn(function* ({ version, init }) {
          if (version !== PROTOCOL_VERSION) return yield* protocolMismatchError;
          if (init?.fonts !== undefined)
            yield* Ref.set(fonts, new Map(init.fonts.map((font) => [fontKey(font), font])));
          if (init !== undefined) yield* platform.installObservability(init.observability ?? {});
          return {
            instanceId,
            capabilities,
            offscreenCanvas: capabilities.includes("PdfRenderPage") && platform.offscreenCanvas,
            onlineValidation: capabilities.includes("PdfValidate") && validationNetwork === true,
            version: PROTOCOL_VERSION,
          };
        }, Traced.withSpan("local.hello")),
        Prewarm: () => signatures.prewarm,
        DocumentsOpenBlob: ({ blob }) => keepRevision(documents.openBlob(blob)),
        DocumentsOpen: ({ bytes }) => keepRevision(documents.open(bytes, { transfer: true })),
        DocumentsExport: ({ handle }) => documents.export(handle),
        DocumentsExportZip: ({ entries, timestamp, defaultCompression, forceZip64 }) =>
          documents.exportZip(entries, {
            ...(timestamp === undefined ? {} : { timestamp }),
            ...(defaultCompression === undefined ? {} : { defaultCompression }),
            ...(forceZip64 === undefined ? {} : { forceZip64 }),
          }),
        DocumentsDigest: ({ revision }) => documents.digest(revision),
        DocumentsRelease: ({ handle }) => documents.release(handle),
        PdfInspect: ({ handle }) => pdf.inspect(handle),
        A1Open: (request) =>
          releaseOnInterrupt(a1.open(request), ({ generation }) => a1.close(generation)).pipe(
            Effect.ensuring(wipePfx(request.pfx)),
          ),
        A1Read: ({ pfx, password, validateValidity }) =>
          Effect.map(
            readA1Certificate({ pfx: Redacted.value(pfx), password, validateValidity }),
            ({ profile }) => a1Details(profile),
          ).pipe(Effect.ensuring(wipePfx(pfx))),
        A1Close: ({ generation }) => a1.close(generation),
        A1Details: ({ session }) => a1.details(session),
        PdfSignatureFields: ({ revision }) => signatures.fields(revision),
        PdfAddSignatureFields: ({ revision, fields }) =>
          keepRevision(signatures.addFields(revision, fields), revision),
        PdfPlacementContext: ({ revision, pageIndexes }) =>
          signatures.placementContext(revision, pageIndexes),
        PdfAddValidationData: ({ revision, evidence }) =>
          keepRevision(signatures.addValidationData(revision, evidence), revision),
        PdfPrepareDocumentTimestamp: ({ revision }) =>
          signatures
            .prepareDocumentTimestamp(revision)
            .pipe(Effect.map((bytes) => new Uint8Array(bytes))),
        PdfAddDocumentTimestamp: ({ revision, token }) =>
          keepRevision(signatures.addDocumentTimestamp(revision, token), revision),
        PdfStampFacts: ({ session }) => signatures.stampFacts(session),
        PdfPrepare: Effect.fn(function* ({ revision, options }) {
          const stamp = yield* resolve(revision, options);
          return yield* rollbackOnInterrupt((rollback) =>
            signatures.prepare(revision, stamp, undefined, rollback),
          );
        }),
        PdfConfirm: ({ preparationId }) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              yield* claim(preparationId, (held) => ({ ...held, pending: held.pending + 1 }));
              const receipt = yield* Effect.exit(signatures.confirm(preparationId));
              const delivered = Exit.isSuccess(receipt)
                ? yield* Effect.exit(restore(Effect.void))
                : Exit.void;
              const orphan = yield* claim(preparationId, (held) => ({
                pending: held.pending - 1,
                delivered: held.delivered || (Exit.isSuccess(receipt) && Exit.isSuccess(delivered)),
                orphan: Exit.isSuccess(receipt) ? receipt.value.signedRevision.handle : held.orphan,
              }));
              if (orphan !== undefined)
                yield* Effect.ignore(
                  signatures.release(preparationId).pipe(Effect.andThen(documents.release(orphan))),
                );
              if (Exit.isFailure(delivered)) return yield* Effect.failCause(delivered.cause);
              return yield* receipt;
            }),
          ),
        PdfRelease: ({ preparationId }) =>
          signatures.release(preparationId).pipe(
            Effect.andThen(
              Ref.update(claims, (current) => {
                const next = new Map(current);
                next.delete(preparationId);
                return next;
              }),
            ),
          ),
        BatchPrepare: (input) =>
          releaseOnInterrupt(batches.prepare(input), ({ batchId }) =>
            batches.cancel(batchId).pipe(Effect.andThen(batches.release(batchId))),
          ),
        BatchConfirm: ({ batchId, selection }) => batches.confirm(batchId, selection),
        BatchCancel: ({ batchId }) => batches.cancel(batchId),
        BatchRetry: ({ batchId, itemIds }) => batches.retry(batchId, itemIds),
        BatchSnapshot: ({ batchId }) => batches.snapshot(batchId),
        BatchEvents: ({ batchId }) => batches.events(batchId),
        BatchRelease: ({ batchId }) => batches.release(batchId),
      });
    }),
  );
