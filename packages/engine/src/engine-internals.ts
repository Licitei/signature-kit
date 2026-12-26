import { Context, Duration, Exit } from "effect";
import type { Effect, Ref, Scope } from "effect";
import type { A1Hash, A1SigningProfile } from "./a1-certificate.js";
import type { makeDetachedSigner } from "./cms/detached.js";
import type { Handle, LocalError } from "./rpc-signing.js";
import type { A1SessionBinding, PdfInspection, PdfSplitResult, RevisionRef } from "./rpc.js";
import type { RevisionBytes, RevisionHash } from "./revision-hash.js";
import { PdfCoreErrorCodeValue } from "./wasm/config.js";
import type { PdfCoreErrorCode, PdfCoreInspection, PdfCoreSignatureFields } from "./wasm/config.js";
import type {
  PdfCoreSigningSession,
  PdfCoreSigningVerificationSession,
} from "./wasm/pdf-signing-session.js";

const documentFaults = [
  PdfCoreErrorCodeValue.invalidPdf,
  PdfCoreErrorCodeValue.encryptedPdf,
  PdfCoreErrorCodeValue.unsupportedFeature,
  PdfCoreErrorCodeValue.damagedXref,
  PdfCoreErrorCodeValue.incompleteRevision,
] as const;

export const pdfDocumentFaultCodes: ReadonlySet<PdfCoreErrorCode> = new Set(documentFaults);

export const retainedDocumentFaultCodes: ReadonlySet<PdfCoreErrorCode> = new Set([
  ...documentFaults,
  PdfCoreErrorCodeValue.limitExceeded,
]);

export const successTimeToLive = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? Duration.infinity : Duration.zero;

export type StoredRevision =
  | RevisionBytes
  | {
      readonly blob: Blob;
      readonly byteLength: number;
      readonly materialize: Effect.Effect<RevisionBytes, LocalError>;
    };

export class DocumentStore extends Context.Service<
  DocumentStore,
  {
    readonly storeRevision: (
      source: RevisionBytes,
      appendix: Uint8Array,
      rollback: Scope.Scope,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly storeDocuments: (
      bytes: readonly [Uint8Array<ArrayBuffer>, ...ReadonlyArray<Uint8Array<ArrayBuffer>>],
      rollback: Scope.Scope,
    ) => Effect.Effect<PdfSplitResult["revisions"], LocalError>;
    readonly loadSource: (handle: Handle) => Effect.Effect<StoredRevision, LocalError>;
    readonly loadRevision: (handle: Handle) => Effect.Effect<RevisionBytes, LocalError>;
  }
>()("@signature-kit/engine/DocumentStore") {}

export type DetachedSigner = Effect.Success<ReturnType<typeof makeDetachedSigner>>;

export type CommittedSignatures = Ref.Ref<WeakMap<object, Uint8Array> | undefined>;

export type SessionCertificate = {
  readonly certificateDer: Uint8Array;
  readonly chainDer: readonly Uint8Array[];
  readonly profile: A1SigningProfile;
  readonly signatureBytes: number;
  readonly cms: Effect.Effect<DetachedSigner, LocalError>;
  readonly hash: A1Hash;
  readonly committed: CommittedSignatures;
};

export class A1Keys extends Context.Service<
  A1Keys,
  {
    readonly exclusive: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    readonly certificate: (
      session: A1SessionBinding,
    ) => Effect.Effect<SessionCertificate, LocalError>;
    readonly sign: (
      sessionId: string,
      generation: number,
      data: Uint8Array,
    ) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
  }
>()("@signature-kit/engine/A1Keys") {}

export type PdfLayout = Pick<PdfCoreInspection, "pages" | "text" | "graphics"> & {
  readonly textLimited: boolean;
};

export type PdfRevision = {
  readonly prefersCheckpoint: (hash: A1Hash) => Effect.Effect<boolean>;
  readonly parts: RevisionBytes["parts"];
  readonly hash: RevisionHash;
  readonly read: Effect.Effect<Uint8Array<ArrayBuffer>>;
  readonly byteLength: number;
  readonly digest: (
    hash: A1Hash,
    before: Uint8Array,
    after: Uint8Array,
  ) => Effect.Effect<Uint8Array, LocalError>;
  readonly fields: Effect.Effect<PdfCoreSignatureFields, LocalError>;
  readonly inspection: Effect.Effect<PdfInspection, LocalError>;
  readonly layout: (pageIndexes?: ReadonlyArray<number>) => Effect.Effect<PdfLayout, LocalError>;
  readonly visibleText: Effect.Effect<Pick<PdfLayout, "pages" | "text">, LocalError>;
  readonly signing: Effect.Effect<PdfCoreSigningSession, LocalError>;
  readonly append: (
    appendix: Uint8Array,
    rollback: Scope.Scope,
  ) => Effect.Effect<RevisionRef, LocalError>;
  readonly check: (
    appendix: Uint8Array,
    validate: (document: PdfCoreSigningVerificationSession) => Effect.Effect<void, LocalError>,
  ) => Effect.Effect<void, LocalError>;
};

export class PdfRevisions extends Context.Service<
  PdfRevisions,
  {
    readonly withRevision: <A, E, R>(
      revision: RevisionRef,
      use: (revision: PdfRevision) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | LocalError, R>;
  }
>()("@signature-kit/engine/PdfRevisions") {}
