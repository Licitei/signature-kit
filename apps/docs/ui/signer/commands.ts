import { Command } from "effect/ui";
import { HtmlFiles } from "effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import {
  A1SessionBinding,
  isDedicatedBuffer,
  LocalError,
  PreparationId,
  RevisionRef,
} from "@signature-kit/engine/rpc";
import type { BatchItem, BatchSnapshot, PdfPrepareOptions } from "@signature-kit/engine/rpc";
import { AutoPlaceSigner, mergePlacementContext } from "@signature-kit/engine/placement";
import { Effect, Layer, Option, Redacted, Schema, Stream } from "effect";
import { captureDocsEvent } from "../analytics";
import { describeError } from "../tool-client";
import { SignerEngine } from "./engine";
import {
  Placement,
  SignerMessage,
  fieldSpec,
  initialDocument,
  signatureFieldName,
  maxLogoBytes,
} from "./state";
import type { BatchItemUpdate, BatchOutcome, ResultState, SignerDocument } from "./state";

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
  needsAttention: "failed",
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
          const opened = yield* engine.use(
            Effect.gen(function* () {
              const client = yield* LocalClient;
              const revision = yield* client.openDocument(file);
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
  { args: { revisions: Schema.Array(RevisionRef), preparations: Schema.Array(PreparationId) } },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ revisions, preparations }) =>
        engine
          .use(
            Effect.gen(function* () {
              const client = yield* LocalClient;
              yield* Effect.forEach(
                preparations,
                (id) => client.releasePdf(id).pipe(Effect.ignore),
                { discard: true },
              );
              yield* Effect.forEach(
                revisions,
                (revision) => client.releaseDocument(revision.handle).pipe(Effect.ignore),
                { discard: true },
              );
            }),
          )
          .pipe(Effect.ignore);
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
  args: { batchId: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ batchId }) =>
        engine.use(LocalClient.use((client) => client.cancelBatch(batchId))).pipe(Effect.ignore);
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
          const opened = yield* engine.use(
            Effect.gen(function* () {
              const client = yield* LocalClient;
              return yield* client.openA1({
                pfx: Redacted.make(isDedicatedBuffer(bytes) ? bytes : new Uint8Array(bytes)),
                password,
              });
            }),
          );
          captureDocsEvent("pdf_signer_certificate_profile_loaded");
          return SignerMessage.LoadedCertificate({
            session: { sessionId: opened.sessionId, generation: opened.generation },
            signerName: opened.profile.subjectName,
          });
        }).pipe(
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
              const preparation = yield* engine.use(
                Effect.gen(function* () {
                  const client = yield* LocalClient;
                  return yield* client.preparePdf(item.revision, {
                    session,
                    field: fieldSpec(item.placement, item.fieldName),
                    appearance,
                    policy,
                  });
                }),
              );
              const page = yield* engine.pageImage(
                group,
                preparation.previewRevision.handle,
                item.placement.page,
              );
              return {
                id: item.id,
                preparationId: preparation.preparationId,
                page: item.placement.page,
                image: page.image,
                incomplete: page.incomplete,
              };
            }),
          );
          return SignerMessage.PreparedPreview({ generation, group, previews });
        }).pipe(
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

type Outcome = typeof BatchOutcome.Type;

const SigningItem = Schema.Struct({ id: Schema.String, preparationId: PreparationId });

export class SignDocuments extends Command.Service<SignDocuments>()("signer/SignDocuments", {
  args: { group: Schema.String, documents: Schema.Array(SigningItem) },
  success: SignerMessage,
  mode: "switch",
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      const sign = (group: string, id: string, preparationId: PreparationId) =>
        engine
          .use(
            Effect.gen(function* () {
              const client = yield* LocalClient;
              const receipt = yield* client.confirmPdf(preparationId);
              return yield* client.exportDocument(receipt.signedRevision.handle);
            }),
          )
          .pipe(
            Effect.flatMap((bytes) =>
              engine.objectUrl(group, new Blob([bytes], { type: "application/pdf" })),
            ),
            Effect.match({
              onSuccess: (url) =>
                SignerMessage.ChangedResult({ update: { id, state: "signed", error: null }, url }),
              onFailure: (error) =>
                SignerMessage.ChangedResult({
                  update: { id, state: "failed", error: describeError(error) },
                  url: null,
                }),
            }),
          );
      return ({ group, documents }) =>
        Stream.fromIterable(documents).pipe(
          Stream.flatMap(({ id, preparationId }) =>
            Stream.concat(
              Stream.succeed(
                SignerMessage.ChangedResult({
                  update: { id, state: "signing", error: null },
                  url: null,
                }),
              ),
              Stream.fromEffect(sign(group, id, preparationId)),
            ),
          ),
          Stream.concat(Stream.succeed(SignerMessage.FinishedSigning())),
          Stream.ensuring(
            engine.use(LocalClient.use((client) => client.closeA1())).pipe(Effect.ignore),
          ),
        );
    }),
  );
}

export class PrepareBatch extends Command.Service<PrepareBatch>()("signer/PrepareBatch", {
  args: {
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
      return ({ session, accent, documents }) =>
        Effect.gen(function* () {
          const [first, ...rest] = documents.map((item) => ({
            itemId: item.id,
            revision: item.revision,
            anchors: { signature: { page: item.placement.page, rect: item.placement.rect } },
          }));
          if (first === undefined) return yield* new LocalError({ code: "batchSelection" });
          const appearance = badge(accent, yield* engine.logo);
          const snapshot = yield* engine.use(
            Effect.gen(function* () {
              const client = yield* LocalClient;
              const prepared = yield* client.prepareBatch({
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
              const [ready, ...others] = prepared.items.flatMap((item) =>
                item.preparation === undefined
                  ? []
                  : [{ itemId: item.itemId, preparationId: item.preparation.preparationId }],
              );
              if (ready === undefined) return prepared;
              return yield* client.confirmBatch(prepared.batchId, [ready, ...others]);
            }),
          );
          return SignerMessage.PreparedBatch({
            batchId: snapshot.batchId,
            items: snapshot.items.map(itemUpdate),
          });
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(SignerMessage.FailedBatch({ reason: describeError(error) })),
          ),
        );
    }),
  );
}

export class RetryBatch extends Command.Service<RetryBatch>()("signer/RetryBatch", {
  args: { batchId: Schema.String, itemIds: Schema.Array(Schema.String) },
  success: SignerMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      return ({ batchId, itemIds }) =>
        Effect.gen(function* () {
          const [first, ...rest] = itemIds;
          if (first === undefined) return yield* new LocalError({ code: "batchSelection" });
          const snapshot = yield* engine.use(
            LocalClient.use((client) => client.retryBatch(batchId, [first, ...rest])),
          );
          return SignerMessage.PreparedBatch({
            batchId: snapshot.batchId,
            items: snapshot.items.map(itemUpdate),
          });
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(SignerMessage.FailedBatch({ reason: describeError(error) })),
          ),
        );
    }),
  );
}

export class WatchBatch extends Command.Service<WatchBatch>()("signer/WatchBatch", {
  args: { batchId: Schema.String, round: Schema.Int, group: Schema.String },
  success: SignerMessage,
  mode: "switch",
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const engine = yield* SignerEngine;
      const outcomes = (group: string, snapshot: BatchSnapshot) =>
        engine.use(
          Effect.gen(function* () {
            const client = yield* LocalClient;
            return yield* Effect.forEach(
              snapshot.items,
              (item): Effect.Effect<Outcome, LocalError> =>
                item.state !== "signed" || item.receipt === undefined
                  ? Effect.succeed({ id: item.itemId, url: null, error: itemUpdate(item).error })
                  : client.exportDocument(item.receipt.signedRevision.handle).pipe(
                      Effect.flatMap((bytes) =>
                        engine.objectUrl(group, new Blob([bytes], { type: "application/pdf" })),
                      ),
                      Effect.map((url) => ({ id: item.itemId, url, error: null })),
                    ),
            );
          }),
        );
      return ({ batchId, group }) =>
        Stream.unwrap(
          engine.use(
            LocalClient.use((client) =>
              Effect.succeed(
                client.batchEvents(batchId).pipe(
                  Stream.flatMap((event) =>
                    event._tag === "itemStateChanged"
                      ? Stream.succeed(
                          SignerMessage.ChangedResult({
                            update: itemUpdate(event.item),
                            url: null,
                          }),
                        )
                      : event._tag === "snapshot"
                        ? Stream.fromIterable(
                            event.snapshot.items.map((item) =>
                              SignerMessage.ChangedResult({ update: itemUpdate(item), url: null }),
                            ),
                          )
                        : Stream.empty,
                  ),
                  Stream.concat(
                    Stream.fromEffect(
                      client.batchSnapshot(batchId).pipe(
                        Effect.flatMap((snapshot) =>
                          outcomes(group, snapshot).pipe(
                            Effect.map((items) =>
                              SignerMessage.FinishedBatch({
                                outcomes: items,
                                failed: snapshot.items.some((item) => item.state !== "signed"),
                              }),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ).pipe(
          Stream.catch((error) =>
            Stream.succeed(SignerMessage.FailedBatch({ reason: describeError(error) })),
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
