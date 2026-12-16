import { Context, Effect, Layer, Redacted, Ref } from "effect";
import { a1Details, readA1Certificate } from "./a1-raw.js";
import { Batches } from "./batches.js";
import type { ComposeFont } from "./composition/schemas.js";
import { fontKey } from "./contracts/fonts.js";
import {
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
      const delivered = yield* Ref.make<ReadonlySet<PreparationId>>(new Set());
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
          releaseOnInterrupt(signatures.confirm(preparationId), ({ signedRevision }) =>
            Effect.flatMap(Ref.get(delivered), (receipts) =>
              receipts.has(preparationId)
                ? Effect.void
                : signatures
                    .release(preparationId)
                    .pipe(Effect.andThen(documents.release(signedRevision.handle))),
            ),
          ).pipe(
            Effect.tap(() =>
              Ref.update(delivered, (receipts) => new Set(receipts).add(preparationId)),
            ),
          ),
        PdfRelease: ({ preparationId }) =>
          signatures.release(preparationId).pipe(
            Effect.andThen(
              Ref.update(delivered, (receipts) => {
                const next = new Set(receipts);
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
