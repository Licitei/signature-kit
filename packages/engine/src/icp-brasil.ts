import { Bytes, Clock, Duration, Effect, Schema, Scope } from "effect";
import { Digest, Signature } from "effect/crypto";
import { requestTimestampForImprint, SignatureTimestampSchema } from "./cms/timestamp.js";
import { Documents } from "./engine.js";
import { PdfRevisions } from "./engine-internals.js";
import { decodeSignatureContents, sliceParts } from "./pdf-contents.js";
import { PdfSignatures, PdfTimestamps } from "./pdf-signatures.js";
import type { PdfSigningInput } from "./pdf-signatures.js";
import { allowsUrl, NetworkPolicy, permitsHost } from "./network-policy.js";
import { settleAll, withRollback } from "./rpc-ownership.js";
import { LocalError } from "./rpc-signing.js";
import type { RevisionRef } from "./rpc-signing.js";
import { EvidenceFetcher } from "./validation/evidence-fetcher.js";
import { codecsUnavailable } from "./validation/online-evidence.js";
import { makeRevocationCaches, resolveRevocation } from "./validation/resolve-revocation.js";
import { evaluateRevocation } from "./validation/revocation.js";
import { readVerification } from "./verification-evidence.js";
import { Codecs } from "./wasm/codecs.js";
import * as Traced from "./tracing.js";

const ValidationSourcesSchema = Schema.Struct({
  trustedRoots: Schema.NonEmptyArray(Schema.Uint8Array),
  hosts: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  ocspUrl: Schema.optional(Schema.NonEmptyString),
  crlUrl: Schema.optional(Schema.NonEmptyString),
  timeout: Schema.optional(Schema.Duration),
});
export type ValidationSources = typeof ValidationSourcesSchema.Type;

const IcpBrasilPdfOptionsSchema = Schema.Union([
  Schema.Struct({ policy: Schema.Literal("AD-RB") }),
  Schema.Struct({ policy: Schema.Literal("AD-RT"), timestamp: SignatureTimestampSchema }),
  Schema.Struct({
    policy: Schema.Literals(["AD-RV", "AD-RA"]),
    timestamp: SignatureTimestampSchema,
    validation: ValidationSourcesSchema,
  }),
]);
export type IcpBrasilPdfOptions = PdfSigningInput & typeof IcpBrasilPdfOptionsSchema.Type;

const failed = () => new LocalError({ code: "validationDataFailed" });

export const collectValidationData = Effect.fn(function* (
  revision: RevisionRef,
  fieldName: string,
  validation: ValidationSources,
  tsaTrust: readonly Uint8Array[],
) {
  const engine = yield* PdfRevisions;
  const services = {
    codecs: yield* Codecs,
    digest: yield* Digest.Digest,
    signature: yield* Signature.Signature,
  };
  const at = new Date(yield* Clock.currentTimeMillis);
  const { report, parts } = yield* engine.withRevision(revision, (source) =>
    source.signing.pipe(
      Effect.flatMap((signing) =>
        readVerification(
          signing,
          services,
          source.parts,
          { trust: validation.trustedRoots, tsaTrust, at },
          source.hash.checkpoint,
        ),
      ),
      Effect.map((report) => ({ report, parts: source.parts })),
    ),
  );
  const index = report.signatures.findIndex(
    (entry) => entry.fieldName === fieldName && entry.kind === "signature",
  );
  const evidence = report.evidence[index];
  if (evidence === undefined || evidence.outcome !== "valid" || !evidence.timestamped)
    return yield* failed();
  const caches = yield* makeRevocationCaches(yield* EvidenceFetcher);
  const certificates: Uint8Array[] = [];
  const ocsp: Uint8Array[] = [];
  const crls: Uint8Array[] = [];
  const entries = { certificates, ocsp, crls };
  const policy = yield* NetworkPolicy;
  const allowed = (address: string) =>
    allowsUrl(validation.hosts ?? [], address) && permitsHost(policy, new URL(address));
  const paths = [evidence.certificatePath, ...evidence.tsaPaths];
  const [signer] = evidence.certificatePath;
  const checked: Array<readonly [certificate: Uint8Array, issuer: Uint8Array]> = [];
  for (const path of paths) {
    if (path.length < 2) return yield* failed();
    for (const [offset, certificate] of path.entries()) {
      if (!certificates.some((der) => Bytes.Equivalence(der, certificate)))
        certificates.push(certificate);
      const issuer = path[offset + 1];
      if (
        issuer === undefined ||
        checked.some(
          ([subject, by]) =>
            Bytes.Equivalence(subject, certificate) && Bytes.Equivalence(by, issuer),
        )
      )
        continue;
      checked.push([certificate, issuer]);
      const { profile } = yield* services.codecs.certificate(certificate).pipe(
        Effect.catchTags({
          CertificateError: () => Effect.fail(failed()),
          PdfCoreError: (error) => Effect.fail(codecsUnavailable(error)),
        }),
      );
      const select = (explicit: string | undefined, urls: ReadonlyArray<string> | undefined) => {
        const own = urls?.find(allowed);
        return certificate === signer ? (explicit ?? own) : (own ?? explicit);
      };
      const resolved = yield* resolveRevocation(
        services,
        caches,
        certificate,
        issuer,
        { at, horizon: undefined },
        select(validation.ocspUrl, profile?.ocspUrls),
        select(validation.crlUrl, profile?.crlUrls),
        validation.timeout ?? Duration.seconds(10),
        () => true,
      ).pipe(Effect.mapError(codecsUnavailable));
      if (resolved === undefined) return yield* failed();
      const list = resolved.source === "ocsp" ? ocsp : crls;
      if (!list.some((bytes) => Bytes.Equivalence(bytes, resolved.bytes)))
        list.push(resolved.bytes);
    }
    const status = yield* evaluateRevocation(
      entries,
      path,
      { at, horizon: new Date(yield* Clock.currentTimeMillis) },
      services,
    ).pipe(Effect.mapError(codecsUnavailable));
    if (status.kind !== "verified" || status.result.status !== "good") return yield* failed();
  }
  const [, start, end] = evidence.byteRange;
  const contents = yield* decodeSignatureContents(sliceParts(parts, start + 1, end - 1));
  const key = yield* services.digest.digestHex(Digest.sha1, contents);
  return { ...entries, vriKey: key.toUpperCase() };
}, Traced.withSpan("icpBrasil.collectValidationData"));

type BasicOptions = Extract<IcpBrasilPdfOptions, { readonly policy: "AD-RB" }>;
type TimestampOptions = Extract<IcpBrasilPdfOptions, { readonly policy: "AD-RT" }>;
type ShortTermOptions = BasicOptions | TimestampOptions;
type LongTermOptions = Extract<IcpBrasilPdfOptions, { readonly policy: "AD-RV" | "AD-RA" }>;

type Commit = <E, R>(step: Effect.Effect<RevisionRef, E, R>) => Effect.Effect<RevisionRef, E, R>;
type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

const signWith = <E, R>(
  revision: RevisionRef,
  options: IcpBrasilPdfOptions,
  extend: (
    signed: RevisionRef,
    fieldName: string,
    commit: Commit,
    restore: Restore,
  ) => Effect.Effect<RevisionRef, E, R>,
) =>
  withRollback(undefined, (rollback) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* Schema.decodeUnknownEffect(IcpBrasilPdfOptionsSchema)(options).pipe(
          Effect.mapError(
            LocalError.fromSchemaIssue("validationDataFailed", "IcpBrasilPdfOptions"),
          ),
        );
        const pdf = yield* PdfSignatures;
        const documents = yield* Documents;
        const owned: RevisionRef[] = [];
        const release = ({ handle }: RevisionRef) => Effect.ignore(documents.release(handle));
        const own = (generated: RevisionRef) =>
          Effect.suspend(() => {
            owned.push(generated);
            return Scope.addFinalizer(rollback, release(generated));
          });
        const commit: Commit = (step) => step.pipe(Effect.tap(own));
        const signed = yield* Effect.scoped(
          Effect.gen(function* () {
            const scope = yield* Effect.scope;
            const prepared = yield* restore(pdf.prepare(revision, options, undefined, scope));
            const { signedRevision, fieldName } = yield* pdf
              .confirm(prepared.preparationId)
              .pipe(Effect.tap(({ signedRevision: generated }) => own(generated)));
            return yield* extend(signedRevision, fieldName, commit, restore);
          }),
        );
        yield* settleAll(owned.filter(({ handle }) => handle !== signed.handle).map(release));
        return signed;
      }).pipe(Traced.withSpan("icpBrasil.signPdf")),
    ),
  );

const signShortTerm = (revision: RevisionRef, options: ShortTermOptions) =>
  signWith(revision, options, (signed) => Effect.succeed(signed));

const withTimestamps = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.service(PdfTimestamps), () => effect);

const signTimestamped = (revision: RevisionRef, options: TimestampOptions) =>
  withTimestamps(signShortTerm(revision, options));

const signLongTerm = (revision: RevisionRef, options: LongTermOptions) =>
  withTimestamps(
    signWith(
      revision,
      options,
      Effect.fnUntraced(function* (signed, fieldName, commit, restore) {
        const pdf = yield* PdfSignatures;
        const evidence = yield* restore(
          collectValidationData(
            signed,
            fieldName,
            options.validation,
            options.timestamp.trustedRoots,
          ),
        );
        const longTerm = yield* commit(pdf.addValidationData(signed, evidence));
        if (options.policy === "AD-RV") return longTerm;
        const imprint = yield* restore(pdf.prepareDocumentTimestamp(longTerm));
        const token = yield* restore(
          requestTimestampForImprint({ ...options.timestamp, imprint, hashAlgorithm: "sha256" }),
        );
        return yield* commit(pdf.addDocumentTimestamp(longTerm, token));
      }),
    ),
  );

type BasicEffect = ReturnType<typeof signShortTerm>;
type TimestampEffect = ReturnType<typeof signTimestamped>;
type LongTermEffect = ReturnType<typeof signLongTerm>;

export function signIcpBrasilPdf(revision: RevisionRef, options: BasicOptions): BasicEffect;
export function signIcpBrasilPdf(revision: RevisionRef, options: TimestampOptions): TimestampEffect;
export function signIcpBrasilPdf(
  revision: RevisionRef,
  options: ShortTermOptions,
): Effect.Effect<
  RevisionRef,
  Effect.Error<BasicEffect | TimestampEffect>,
  Effect.Services<BasicEffect | TimestampEffect>
>;
export function signIcpBrasilPdf(
  revision: RevisionRef,
  options: IcpBrasilPdfOptions,
): Effect.Effect<
  RevisionRef,
  Effect.Error<BasicEffect | TimestampEffect | LongTermEffect>,
  Effect.Services<BasicEffect | TimestampEffect | LongTermEffect>
>;
export function signIcpBrasilPdf(revision: RevisionRef, options: IcpBrasilPdfOptions) {
  return options.policy === "AD-RB"
    ? signShortTerm(revision, options)
    : options.policy === "AD-RT"
      ? signTimestamped(revision, options)
      : signLongTerm(revision, options);
}
