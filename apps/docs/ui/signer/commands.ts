import { Command } from "effect/ui";
import { HtmlFiles } from "effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import {
  A1SessionBinding,
  BatchId,
  Handle,
  isDedicatedBuffer,
  LocalError,
  PreparationId,
  RevisionRef,
} from "@signature-kit/engine/rpc";
import type { BatchItem, PdfPrepareOptions } from "@signature-kit/engine/rpc";
import { AutoPlaceSigner, mergePlacementContext } from "@signature-kit/engine/placement";
import { Effect, Layer, Match, Option, Redacted, Ref, Result, Schema, Stream } from "effect";
import { captureDocsEvent } from "../analytics";
import { describeError } from "../tool-client";
import { SignerEngine } from "./engine";
import {
  Placement,
  SignerMessage,
  fieldSpec,
  initialDocument,
  signatureFieldName,
  signedGroup,
  maxLogoBytes,
} from "./state";
import type { BatchItemUpdate, BatchOutcome, ResultState, SignerDocument } from "./state";

const pdfBlob = (bytes: Uint8Array<ArrayBuffer>) => new Blob([bytes], { type: "application/pdf" });

const unreadableFile = "Não foi possível ler o arquivo. Escolha de novo.";

const failure = (error: LocalError | HtmlFiles.FileReadError) =>
  error._tag === "LocalError" ? describeError(error) : unreadableFile;

const badge = (accent: string, logo: Option.Option<Uint8Array>): PdfPrepareOptions["appearance"] =>
  Option.match(logo, {
    onNone: () => ({ kind: "badge", theme: { accent } }),
    onSome: (bytes) => ({ kind: "badge", theme: { accent }, logo: bytes }),
  });

const policy = "icpBrasilAdRbV11";

const SignerItem = Schema.Struct({
  id: Schema.String,
  revision: RevisionRef,
  placement: Placement,
  fieldName: Schema.String,
});

const batchState: Record<BatchItem["state"], ResultState> = {
  pending: "pending",
  ready: "ready",
  needsAttention: "needsAttention",
  queued: "queued",
  signing: "signing",
  signed: "signed",
  failed: "failed",
  cancelled: "cancelled",
  skipped: "cancelled",
};

const itemUpdate = (item: BatchItem): BatchItemUpdate => ({
  id: item.itemId,
  state: batchState[item.state],
  error: item.reason === undefined ? null : describeError(new LocalError({ code: item.reason })),
});

const outcomeOf = (item: BatchItem, retryable = false): BatchOutcome => ({
  ...itemUpdate(item),
  url: null,
  retryable,
});

export class TrackSigner extends Command.Service<TrackSigner>()("signer/TrackSigner", {
  args: {
    event: Schema.String,
    properties: Schema.Record(Schema.String, Schema.Union([Schema.Finite, Schema.String])),
  },
}) {
  static readonly layer = this.toLayer(({ event, properties }) =>
    Effect.sync(() => captureDocsEvent(event, properties)),
  );
}

export class OpenDocuments extends Command.Service<OpenDocuments>()("signer/OpenDocuments", {
  args: {
    files: Schema.Array(Schema.instanceOf(File)),
    render: Schema.Boolean,
    group: Schema.String,
    holder: AutoPlaceSigner,
  },
  success: SignerMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      const open = (file: File, render: boolean, group: string, holder: AutoPlaceSigner) =>
        Effect.gen(function* () {
          const revision = yield* engine.openDocument(file);
          const opened = yield* engine.use(
            Effect.gen(function* () {
              const client = yield* LocalClient;
              const first = yield* client.pdfPlacementContext(revision, [0]);
              const last = Math.max(first.pages.length - 1, 0);
              const context =
                last === 0
                  ? first
                  : mergePlacementContext(
                      first,
                      yield* client.pdfPlacementContext(revision, [last]),
                    );
              const fields = yield* client.pdfSignatureFields(revision);
              return {
                revision,
                context,
                scanned: last === 0 ? [0] : [0, last],
                fieldNames: [
                  ...fields.fields.map((field) => field.name),
                  ...(fields.otherNames ?? []),
                ],
              };
            }),
          );
          const pages = render
            ? yield* Effect.forEach(opened.context.pages, (page) =>
                engine.pageImage(group, opened.revision.handle, page.pageIndex),
              )
            : [];
          const document: SignerDocument = initialDocument(
            {
              id: opened.revision.handle,
              name: file.name,
              revision: opened.revision,
              context: opened.context,
              scanned: opened.scanned,
              fieldNames: opened.fieldNames,
              pages,
              placement: null,
              auto: null,
              suggestions: [],
              summary: null,
              preview: null,
            },
            holder,
          );
          return document;
        });
      return ({ files, render, group, holder }) =>
        Effect.gen(function* () {
          captureDocsEvent("pdf_signer_pdfs_selected", { document_count: files.length });
          const documents = yield* Effect.forEach(files, (file) =>
            open(file, render, group, holder),
          );
          captureDocsEvent("pdf_signer_pdfs_loaded", {
            failed_count: 0,
            loaded_count: documents.length,
            selected_count: files.length,
          });
          return SignerMessage.LoadedDocuments({ group, documents });
        }).pipe(
          Effect.scoped,
          Effect.catch((error) =>
            engine.revoke(group).pipe(
              Effect.tap(() =>
                Effect.sync(() =>
                  captureDocsEvent("pdf_signer_pdfs_loaded", {
                    failed_count: files.length,
                    loaded_count: 0,
                    selected_count: files.length,
                  }),
                ),
              ),
              Effect.as(SignerMessage.FailedDocuments({ group, reason: failure(error) })),
            ),
          ),
          Effect.onInterrupt(() => engine.revoke(group)),
        );
    }),
  );
}

export class LoadPageText extends Command.Service<LoadPageText>()("signer/LoadPageText", {
  args: { id: Schema.String, revision: RevisionRef, page: Schema.Int },
  success: SignerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ id, revision, page }) =>
        engine.use(LocalClient.use((client) => client.pdfPlacementContext(revision, [page]))).pipe(
          Effect.match({
            onSuccess: (context) => SignerMessage.LoadedPageText({ id, pages: [page], context }),
            onFailure: () => SignerMessage.FailedPageText({ id, page }),
          }),
        );
    }),
  );
}

export class ReleaseDocuments extends Command.Service<ReleaseDocuments>()(
  "signer/ReleaseDocuments",
  { args: { documents: Schema.Array(Handle), previews: Schema.Array(Handle) } },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ documents, previews }) =>
        engine.releasePreviews(previews).pipe(Effect.andThen(engine.releaseDocuments(documents)));
    }),
  );
}

export class RevokeUrls extends Command.Service<RevokeUrls>()("signer/RevokeUrls", {
  args: { groups: Schema.Array(Schema.String), urls: Schema.Array(Schema.String) },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ groups, urls }) =>
        Effect.forEach(groups, engine.revoke, { discard: true }).pipe(
          Effect.andThen(engine.release(urls)),
        );
    }),
  );
}

export class CancelBatch extends Command.Service<CancelBatch>()("signer/CancelBatch", {
  args: { batchId: BatchId },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ batchId }) =>
        engine.use(LocalClient.use((client) => client.cancelBatch(batchId))).pipe(Effect.ignore);
    }),
  );
}

export class ReleaseAttempt extends Command.Service<ReleaseAttempt>()("signer/ReleaseAttempt", {
  args: { attempt: Schema.Int, session: Schema.NullOr(A1SessionBinding) },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ attempt, session }) =>
        engine
          .releaseAttempt(attempt)
          .pipe(Effect.andThen(session === null ? Effect.void : engine.closeSession(session)));
    }),
  );
}

export class ReleaseSession extends Command.Service<ReleaseSession>()("signer/ReleaseSession", {
  args: { session: A1SessionBinding },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ session }) => engine.closeSession(session);
    }),
  );
}

export class StageCertificate extends Command.Service<StageCertificate>()(
  "signer/StageCertificate",
  { args: { file: Schema.instanceOf(File) } },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ file }) =>
        engine
          .stageCertificate(file)
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => captureDocsEvent("pdf_signer_certificate_selected")),
            ),
          );
    }),
  );
}

export class OpenCertificate extends Command.Service<OpenCertificate>()("signer/OpenCertificate", {
  args: { password: Schema.Redacted(Schema.String) },
  success: SignerMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ password }) =>
        Effect.gen(function* () {
          const staged = yield* engine.certificate;
          if (Option.isNone(staged))
            return SignerMessage.FailedCertificate({
              reason: "Escolha o arquivo do certificado A1 (.pfx ou .p12).",
            });
          captureDocsEvent("pdf_signer_certificate_profile_started");
          const bytes = yield* HtmlFiles.readAsBytes(staged.value).pipe(
            Effect.tapError(() =>
              Effect.sync(() =>
                captureDocsEvent("pdf_signer_certificate_failed", { phase: "read_file" }),
              ),
            ),
          );
          captureDocsEvent("pdf_signer_certificate_loaded");
          const opened = yield* engine.openSession({
            pfx: Redacted.make(isDedicatedBuffer(bytes) ? bytes : new Uint8Array(bytes)),
            password,
          });
          captureDocsEvent("pdf_signer_certificate_profile_loaded");
          return SignerMessage.LoadedCertificate({
            session: { sessionId: opened.sessionId, generation: opened.generation },
            fingerprint: opened.profile.fingerprintSha256,
            signerName: opened.profile.subjectName,
          });
        }).pipe(
          Effect.scoped,
          Effect.catch((error) =>
            Effect.sync(() => {
              captureDocsEvent("pdf_signer_certificate_profile_failed");
              return SignerMessage.FailedCertificate({ reason: failure(error) });
            }),
          ),
        );
    }),
  );
}

const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export class StageLogo extends Command.Service<StageLogo>()("signer/StageLogo", {
  args: { file: Schema.NullOr(Schema.instanceOf(File)) },
  success: SignerMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ file }) =>
        Effect.gen(function* () {
          if (file === null) {
            yield* engine.stageLogo(Option.none());
            return SignerMessage.ClearedLogo();
          }
          const bytes = yield* HtmlFiles.readAsBytes(file);
          if (
            bytes.byteLength === 0 ||
            bytes.byteLength > maxLogoBytes ||
            pngSignature.some((byte, index) => bytes[index] !== byte)
          )
            return SignerMessage.FailedLogo({ reason: "Use um arquivo PNG de até 256 KB." });
          yield* engine.stageLogo(Option.some(bytes));
          return SignerMessage.StagedLogo({ name: file.name });
        }).pipe(Effect.orElseSucceed(() => SignerMessage.FailedLogo({ reason: unreadableFile })));
    }),
  );
}

export class PreparePreview extends Command.Service<PreparePreview>()("signer/PreparePreview", {
  args: {
    generation: Schema.Int,
    group: Schema.String,
    session: A1SessionBinding,
    accent: Schema.String,
    documents: Schema.Array(SignerItem),
  },
  success: SignerMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ generation, group, session, accent, documents }) =>
        Effect.gen(function* () {
          const appearance = badge(accent, yield* engine.logo);
          const previews = yield* Effect.forEach(documents, (item) =>
            Effect.gen(function* () {
              const preparation = yield* engine.preparePdf(item.revision, {
                session,
                field: fieldSpec(item.placement, item.fieldName),
                appearance,
                policy,
              });
              const page = yield* engine.pageImage(
                group,
                preparation.previewRevision.handle,
                item.placement.page,
              );
              return {
                id: item.id,
                preparationId: preparation.preparationId,
                previewHandle: preparation.previewRevision.handle,
                page: item.placement.page,
                image: page.image,
                incomplete: page.incomplete,
              };
            }),
          );
          return SignerMessage.PreparedPreview({ generation, group, previews });
        }).pipe(
          Effect.scoped,
          Effect.catch((error) =>
            engine
              .revoke(group)
              .pipe(
                Effect.as(
                  SignerMessage.FailedPreview({ generation, reason: describeError(error) }),
                ),
              ),
          ),
          Effect.onInterrupt(() => engine.revoke(group)),
        );
    }),
  );
}

const SigningItem = Schema.Struct({
  id: Schema.String,
  preparationId: PreparationId,
  previewHandle: Handle,
});

const byPreparation = (documents: ReadonlyArray<typeof SigningItem.Type>) =>
  [
    ...documents
      .reduce(
        (groups, item) =>
          groups.set(item.preparationId, [...(groups.get(item.preparationId) ?? []), item.id]),
        new Map<PreparationId, ReadonlyArray<string>>(),
      )
      .entries(),
  ].map(([preparationId, ids]) => ({ preparationId, ids }));

export class SignDocuments extends Command.Service<SignDocuments>()("signer/SignDocuments", {
  args: {
    attempt: Schema.Int,
    session: A1SessionBinding,
    documents: Schema.Array(SigningItem),
  },
  success: SignerMessage,
  mode: "switch",
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      const sign = (group: string, preparationId: PreparationId) =>
        engine
          .use(
            Effect.gen(function* () {
              const client = yield* LocalClient;
              const receipt = yield* client.confirmPdf(preparationId);
              return yield* Effect.acquireUseRelease(
                Effect.succeed(receipt.signedRevision.handle),
                (handle) => client.exportDocument(handle),
                (handle) => client.releaseDocument(handle).pipe(Effect.ignore),
              );
            }),
          )
          .pipe(
            Effect.flatMap((bytes) => engine.objectUrl(group, pdfBlob(bytes))),
            Effect.result,
          );
      return ({ attempt, session, documents }) =>
        Stream.unwrap(
          engine
            .beginAttempt(attempt, session)
            .pipe(Effect.as(Stream.fromIterable(byPreparation(documents)))),
        ).pipe(
          Stream.flatMap(({ preparationId, ids }) =>
            Stream.concat(
              Stream.fromIterable(
                ids.map((id) =>
                  SignerMessage.ChangedResult({
                    attempt,
                    update: { id, state: "signing", error: null },
                    url: null,
                  }),
                ),
              ),
              Stream.fromEffect(sign(signedGroup(attempt), preparationId)).pipe(
                Stream.flatMap((signed) =>
                  Stream.fromIterable(
                    ids.map((id) =>
                      Result.isSuccess(signed)
                        ? SignerMessage.ChangedResult({
                            attempt,
                            update: { id, state: "signed", error: null },
                            url: signed.success,
                          })
                        : SignerMessage.ChangedResult({
                            attempt,
                            update: { id, state: "failed", error: describeError(signed.failure) },
                            url: null,
                          }),
                    ),
                  ),
                ),
              ),
            ),
          ),
          Stream.concat(Stream.succeed(SignerMessage.FinishedSigning({ attempt }))),
          Stream.ensuring(
            engine
              .releasePreviews(documents.map((item) => item.previewHandle))
              .pipe(Effect.andThen(engine.releaseAttempt(attempt))),
          ),
        );
    }),
  );
}

export class PrepareBatch extends Command.Service<PrepareBatch>()("signer/PrepareBatch", {
  args: {
    attempt: Schema.Int,
    session: A1SessionBinding,
    accent: Schema.String,
    documents: Schema.Array(SignerItem),
  },
  success: SignerMessage,
  mode: "switch",
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ attempt, session, accent, documents }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* engine.beginAttempt(attempt, session);
            const [first, ...rest] = documents.map((item) => ({
              itemId: item.id,
              revision: item.revision,
              anchors: { signature: { page: item.placement.page, rect: item.placement.rect } },
            }));
            if (first === undefined) return yield* new LocalError({ code: "batchSelection" });
            const appearance = badge(accent, yield* engine.logo);
            const prepared = yield* engine.prepareBatch(attempt, {
              documents: [first, ...rest],
              session,
              template: {
                field: {
                  kind: "anchor",
                  name: documents[0]?.fieldName ?? signatureFieldName,
                  anchor: "signature",
                },
                appearance,
                policy,
              },
            });
            const adopted = Stream.succeed(
              SignerMessage.AdoptedBatch({
                attempt,
                batchId: prepared.batchId,
                items: prepared.items.map(itemUpdate),
              }),
            );
            return Match.value(prepared.state).pipe(
              Match.when("reviewing", () => {
                const [ready, ...others] = prepared.items.flatMap((item) =>
                  item.preparation === undefined
                    ? []
                    : [{ itemId: item.itemId, preparationId: item.preparation.preparationId }],
                );
                return ready === undefined
                  ? Stream.fromEffect(
                      engine.releaseAttempt(attempt).pipe(
                        Effect.as(
                          SignerMessage.FinishedBatch({
                            attempt,
                            outcomes: prepared.items.map((item) => outcomeOf(item)),
                          }),
                        ),
                      ),
                    )
                  : Stream.concat(
                      adopted,
                      Stream.unwrap(
                        engine
                          .use(
                            LocalClient.use((client) =>
                              client.confirmBatch(prepared.batchId, [ready, ...others]),
                            ),
                          )
                          .pipe(
                            Effect.match({
                              onSuccess: () => Stream.empty,
                              onFailure: (error) =>
                                Stream.succeed(
                                  SignerMessage.FailedConfirmation({
                                    attempt,
                                    reason: describeError(error),
                                  }),
                                ),
                            }),
                          ),
                      ),
                    );
              }),
              Match.whenOr("preparing", "confirming", "draining", () => adopted),
              Match.whenOr("completed", "cancelled", "failed", () => adopted),
              Match.exhaustive,
            );
          }),
        ).pipe(
          Stream.catch((error) =>
            Stream.succeed(SignerMessage.FailedBatch({ attempt, reason: describeError(error) })),
          ),
        );
    }),
  );
}

export class RetryBatch extends Command.Service<RetryBatch>()("signer/RetryBatch", {
  args: { attempt: Schema.Int, batchId: BatchId, itemIds: Schema.Array(Schema.String) },
  success: SignerMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ attempt, batchId, itemIds }) =>
        Effect.gen(function* () {
          const [first, ...rest] = itemIds;
          if (first === undefined) return yield* new LocalError({ code: "batchSelection" });
          const snapshot = yield* engine.use(
            LocalClient.use((client) => client.retryBatch(batchId, [first, ...rest])),
          );
          return SignerMessage.AdoptedBatch({
            attempt,
            batchId: snapshot.batchId,
            items: snapshot.items.map(itemUpdate),
          });
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(SignerMessage.FailedBatch({ attempt, reason: describeError(error) })),
          ),
        );
    }),
  );
}

type Exported = Pick<BatchOutcome, "state" | "url" | "error">;

export class WatchBatch extends Command.Service<WatchBatch>()("signer/WatchBatch", {
  args: {
    attempt: Schema.Int,
    batchId: BatchId,
    exported: Schema.Array(Schema.String),
  },
  success: SignerMessage,
  mode: "switch",
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      const exportSigned = (attempt: number, handle: Handle) =>
        engine.use(LocalClient.use((client) => client.exportDocument(handle))).pipe(
          Effect.flatMap((bytes) => engine.objectUrl(signedGroup(attempt), pdfBlob(bytes))),
          Effect.match({
            onSuccess: (url): Exported => ({ state: "signed", url, error: null }),
            onFailure: (error): Exported => ({
              state: "exportFailed",
              url: null,
              error: describeError(error),
            }),
          }),
        );
      return ({ attempt, batchId, exported }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const files = yield* Ref.make<ReadonlyMap<Handle, Exported>>(new Map());
            const fileOf = (handle: Handle) =>
              Ref.get(files).pipe(
                Effect.flatMap((known) => {
                  const file = known.get(handle);
                  return file === undefined
                    ? exportSigned(attempt, handle).pipe(
                        Effect.tap((made) =>
                          Ref.update(files, (current) => new Map(current).set(handle, made)),
                        ),
                      )
                    : Effect.succeed(file);
                }),
              );
            const settle = (item: BatchItem) =>
              item.receipt === undefined || exported.includes(item.itemId)
                ? Effect.succeed(outcomeOf(item))
                : fileOf(item.receipt.signedRevision.handle).pipe(
                    Effect.map((file): BatchOutcome => ({
                      id: item.itemId,
                      retryable: false,
                      ...file,
                    })),
                  );
            return yield* engine.use(
              LocalClient.use((client) =>
                Effect.succeed(
                  client.batchEvents(batchId).pipe(
                    Stream.flatMap((event) =>
                      Match.valueTags(event, {
                        itemStateChanged: ({ item }) => Stream.succeed(item),
                        snapshot: ({ snapshot }) => Stream.fromIterable(snapshot.items),
                        progress: () => Stream.empty,
                        batchStateChanged: () => Stream.empty,
                      }),
                    ),
                    Stream.buffer({ capacity: "unbounded" }),
                    Stream.mapEffect((item) =>
                      settle(item).pipe(
                        Effect.map(({ id, state, error, url }) =>
                          SignerMessage.ChangedResult({
                            attempt,
                            update: { id, state, error },
                            url,
                          }),
                        ),
                      ),
                    ),
                    Stream.concat(
                      Stream.fromEffect(
                        client.batchSnapshot(batchId).pipe(
                          Effect.flatMap((snapshot) =>
                            Effect.forEach(snapshot.items, (item) =>
                              settle(item).pipe(
                                Effect.map((outcome) => ({
                                  ...outcome,
                                  retryable:
                                    snapshot.state === "completed" && item.state === "failed",
                                })),
                              ),
                            ),
                          ),
                          Effect.map((outcomes) =>
                            SignerMessage.FinishedBatch({ attempt, outcomes }),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            );
          }),
        ).pipe(
          Stream.catch((error) =>
            Stream.succeed(SignerMessage.FailedBatch({ attempt, reason: describeError(error) })),
          ),
        );
    }),
  );
}

export class DownloadSigned extends Command.Service<DownloadSigned>()("signer/DownloadSigned", {
  args: { files: Schema.Array(Schema.Struct({ url: Schema.String, name: Schema.String })) },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ files }) =>
        Effect.forEach(
          files,
          ({ url, name }) =>
            engine
              .file(url, name)
              .pipe(
                Effect.flatMap(
                  Option.match({ onNone: () => Effect.void, onSome: HtmlFiles.download }),
                ),
              ),
          { discard: true },
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() =>
              captureDocsEvent("pdf_signer_signed_pdf_downloaded", {
                document_count: files.length,
              }),
            ),
          ),
          Effect.ignore,
        );
    }),
  );
}

export const signerCommandsLayer = Layer.mergeAll(
  TrackSigner.layer,
  OpenDocuments.layer,
  LoadPageText.layer,
  ReleaseDocuments.layer,
  RevokeUrls.layer,
  CancelBatch.layer,
  ReleaseAttempt.layer,
  ReleaseSession.layer,
  StageCertificate.layer,
  OpenCertificate.layer,
  StageLogo.layer,
  PreparePreview.layer,
  SignDocuments.layer,
  PrepareBatch.layer,
  RetryBatch.layer,
  WatchBatch.layer,
  DownloadSigned.layer,
);
