import type { ZipCreateInputEntry } from "./zip.js";
import type { Effect, Option, Scope } from "effect";
import type { A1Hash } from "../a1-certificate.js";
import type {
  PdfCoreError,
  PdfCoreValidationData,
  PdfCoreFindText,
  PdfCoreFindTextOptions,
  PdfCoreInspection,
  PdfCoreInspectOptions,
  PdfCoreSignatureFields,
  PdfCoreNewSignatureFields,
  PdfCoreRevisionChanges,
  PdfCorePreparedSignature,
  PdfCorePreparedUpdate,
  PdfCorePrepareSignatureRequest,
  PdfCoreSignatureAnalysis,
  PdfCoreSignatureReport,
  ZipCreateOptions,
} from "./config.js";

export type PdfCoreSigningVerificationSession = {
  readonly signatures: (
    analysis: PdfCoreSignatureAnalysis,
  ) => Effect.Effect<PdfCoreSignatureReport, PdfCoreError>;
  readonly changes: (from: number) => Effect.Effect<PdfCoreRevisionChanges, PdfCoreError>;
};

export type PdfCoreSigningSession = {
  readonly validationData: Effect.Effect<PdfCoreValidationData, PdfCoreError>;
  readonly addValidationData: (
    input: PdfCoreValidationData,
  ) => Effect.Effect<Uint8Array, PdfCoreError>;
  readonly prepareDocumentTimestamp: Effect.Effect<PdfCorePreparedUpdate, PdfCoreError>;
  readonly addDocumentTimestamp: (token: Uint8Array) => Effect.Effect<Uint8Array, PdfCoreError>;
  readonly fields: Effect.Effect<PdfCoreSignatureFields, PdfCoreError>;
  readonly addRubricFields: (
    fields: PdfCoreNewSignatureFields,
  ) => Effect.Effect<Uint8Array, PdfCoreError>;
  readonly addFields: (
    fields: PdfCoreNewSignatureFields,
  ) => Effect.Effect<Uint8Array, PdfCoreError>;
  readonly findText: (
    options: PdfCoreFindTextOptions,
  ) => Effect.Effect<PdfCoreFindText, PdfCoreError>;
  readonly prepare: <E = never>(
    request: PdfCorePrepareSignatureRequest,
    reserve?: (appendixBytes: number, payloadBytes: number) => Effect.Effect<void, E>,
  ) => Effect.Effect<PdfCorePreparedUpdate, PdfCoreError | E>;
  readonly digestUpdate: (
    hash: A1Hash,
    before: Uint8Array,
    after: Uint8Array,
  ) => Effect.Effect<Option.Option<Uint8Array>, PdfCoreError>;
  readonly signatures: (
    analysis: PdfCoreSignatureAnalysis,
  ) => Effect.Effect<PdfCoreSignatureReport, PdfCoreError>;
  readonly changes: (from: number) => Effect.Effect<PdfCoreRevisionChanges, PdfCoreError>;
  readonly withAppendix: <A, E>(
    appendix: Uint8Array,
    use: (session: PdfCoreSigningVerificationSession) => Effect.Effect<A, E>,
  ) => Effect.Effect<Option.Option<A>, PdfCoreError | E>;
};

export type SigningPdfCoreService = {
  readonly sha2: (
    hash: A1Hash,
    checkpoint: Uint8Array | undefined,
    before: Uint8Array,
    after?: Uint8Array,
    finalize?: boolean,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, PdfCoreError>;
  readonly wasmMemoryBytes: () => Effect.Effect<number, PdfCoreError>;
  readonly inspect: (
    pdf: Uint8Array,
    options: PdfCoreInspectOptions,
  ) => Effect.Effect<PdfCoreInspection, PdfCoreError>;
  readonly signatures: (
    pdf: Uint8Array,
    analysis: PdfCoreSignatureAnalysis,
  ) => Effect.Effect<PdfCoreSignatureReport, PdfCoreError>;
  readonly signatureFields: (
    pdf: Uint8Array,
  ) => Effect.Effect<PdfCoreSignatureFields, PdfCoreError>;
  readonly prepareSignature: (
    pdf: Uint8Array,
    request: PdfCorePrepareSignatureRequest,
  ) => Effect.Effect<PdfCorePreparedSignature, PdfCoreError>;
  readonly openSigningDocument: (
    parts: ReadonlyArray<Uint8Array>,
    spareBytes?: number,
  ) => Effect.Effect<PdfCoreSigningSession, PdfCoreError, Scope.Scope>;
  readonly revisionChanges: (
    pdf: Uint8Array,
    fromRevisionEnd: number,
  ) => Effect.Effect<PdfCoreRevisionChanges, PdfCoreError>;
  readonly revisionComplete: (pdf: Uint8Array, end: number) => Effect.Effect<boolean, PdfCoreError>;
  readonly zipCreate: (
    entries: ReadonlyArray<ZipCreateInputEntry>,
    options?: ZipCreateOptions,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, PdfCoreError>;
};
