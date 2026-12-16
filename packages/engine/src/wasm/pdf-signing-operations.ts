import { Effect, Match, Schema } from "effect";
import type { Scope } from "effect";
import { inputLength } from "../byte-input.js";
import * as Traced from "../tracing.js";
import type { PdfCoreExports, PdfSigningExports } from "./abi.js";
import {
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreFindTextOptionsSchema,
  PdfCoreInspectOptionsSchema,
  PdfCoreNewSignatureFieldsSchema,
  PdfCoreOperationValue,
  PdfCorePreparedSignatureSchema,
  PdfCorePreparedUpdateSchema,
  PdfCorePrepareSignatureRequestSchema,
  PdfCoreRevisionChangesSchema,
  PdfCoreRevisionEndSchema,
  PdfCoreSchemaNameValue,
  PdfCoreSignatureAnalysisSchema,
  PdfCoreSignatureFieldsSchema,
  PdfCoreValidationDataSchema,
} from "./config.js";
import type {
  PdfCoreFindTextOptions,
  PdfCoreInspectOptions,
  PdfCoreNewSignatureFields,
  PdfCoreOperation,
  PdfCorePrepareSignatureRequest,
  PdfCoreSignatureAnalysis,
  PdfCoreValidationData,
} from "./config.js";
import { sha2Plan } from "./hash.js";
import { maxUint32 } from "./integers.js";
import { invalidOptions, invalidResult, malformedResult, utf8Encoder } from "./pdf-result.js";
import type { Allocation, BlockReader } from "./pdf-result.js";
import type { PdfWasmRuntime } from "./pdf-runtime.js";
import type { SigningPdfCoreService } from "./pdf-signing-session.js";
import {
  FIND_ACCENT_INSENSITIVE_FLAG,
  FIND_CASE_INSENSITIVE_FLAG,
  FIND_OCCURRENCE_SHIFT,
  FLAG_GRAPHICS,
  FLAG_LINKS,
  FLAG_PAGE_INDEXES,
  FLAG_RUNS,
  FLAG_TEXT,
  SIGNATURE_MODES,
  decodeFindText,
  decodeInspection,
  decodeSignatures,
} from "./pdf-signing-wire.js";
import {
  decodePreparedSignature,
  decodePreparedUpdate,
  decodeRevisionChanges,
  decodeSignatureFields,
  decodeValidationData,
  encodeNewSignatureFields,
  encodePrepareSignature,
  encodeValidationData,
} from "./signing-payload.js";

export type SigningCore = PdfSigningExports &
  Partial<Pick<PdfCoreExports, "pdf_core_add_rubric_fields">>;

export type SigningSource = (
  operation: PdfCoreOperation,
) => Effect.Effect<Allocation, PdfCoreError, Scope.Scope>;

export const makeSigningOperations = (core: SigningCore, runtime: PdfWasmRuntime) => {
  const {
    exclusive,
    allocate,
    writeInput,
    wasmCall,
    copyIn,
    resultBlock,
    decodeResult,
    payloadBytes,
  } = runtime;

  const sha2: SigningPdfCoreService["sha2"] = (hash, checkpoint, before, after, finalize = true) =>
    exclusive.withPermit(
      Effect.scoped(
        Effect.gen(function* () {
          const operation = PdfCoreOperationValue.sha2;
          const plan = yield* sha2Plan(hash, checkpoint, before, after, finalize);
          const { pointer, length } = yield* allocate(operation, plan.allocationBytes);
          yield* writeInput(operation, () =>
            plan.write(new Uint8Array(core.memory.buffer, pointer, length)),
          );
          const success = yield* wasmCall(operation, () =>
            core.pdf_core_sha2(plan.wide, pointer, pointer + plan.stateBytes, plan.compressed),
          );
          if (success !== 1) {
            return yield* new PdfCoreError({
              code: PdfCoreErrorCodeValue.invalidOptions,
              operation,
              reason: "The SHA-2 input is not aligned to complete blocks.",
            });
          }
          return plan.read(new Uint8Array(core.memory.buffer, pointer, length));
        }),
      ),
    );

  const runInspect = Effect.fnUntraced(function* (
    read: BlockReader,
    rawOptions: PdfCoreInspectOptions,
  ) {
    const options = yield* Schema.decodeUnknownEffect(PdfCoreInspectOptionsSchema)(rawOptions).pipe(
      Effect.mapError(
        (issue) =>
          new PdfCoreError({
            code: PdfCoreErrorCodeValue.invalidOptions,
            operation: PdfCoreOperationValue.inspect,
            schemaName: PdfCoreSchemaNameValue.inspectOptions,
            issueMessage: String(issue),
          }),
      ),
    );
    const pageIndexes = options.pageIndexes ?? [];
    const flags =
      (options.text ? FLAG_TEXT : 0) |
      (options.links ? FLAG_LINKS : 0) |
      (options.runs === true ? FLAG_RUNS : 0) |
      (options.graphics === true ? FLAG_GRAPHICS : 0) |
      (options.pageIndexes === undefined ? 0 : FLAG_PAGE_INDEXES);
    const inspection = yield* read(
      PdfCoreOperationValue.inspect,
      core.pdf_core_inspect,
      flags,
      pageIndexes,
      decodeInspection,
    );
    yield* Effect.annotateCurrentSpan("signature_kit.pdf.page_count", inspection.pages.length);
    return inspection;
  }, Traced.withSpan(PdfCoreOperationValue.inspect));

  const runFindText = Effect.fnUntraced(function* (
    read: BlockReader,
    rawOptions: PdfCoreFindTextOptions,
    sparse?: (
      handle: number,
      flags: number,
      pointer: number,
      length: number,
      index: number,
    ) => number,
  ) {
    const operation = PdfCoreOperationValue.findText;
    const options = yield* Schema.decodeUnknownEffect(PdfCoreFindTextOptionsSchema)(
      rawOptions,
    ).pipe(Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.findTextOptions)));
    const entry = core.pdf_core_find_text;
    if (entry === undefined) {
      return yield* new PdfCoreError({
        code: PdfCoreErrorCodeValue.unsupportedFeature,
        operation,
        reason: "The PDF core module does not export positioned text search.",
      });
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const query = yield* copyIn(operation, utf8Encoder.encode(options.query));
        const pageIndexes = options.pageIndexes ?? [];
        const occurrence = options.occurrence ?? { kind: "first" };
        const occurrenceMode = Match.value(occurrence).pipe(
          Match.when({ kind: "first" }, () => 0),
          Match.when({ kind: "last" }, () => 1),
          Match.when({ kind: "all" }, () => 2),
          Match.when({ kind: "index" }, () => 3),
          Match.exhaustive,
        );
        const flags =
          (options.caseInsensitive === true ? FIND_CASE_INSENSITIVE_FLAG : 0) |
          (options.accentInsensitive === true ? FIND_ACCENT_INSENSITIVE_FLAG : 0) |
          (options.pageIndexes === undefined ? 0 : FLAG_PAGE_INDEXES) |
          (occurrenceMode << FIND_OCCURRENCE_SHIFT);
        const index = occurrence.kind === "index" ? occurrence.index - 1 : 0;
        return yield* read(
          operation,
          (ptr, len, _flags, pages, count) =>
            entry(ptr, len, flags, pages, count, query.pointer, query.length, index),
          flags & FLAG_PAGE_INDEXES,
          pageIndexes,
          decodeFindText,
          undefined,
          sparse === undefined
            ? undefined
            : (handle) => sparse(handle, flags, query.pointer, query.length, index),
        );
      }),
    );
  }, Traced.withSpan(PdfCoreOperationValue.findText));

  const signingSource =
    (pdf: Uint8Array): SigningSource =>
    (operation) =>
      copyIn(operation, pdf);

  const signatures = Effect.fnUntraced(function* (
    pdf: SigningSource,
    rawAnalysis: PdfCoreSignatureAnalysis,
  ) {
    const operation = PdfCoreOperationValue.signatures;
    const analysis = yield* Schema.decodeUnknownEffect(PdfCoreSignatureAnalysisSchema)(
      rawAnalysis,
    ).pipe(Effect.mapError(invalidOptions(operation)));
    const report = yield* Effect.scoped(
      Effect.gen(function* () {
        const input = yield* pdf(operation);
        yield* Effect.annotateCurrentSpan({
          "signature_kit.pdf.bytes": input.length,
          "signature_kit.pdf.signature_analysis": analysis,
        });
        const block = yield* resultBlock(operation, () =>
          core.pdf_core_signatures(input.pointer, input.length, SIGNATURE_MODES[analysis]),
        );
        return yield* decodeResult(operation, block, decodeSignatures);
      }),
    );
    yield* Effect.annotateCurrentSpan(
      "signature_kit.pdf.signature_count",
      report.dictionaries.length,
    );
    return report;
  }, Traced.withSpan(PdfCoreOperationValue.signatures));

  const signingCall = <E = never>(
    pdf: SigningSource,
    operation: PdfCoreOperation,
    call:
      | ((input: Allocation) => Effect.Effect<() => number, PdfCoreError, Scope.Scope>)
      | undefined,
    reserve?: (payload: Uint8Array) => Effect.Effect<void, E>,
  ): Effect.Effect<Uint8Array, PdfCoreError | E> =>
    call === undefined
      ? Effect.fail(
          new PdfCoreError({
            code: PdfCoreErrorCodeValue.wasmLoadFailed,
            operation,
            reason: "The PDF core module does not export this signing operation.",
          }),
        )
      : Effect.scoped(
          Effect.gen(function* () {
            const input = yield* pdf(operation);
            const invoke = yield* call(input);
            const result = yield* resultBlock(operation, invoke);
            return yield* payloadBytes(operation, result, reserve);
          }),
        );

  const signatureFields = Effect.fnUntraced(function* (pdf: SigningSource) {
    const operation = PdfCoreOperationValue.signatureFields;
    const entry = core.pdf_core_signature_fields;
    const bytes = yield* signingCall(
      pdf,
      operation,
      entry === undefined
        ? undefined
        : (input) => Effect.succeed(() => entry(input.pointer, input.length)),
    );
    return yield* Schema.decodeUnknownEffect(PdfCoreSignatureFieldsSchema)(
      decodeSignatureFields(bytes),
    ).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.signatureFields)));
  }, Traced.withSpan(PdfCoreOperationValue.signatureFields));

  const runPreparation = Effect.fnUntraced(function* <E = never>(
    pdf: SigningSource,
    inputRequest: PdfCorePrepareSignatureRequest,
    entry: typeof core.pdf_core_prepare_signature,
    reserve?: (payload: Uint8Array) => Effect.Effect<void, E>,
  ) {
    const operation = PdfCoreOperationValue.prepareSignature;
    const request = yield* Schema.decodeUnknownEffect(PdfCorePrepareSignatureRequestSchema)(
      inputRequest,
    ).pipe(
      Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.prepareSignatureRequest)),
    );
    return yield* signingCall(
      pdf,
      operation,
      entry === undefined
        ? undefined
        : (input) =>
            copyIn(operation, encodePrepareSignature(request)).pipe(
              Effect.map(
                (payload) => () =>
                  entry(input.pointer, input.length, payload.pointer, payload.length),
              ),
            ),
      reserve,
    );
  }, Traced.withSpan(PdfCoreOperationValue.prepareSignature));

  const prepareSignature = (pdf: Uint8Array, request: PdfCorePrepareSignatureRequest) =>
    runPreparation(signingSource(pdf), request, core.pdf_core_prepare_signature).pipe(
      Effect.flatMap((bytes) =>
        Schema.decodeUnknownEffect(PdfCorePreparedSignatureSchema)(
          decodePreparedSignature(bytes),
        ).pipe(
          Effect.mapError(
            malformedResult(
              PdfCoreOperationValue.prepareSignature,
              PdfCoreSchemaNameValue.preparedSignature,
            ),
          ),
        ),
      ),
    );

  const prepareSignatureUpdate = <E = never>(
    pdf: SigningSource,
    request: PdfCorePrepareSignatureRequest,
    reserve?: (appendixBytes: number, payloadBytes: number) => Effect.Effect<void, E>,
  ) =>
    runPreparation<E | PdfCoreError>(
      pdf,
      request,
      core.pdf_core_prepare_signature_update,
      reserve === undefined
        ? undefined
        : (payload) => {
            const decoded = decodePreparedUpdate(payload);
            return decoded === undefined
              ? Effect.fail(invalidResult(PdfCoreOperationValue.prepareSignature))
              : reserve(decoded.appendix.byteLength, payload.byteLength);
          },
    ).pipe(
      Effect.flatMap((bytes) =>
        Schema.decodeUnknownEffect(PdfCorePreparedUpdateSchema)(decodePreparedUpdate(bytes)).pipe(
          Effect.mapError(
            malformedResult(
              PdfCoreOperationValue.prepareSignature,
              PdfCoreSchemaNameValue.preparedSignature,
            ),
          ),
        ),
      ),
    );

  const addFields = Effect.fnUntraced(function* (
    pdf: SigningSource,
    input: PdfCoreNewSignatureFields,
    operation: "pdfCore.addSignatureFields" | "pdfCore.addRubricFields",
  ) {
    const fields = yield* Schema.decodeUnknownEffect(PdfCoreNewSignatureFieldsSchema)(input).pipe(
      Effect.mapError(invalidOptions(operation)),
    );
    const entry =
      operation === PdfCoreOperationValue.addSignatureFields
        ? core.pdf_core_add_signature_fields
        : core.pdf_core_add_rubric_fields;
    return yield* signingCall(
      pdf,
      operation,
      entry === undefined
        ? undefined
        : (source) =>
            copyIn(operation, encodeNewSignatureFields(fields)).pipe(
              Effect.map(
                (payload) => () =>
                  entry(source.pointer, source.length, payload.pointer, payload.length),
              ),
            ),
    );
  });

  const revisionChanges = Effect.fnUntraced(function* (
    pdf: SigningSource,
    fromRevisionEnd: number,
  ) {
    const operation = PdfCoreOperationValue.revisionChanges;
    const end = yield* Schema.decodeUnknownEffect(PdfCoreRevisionEndSchema)(fromRevisionEnd).pipe(
      Effect.mapError(invalidOptions(operation, PdfCoreSchemaNameValue.revisionEnd)),
    );
    const entry = core.pdf_core_revision_changes;
    const bytes = yield* signingCall(
      pdf,
      operation,
      entry === undefined
        ? undefined
        : (input) => Effect.succeed(() => entry(input.pointer, input.length, end)),
    );
    return yield* Schema.decodeUnknownEffect(PdfCoreRevisionChangesSchema)(
      decodeRevisionChanges(bytes),
    ).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.revisionChanges)));
  }, Traced.withSpan(PdfCoreOperationValue.revisionChanges));

  const readValidationData = Effect.fnUntraced(function* (pdf: SigningSource) {
    const operation = PdfCoreOperationValue.readValidationData;
    const entry = core.pdf_core_read_validation_data;
    const bytes = yield* signingCall(
      pdf,
      operation,
      entry === undefined
        ? undefined
        : (input) => Effect.succeed(() => entry(input.pointer, input.length)),
    );
    return yield* Schema.decodeUnknownEffect(PdfCoreValidationDataSchema)(
      decodeValidationData(bytes),
    ).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.validationData)));
  }, Traced.withSpan(PdfCoreOperationValue.readValidationData));

  const prepareDocumentTimestamp = Effect.fnUntraced(function* (pdf: SigningSource) {
    const operation = PdfCoreOperationValue.prepareDocumentTimestamp;
    const entry = core.pdf_core_prepare_document_timestamp;
    const bytes = yield* signingCall(
      pdf,
      operation,
      entry === undefined
        ? undefined
        : (input) => Effect.succeed(() => entry(input.pointer, input.length)),
    );
    return yield* Schema.decodeUnknownEffect(PdfCorePreparedUpdateSchema)(
      decodePreparedUpdate(bytes),
    ).pipe(Effect.mapError(malformedResult(operation, PdfCoreSchemaNameValue.preparedSignature)));
  }, Traced.withSpan(PdfCoreOperationValue.prepareDocumentTimestamp));

  const writeValidationUpdate = (
    pdf: SigningSource,
    operation: PdfCoreOperation,
    entry: typeof core.pdf_core_add_validation_data,
    bytes: Uint8Array,
  ) =>
    signingCall(
      pdf,
      operation,
      entry === undefined
        ? undefined
        : (input) =>
            copyIn(operation, bytes).pipe(
              Effect.map(
                (payload) => () =>
                  entry(input.pointer, input.length, payload.pointer, payload.length),
              ),
            ),
    );

  const addValidationData = Effect.fnUntraced(function* (
    pdf: SigningSource,
    input: PdfCoreValidationData,
  ) {
    const operation = PdfCoreOperationValue.addValidationData;
    const evidence = yield* Schema.decodeUnknownEffect(PdfCoreValidationDataSchema)(input).pipe(
      Effect.mapError(invalidOptions(operation)),
    );
    const size = [evidence.certificates, evidence.ocsp, evidence.crls].reduce(
      (total, entries) => total + entries.reduce((sum, entry) => sum + inputLength(entry) + 4, 4),
      0,
    );
    if (size > 16 * 1024 * 1024)
      return yield* new PdfCoreError({
        code: PdfCoreErrorCodeValue.invalidOptions,
        operation,
        schemaName: PdfCoreSchemaNameValue.validationData,
        reason: "Validation data exceeds its payload size limit.",
      });
    return yield* writeValidationUpdate(
      pdf,
      operation,
      core.pdf_core_add_validation_data,
      encodeValidationData(evidence),
    );
  }, Traced.withSpan(PdfCoreOperationValue.addValidationData));

  const revisionComplete = Effect.fnUntraced(function* (pdf: Uint8Array, end: number) {
    if (!Number.isSafeInteger(end) || end <= 0 || end > inputLength(pdf) || end > maxUint32) {
      return false;
    }
    return yield* Effect.scoped(
      copyIn(PdfCoreOperationValue.revision, pdf).pipe(
        Effect.flatMap((input) =>
          wasmCall(
            PdfCoreOperationValue.revision,
            () => core.pdf_core_revision_complete(input.pointer, input.length, end) === 1,
          ),
        ),
      ),
    );
  }, Traced.withSpan(PdfCoreOperationValue.revision));

  return {
    sha2,
    runInspect,
    runFindText,
    signingSource,
    signatures,
    signatureFields,
    prepareSignature,
    prepareSignatureUpdate,
    addFields,
    revisionChanges,
    readValidationData,
    prepareDocumentTimestamp,
    writeValidationUpdate,
    addValidationData,
    revisionComplete,
  };
};

export type SigningOperations = ReturnType<typeof makeSigningOperations>;
