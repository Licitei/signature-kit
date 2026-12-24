import { Effect, Option, Ref, Semaphore } from "effect";
import type { A1Hash } from "../a1-certificate.js";
import { byteParts } from "../byte-input.js";
import { digestAlgorithm } from "../crypto/config.js";
import * as Traced from "../tracing.js";
import {
  PDF_CORE_MAX_PDF_BYTES,
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreOperationValue,
} from "./config.js";
import type { PdfCoreOperation } from "./config.js";
import type { BlockReader } from "./pdf-result.js";
import type { PdfWasmRuntime } from "./pdf-runtime.js";
import type { SigningCore, SigningSource, SigningOperations } from "./pdf-signing-operations.js";
import type {
  PdfCoreSigningSession,
  PdfCoreSigningVerificationSession,
} from "./pdf-signing-session.js";

export const makeOpenSigningDocument = (
  core: SigningCore,
  runtime: PdfWasmRuntime,
  operations: SigningOperations,
  webCrypto: Crypto,
) => {
  const {
    exclusive,
    wasmCall,
    wasmRelease,
    holds,
    corrupt,
    writeInput,
    ensureLive,
    copyPages,
    resultBlock,
    decodeResult,
  } = runtime;
  const {
    signatures,
    signatureFields,
    addFields,
    runFindText,
    prepareSignatureUpdate,
    revisionChanges,
    readValidationData,
    addValidationData,
    prepareDocumentTimestamp,
    signingCall,
  } = operations;

  const openSigningDocument = Effect.fnUntraced(function* (
    parts: ReadonlyArray<Uint8Array>,
    spareBytes = 0,
  ) {
    const operation = PdfCoreOperationValue.openSigningDocument;
    const { totalLength: length, write } = byteParts(parts);
    const spare = Number.isSafeInteger(spareBytes) && spareBytes > 0 ? spareBytes : 0;
    const allocation = yield* exclusive.withPermit(
      Effect.acquireRelease(
        (length === 0
          ? Effect.fail(
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.invalidPdf,
                operation,
              }),
            )
          : length + spare > PDF_CORE_MAX_PDF_BYTES
            ? Effect.fail(
                new PdfCoreError({
                  code: PdfCoreErrorCodeValue.limitExceeded,
                  operation,
                }),
              )
            : wasmCall(operation, () => core.pdf_core_signing_open(length, spare) >>> 0)
        ).pipe(
          Effect.filterOrFail(
            (handle) => handle !== 0,
            () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.memoryExhausted,
                operation,
              }),
          ),
        ),
        (handle) => wasmRelease(() => core.pdf_core_signing_close(handle)),
      ).pipe(
        Effect.flatMap((handle) =>
          wasmCall(operation, () => ({
            handle,
            pointer: core.pdf_core_signing_buffer(handle) >>> 0,
          })),
        ),
        Effect.filterOrElse(
          ({ pointer }) => holds(pointer, length + spare),
          () => corrupt(operation),
        ),
        Effect.tap((allocated) =>
          writeInput(operation, () =>
            write(new Uint8Array(core.memory.buffer, allocated.pointer, length)),
          ),
        ),
        Traced.withSpan(
          "pdfCore.wasm.copyIn",
          {
            attributes: {
              "signature_kit.wasm.input_bytes": length,
              "signature_kit.pdf_core.operation": operation,
            },
          },
          { captureStackTrace: false },
        ),
      ),
    );
    const input = { pointer: allocation.pointer, length };

    const lock = yield* Semaphore.make(1);
    const closed = yield* Ref.make(false);
    yield* Effect.addFinalizer(() => lock.withPermit(Ref.set(closed, true)));
    const live = <A, E>(attempted: PdfCoreOperation, effect: Effect.Effect<A, E>) =>
      exclusive.withPermit(
        lock.withPermit(
          Effect.suspend<A, PdfCoreError | E, never>(() =>
            Ref.getUnsafe(closed)
              ? Effect.fail(
                  new PdfCoreError({ code: PdfCoreErrorCodeValue.documentClosed, operation }),
                )
              : Effect.andThen(ensureLive(attempted), effect),
          ),
        ),
      );

    const residentRead: BlockReader = (operation, entry, flags, indexes, decode) =>
      Effect.scoped(
        Effect.gen(function* () {
          const pages = yield* copyPages(operation, indexes);
          const block = yield* resultBlock(operation, () =>
            entry(input.pointer, length, flags, pages.pointer, pages.count),
          );
          return yield* decodeResult(operation, block, decode);
        }),
      );
    const resident: SigningSource = () =>
      Effect.succeed({ pointer: 0, length: allocation.handle, bytes: length });
    const digestUpdate = (hash: A1Hash, before: Uint8Array, after: Uint8Array) =>
      live(
        PdfCoreOperationValue.sha2,
        Effect.gen(function* () {
          const { totalLength, write } = byteParts([before, after]);
          if (totalLength > spare) return Option.none<Uint8Array>();
          yield* writeInput(operation, () =>
            write(new Uint8Array(core.memory.buffer, input.pointer + input.length, totalLength)),
          );
          return yield* Effect.tryPromise({
            try: () =>
              webCrypto.subtle.digest(
                digestAlgorithm(hash).name,
                new Uint8Array(core.memory.buffer, input.pointer, input.length + totalLength),
              ),
            catch: () =>
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.invalidOptions,
                operation,
                reason: "The digest algorithm is not supported by WebCrypto.",
              }),
          }).pipe(Effect.map((digest) => Option.some(new Uint8Array(digest))));
        }),
      );
    const withAppendix = <A, E>(
      appendix: Uint8Array,
      use: (session: PdfCoreSigningVerificationSession) => Effect.Effect<A, E>,
    ): Effect.Effect<Option.Option<A>, PdfCoreError | E> => {
      const { totalLength, write } = byteParts([appendix]);
      return exclusive.withPermit(
        lock.withPermit(
          Effect.suspend((): Effect.Effect<Option.Option<A>, PdfCoreError | E> => {
            if (Ref.getUnsafe(closed)) {
              return Effect.fail(
                new PdfCoreError({ code: PdfCoreErrorCodeValue.documentClosed, operation }),
              );
            }
            return Effect.gen(function* () {
              yield* ensureLive(PdfCoreOperationValue.signatures);
              if (totalLength > spare) return Option.none<A>();
              yield* writeInput(operation, () =>
                write(
                  new Uint8Array(core.memory.buffer, input.pointer + input.length, totalLength),
                ),
              );
              return yield* Effect.acquireUseRelease(
                wasmCall(
                  PdfCoreOperationValue.signatures,
                  () => core.pdf_core_signing_extend(allocation.handle, totalLength) >>> 0,
                ),
                (handle): Effect.Effect<Option.Option<A>, PdfCoreError | E> => {
                  if (handle === 0) {
                    return Effect.fail(
                      new PdfCoreError({
                        code: PdfCoreErrorCodeValue.memoryExhausted,
                        operation: PdfCoreOperationValue.signatures,
                      }),
                    );
                  }
                  const extended: SigningSource = () =>
                    Effect.succeed({ pointer: 0, length: handle, bytes: length + totalLength });
                  return use({
                    signatures: (analysis) => signatures(extended, analysis),
                    changes: (from) => revisionChanges(extended, from),
                  }).pipe(Effect.asSome);
                },
                (handle) =>
                  handle === 0
                    ? Effect.void
                    : wasmRelease(() => core.pdf_core_signing_close(handle)),
              );
            });
          }),
        ),
      );
    };
    return {
      fields: live(PdfCoreOperationValue.signatureFields, signatureFields(resident)),
      addFields: (fields) =>
        live(
          PdfCoreOperationValue.addSignatureFields,
          addFields(resident, fields, PdfCoreOperationValue.addSignatureFields),
        ),
      addRubricFields: (fields) =>
        live(
          PdfCoreOperationValue.addRubricFields,
          addFields(resident, fields, PdfCoreOperationValue.addRubricFields),
        ),
      findText: (options) =>
        live(PdfCoreOperationValue.findText, runFindText(residentRead, options)),
      prepare: (request, reserve) =>
        live(
          PdfCoreOperationValue.prepareSignature,
          prepareSignatureUpdate(resident, request, reserve),
        ),
      digestUpdate,
      signatures: (analysis) =>
        live(PdfCoreOperationValue.signatures, signatures(resident, analysis)),
      changes: (from) =>
        live(PdfCoreOperationValue.revisionChanges, revisionChanges(resident, from)),
      withAppendix,
      validationData: live(PdfCoreOperationValue.readValidationData, readValidationData(resident)),
      addValidationData: (input) =>
        live(PdfCoreOperationValue.addValidationData, addValidationData(resident, input)),
      prepareDocumentTimestamp: live(
        PdfCoreOperationValue.prepareDocumentTimestamp,
        prepareDocumentTimestamp(resident),
      ),
      addDocumentTimestamp: (token) =>
        live(
          PdfCoreOperationValue.addDocumentTimestamp,
          signingCall(
            resident,
            PdfCoreOperationValue.addDocumentTimestamp,
            core.pdf_core_add_document_timestamp,
            token,
          ),
        ),
    } satisfies PdfCoreSigningSession;
  }, Traced.withSpan(PdfCoreOperationValue.openSigningDocument));
  return openSigningDocument;
};
