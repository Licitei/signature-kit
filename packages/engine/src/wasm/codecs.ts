import {
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  RcRef,
  Redacted,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { CryptoError as EffectCryptoError, KeyFormat, Signature } from "effect/crypto";
import { Hex } from "effect/encoding";
import { Asn1ErrorCodeSchema } from "../asn1.js";
import {
  CertificateError,
  CertificateErrorCodeSchema,
  CertificateOperationValue,
} from "../certificates/config.js";
import { CmsError, CmsErrorCodeSchema } from "../cms/config.js";
import type { CmsOperation } from "../cms/config.js";
import {
  CryptoError,
  CryptoErrorCodeSchema,
  CryptoErrorCodeValue,
  CryptoOperationSchema,
  digestAlgorithm,
  HashAlgorithmSchema,
} from "../crypto/config.js";
import type { HashAlgorithm, Pkcs12Result } from "../crypto/config.js";
import {
  RevocationError,
  RevocationReason,
  RevocationVerdict,
  RevokedVerdict,
} from "../validation/config.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "./config.js";
import { isBrowserMainThread } from "../main-thread.js";
import { inputDataView, inputLength, inputView } from "../byte-input.js";
import { wasmFn } from "./abi.js";
import { makeWasmHost, withinMemory } from "./host.js";
import type { WasmHost } from "./host.js";

const HEADER_LEN = 8;
const MAX_INPUT = 64 * 1024 * 1024;
const STATUS_OK = 0;
const STATUS_FAILED = 1;
const STATUS_MEMORY_EXHAUSTED = 16;
const PATH_SKIPPED = 0;
const PATH_VALID = 1;
const PATH_FAILED = 2;
const CHECK_MINIMUM = 28;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

type Entry = (address: number, length: number) => number;
type Allocate = (length: number) => number;
type Release = (address: number, length: number) => void;

const CodecsExportsSchema = Schema.Struct({
  memory: Schema.instanceOf(WebAssembly.Memory),
  sk_alloc: wasmFn<Allocate>(1, "sk_alloc"),
  sk_free: wasmFn<Release>(2, "sk_free"),
  codecs_wipe: wasmFn<Release>(2, "codecs_wipe"),
  codecs_pkcs12_open: wasmFn<Entry>(2, "codecs_pkcs12_open"),
  codecs_x509: wasmFn<Entry>(2, "codecs_x509"),
  codecs_cms_detached: wasmFn<Entry>(2, "codecs_cms_detached"),
  codecs_cms_finish: wasmFn<Entry>(2, "codecs_cms_finish"),
  codecs_cms_attach_timestamp: wasmFn<Entry>(2, "codecs_cms_attach_timestamp"),
  codecs_signed_data: wasmFn<Entry>(2, "codecs_signed_data"),
  codecs_unpad: wasmFn<Entry>(2, "codecs_unpad"),
  codecs_timestamp_request: wasmFn<Entry>(2, "codecs_timestamp_request"),
  codecs_timestamp_response: wasmFn<Entry>(2, "codecs_timestamp_response"),
  codecs_ocsp: wasmFn<Entry>(2, "codecs_ocsp"),
  codecs_crl: wasmFn<Entry>(2, "codecs_crl"),
  codecs_ocsp_request: wasmFn<Entry>(2, "codecs_ocsp_request"),
});
type CodecsExports = typeof CodecsExportsSchema.Type;
type CodecEntry = Exclude<keyof CodecsExports, "memory" | "sk_alloc" | "sk_free" | "codecs_wipe">;

type CodecsInstance = {
  readonly exports: CodecsExports;
  readonly host: WasmHost;
};

type Field =
  | { readonly kind: "bytes"; readonly value: Uint8Array }
  | { readonly kind: "u32"; readonly value: number }
  | { readonly kind: "i64"; readonly value: number }
  | { readonly kind: "list"; readonly value: ReadonlyArray<Uint8Array> };

const bytes = (value: Uint8Array): Field => ({ kind: "bytes", value });
const u32 = (value: number): Field => ({ kind: "u32", value });
const i64 = (value: number): Field => ({ kind: "i64", value });
const list = (value: ReadonlyArray<Uint8Array>): Field => ({ kind: "list", value });
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const text = (value: string): Field => bytes(encoder.encode(value));
const flag = (value: boolean): Field => u32(value ? 1 : 0);

const fieldLength = (field: Field): number =>
  Match.value(field).pipe(
    Match.when({ kind: "bytes" }, ({ value }) => 4 + inputLength(value)),
    Match.when({ kind: "u32" }, () => 4),
    Match.when({ kind: "i64" }, () => 8),
    Match.when({ kind: "list" }, ({ value }) =>
      value.reduce((total, entry) => total + 4 + inputLength(entry), 4),
    ),
    Match.exhaustive,
  );

const writeRequest = (fields: ReadonlyArray<Field>, request: Uint8Array) => {
  const view = inputDataView(request);
  const put = (offset: number, value: Uint8Array) => {
    const length = inputLength(value);
    view.setUint32(offset, length, true);
    request.set(inputView(value), offset + 4);
    return offset + 4 + length;
  };
  const end = fields.reduce((offset, field) => {
    if (field.kind === "bytes") return put(offset, field.value);
    if (field.kind === "u32") {
      view.setUint32(offset, field.value, true);
      return offset + 4;
    }
    if (field.kind === "i64") {
      view.setBigInt64(offset, BigInt(Math.trunc(field.value)), true);
      return offset + 8;
    }
    view.setUint32(offset, field.value.length, true);
    return field.value.reduce(put, offset + 4);
  }, 0);
  return end === inputLength(request);
};

const invalidResult = (reason: string) =>
  new PdfCoreError({ code: PdfCoreErrorCodeValue.invalidResult, reason });

class Reader {
  readonly #payload: Uint8Array<ArrayBuffer>;
  readonly #view: DataView;
  #offset = 0;
  #invalid: string | undefined = undefined;
  constructor(payload: Uint8Array<ArrayBuffer>) {
    this.#payload = payload;
    this.#view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  readonly invalid = (reason: string) => {
    if (this.#invalid === undefined) this.#invalid = reason;
    this.#offset = this.#payload.byteLength;
  };
  readonly #take = (size: number): number => {
    const start = this.#offset;
    if (this.#invalid !== undefined || size > this.#payload.byteLength - start) {
      this.invalid("The codecs result is truncated.");
      return -1;
    }
    this.#offset = start + size;
    return start;
  };
  readonly u32 = (): number => {
    const at = this.#take(4);
    return at < 0 ? 0 : this.#view.getUint32(at, true);
  };
  readonly i64 = (): number => {
    const at = this.#take(8);
    if (at < 0) return 0;
    const value = this.#view.getBigInt64(at, true);
    if (value > MAX_SAFE || value < MIN_SAFE) {
      this.invalid("The codecs result has an integer outside the safe range.");
      return 0;
    }
    return Number(value);
  };
  readonly toDate = (millis: number): Date => {
    const date = new Date(millis);
    if (!Number.isNaN(date.getTime())) return date;
    this.invalid("The codecs result has an invalid date.");
    return new Date(0);
  };
  readonly flag = (): boolean => {
    const value = this.u32();
    if (value > 1) this.invalid("The codecs result has an invalid flag.");
    return value === 1;
  };
  readonly bytes = (): Uint8Array<ArrayBuffer> => {
    const length = this.u32();
    const at = this.#take(length);
    return at < 0 ? new Uint8Array(0) : this.#payload.slice(at, at + length);
  };
  readonly text = (): string => {
    const length = this.u32();
    const at = this.#take(length);
    return at < 0 ? "" : decoder.decode(this.#payload.subarray(at, at + length));
  };
  readonly optionalBytes = (): Uint8Array<ArrayBuffer> | undefined =>
    this.flag() ? this.bytes() : undefined;
  readonly optionalText = (): string | null => (this.flag() ? this.text() : null);
  readonly optionalI64 = (): number | undefined => {
    const present = this.flag();
    const value = this.i64();
    return present ? value : undefined;
  };
  readonly list = <A>(read: () => A, minimum = 4): Array<A> => {
    const count = this.u32();
    if (count > (this.#payload.byteLength - this.#offset) / minimum) {
      this.invalid("The codecs result has a list longer than its payload.");
      return [];
    }
    const items: Array<A> = [];
    while (items.length < count && this.#invalid === undefined) items.push(read());
    return items;
  };
  readonly coded = <L>(catalog: readonly [L, ...ReadonlyArray<L>], code: number): L => {
    const value = catalog[code];
    if (value !== undefined) return value;
    this.invalid("The codecs result has an unknown discriminant.");
    return catalog[0];
  };
  readonly named = <L extends string>(catalog: readonly [L, ...ReadonlyArray<L>]): L => {
    const value = this.text();
    const found = catalog.find((candidate) => candidate === value);
    if (found !== undefined) return found;
    this.invalid("The codecs result has an unknown name.");
    return catalog[0];
  };
  readonly finish = (): Effect.Effect<void, PdfCoreError> => {
    if (this.#invalid !== undefined) return Effect.fail(invalidResult(this.#invalid));
    return this.#offset === this.#payload.byteLength
      ? Effect.void
      : Effect.fail(invalidResult("The codecs result has trailing bytes."));
  };
}

type CodecFailure = {
  readonly code: string;
  readonly asn1Code: Option.Option<typeof Asn1ErrorCodeSchema.Type>;
  readonly operation: string;
  readonly reason: string;
};

const decodeFailure = (read: Reader): CodecFailure => {
  const code = read.text();
  const asn1 = read.text();
  const operation = read.text();
  const reason = read.text();
  const asn1Code = Schema.decodeUnknownOption(Asn1ErrorCodeSchema)(asn1);
  if (asn1 !== "" && Option.isNone(asn1Code)) {
    read.invalid("The codecs failure has an unknown ASN.1 code.");
  }
  return { code, asn1Code, operation, reason };
};

const unknownFailureCode = () => invalidResult("The codecs failure code is not in the catalog.");

const loadFailed = (reason: string) =>
  new PdfCoreError({
    code: PdfCoreErrorCodeValue.wasmLoadFailed,
    operation: PdfCoreOperationValue.load,
    reason,
  });

const instantiate = (module: WebAssembly.Module): Effect.Effect<CodecsInstance, PdfCoreError> =>
  Effect.tryPromise({
    try: () => WebAssembly.instantiate(module),
    catch: () => loadFailed("The codecs WebAssembly module could not be instantiated."),
  }).pipe(
    Effect.flatMap((instance) =>
      Schema.decodeUnknownEffect(CodecsExportsSchema)(instance.exports).pipe(
        Effect.mapError(() => loadFailed("The codecs WebAssembly exports are invalid.")),
      ),
    ),
    Effect.map((exports) => ({ exports, host: makeWasmHost() })),
  );

type Outcome<A> =
  | { readonly _tag: "decoded"; readonly value: A }
  | { readonly _tag: "failed"; readonly failure: CodecFailure };

type ResultBlock = {
  readonly pointer: number;
  readonly total: number;
  readonly status: number;
};

const trapped = () => invalidResult("The codecs module trapped; its instance was discarded.");

const changed = () =>
  new PdfCoreError({
    code: PdfCoreErrorCodeValue.invalidOptions,
    reason: "The codecs input changed during serialization.",
  });

const limitExceeded = (reason: string) =>
  new PdfCoreError({ code: PdfCoreErrorCodeValue.limitExceeded, reason });

const memoryExhausted = (reason: string) =>
  new PdfCoreError({ code: PdfCoreErrorCodeValue.memoryExhausted, reason });

const quarantine = (host: WasmHost, reason: string) =>
  Effect.suspend(() => {
    host.poison();
    return Effect.fail(invalidResult(reason));
  });

const guest = <A>({ host }: CodecsInstance, call: () => A): Effect.Effect<A, PdfCoreError> =>
  Effect.try({ try: () => host.enter(call), catch: trapped }).pipe(
    Effect.flatMap(Option.match({ onNone: () => Effect.fail(trapped()), onSome: Effect.succeed })),
  );

const releaseBlock = (
  { exports, host }: CodecsInstance,
  secret: boolean,
  pointer: number,
  length: number,
): Effect.Effect<void, PdfCoreError> =>
  Effect.try({
    try: () =>
      host.release(() =>
        secret ? exports.codecs_wipe(pointer, length) : exports.sk_free(pointer, length),
      ),
    catch: trapped,
  });

const allocate = (instance: CodecsInstance, length: number) =>
  guest(instance, () => instance.exports.sk_alloc(length) >>> 0).pipe(
    Effect.flatMap((pointer) => {
      if (pointer === 0) {
        return Effect.fail(memoryExhausted("The codecs module could not allocate the request."));
      }
      return withinMemory(pointer, length, instance.exports.memory.buffer.byteLength)
        ? Effect.succeed(pointer)
        : quarantine(instance.host, "The codecs request allocation is outside WebAssembly memory.");
    }),
  );

const invoke = (instance: CodecsInstance, name: CodecEntry, input: number, length: number) =>
  guest(instance, () => instance.exports[name](input, length) >>> 0).pipe(
    Effect.flatMap((pointer): Effect.Effect<ResultBlock, PdfCoreError> => {
      if (pointer === 0)
        return Effect.fail(memoryExhausted("The codecs module could not allocate the result."));
      const memory = instance.exports.memory.buffer;
      if (!withinMemory(pointer, HEADER_LEN, memory.byteLength)) {
        return quarantine(instance.host, "The codecs result header is outside WebAssembly memory.");
      }
      const header = new DataView(memory, pointer, HEADER_LEN);
      const total = header.getUint32(0, true);
      const status = header.getUint32(4, true);
      if (total < HEADER_LEN || !withinMemory(pointer, total, memory.byteLength)) {
        return quarantine(instance.host, "The codecs result length is outside WebAssembly memory.");
      }
      return Effect.succeed({ pointer, total, status });
    }),
  );

const decodeBlock = <A>(
  { exports }: CodecsInstance,
  { pointer, total, status }: ResultBlock,
  decode: (read: Reader) => A,
): Effect.Effect<Outcome<A>, PdfCoreError> =>
  Effect.suspend((): Effect.Effect<Outcome<A>, PdfCoreError> => {
    const read = new Reader(
      new Uint8Array(exports.memory.buffer, pointer + HEADER_LEN, total - HEADER_LEN),
    );
    if (status === STATUS_FAILED) {
      const failure = decodeFailure(read);
      return Effect.as(read.finish(), { _tag: "failed", failure } as const);
    }
    if (status === STATUS_MEMORY_EXHAUSTED) {
      return Effect.fail(
        memoryExhausted("The codecs module ran out of memory writing the result."),
      );
    }
    if (status !== STATUS_OK) {
      return Effect.fail(invalidResult("The codecs result status is unknown."));
    }
    const value = decode(read);
    return Effect.as(read.finish(), { _tag: "decoded", value } as const);
  });

const execute = <A>(
  instance: CodecsInstance,
  name: CodecEntry,
  fields: ReadonlyArray<Field>,
  decode: (read: Reader) => A,
  secret: boolean,
): Effect.Effect<Outcome<A>, PdfCoreError> =>
  Effect.suspend(() => {
    const length = fields.reduce((total, field) => total + fieldLength(field), 0);
    if (length > MAX_INPUT) {
      return Effect.fail(limitExceeded("The encoded codecs request exceeds 64 MiB."));
    }
    return Effect.acquireUseRelease(
      allocate(instance, length),
      (input) =>
        Effect.try({
          try: () =>
            writeRequest(fields, new Uint8Array(instance.exports.memory.buffer, input, length)),
          catch: changed,
        }).pipe(
          Effect.filterOrFail((complete) => complete, changed),
          Effect.andThen(
            Effect.acquireUseRelease(
              invoke(instance, name, input, length),
              (block) => decodeBlock(instance, block, decode),
              (block) => releaseBlock(instance, secret, block.pointer, block.total),
            ),
          ),
        ),
      (input) => releaseBlock(instance, secret, input, length),
    );
  });

const hashCode = (hash: HashAlgorithm): number =>
  Match.value(hash).pipe(
    Match.when("sha1", () => 1),
    Match.when("sha256", () => 2),
    Match.when("sha384", () => 3),
    Match.when("sha512", () => 4),
    Match.exhaustive,
  );

const readHash = (read: Reader): HashAlgorithm | undefined => {
  const code = read.u32();
  if (code === 0) return undefined;
  const hash = HashAlgorithmSchema.literals[code - 1];
  if (hash === undefined) read.invalid("The codecs result has an unknown hash algorithm.");
  return hash;
};

const asn1Of = (failure: CodecFailure) =>
  Option.match(failure.asn1Code, { onNone: () => ({}), onSome: (asn1Code) => ({ asn1Code }) });

const cmsFailure = (operation: CmsOperation) => (failure: CodecFailure) =>
  Schema.decodeUnknownEffect(CmsErrorCodeSchema)(failure.code).pipe(
    Effect.mapError(unknownFailureCode),
    Effect.flatMap((code) =>
      Effect.fail(new CmsError({ code, reason: failure.reason, operation, ...asn1Of(failure) })),
    ),
  );

const certificateFailure = (failure: CodecFailure) =>
  Schema.decodeUnknownEffect(CertificateErrorCodeSchema)(failure.code).pipe(
    Effect.mapError(unknownFailureCode),
    Effect.flatMap((code) =>
      Effect.fail(
        new CertificateError({
          code,
          reason: failure.reason,
          operation: CertificateOperationValue.x509Parse,
          ...asn1Of(failure),
        }),
      ),
    ),
  );

const cryptoFailure = (failure: CodecFailure) =>
  Effect.all([
    Schema.decodeUnknownEffect(CryptoErrorCodeSchema)(failure.code),
    Schema.decodeUnknownEffect(Schema.UndefinedOr(CryptoOperationSchema))(
      failure.operation === "" ? undefined : failure.operation,
    ),
  ]).pipe(
    Effect.mapError(unknownFailureCode),
    Effect.flatMap(([code, operation]) =>
      Effect.fail(
        new CryptoError({
          code,
          reason: failure.reason,
          ...(operation === undefined ? {} : { operation }),
          ...asn1Of(failure),
        }),
      ),
    ),
  );

const revocationFailure = (failure: CodecFailure) =>
  Schema.decodeUnknownEffect(RevocationReason)(failure.code).pipe(
    Effect.mapError(unknownFailureCode),
    Effect.flatMap((code) => Effect.fail(new RevocationError({ code }))),
  );

const OptionalText = Schema.NullOr(Schema.String);
const OptionalBytes = Schema.UndefinedOr(Schema.Uint8Array);
const OptionalHash = Schema.UndefinedOr(HashAlgorithmSchema);

export const CodecNameSchema = Schema.Struct({
  commonName: OptionalText,
  organization: OptionalText,
  organizationalUnit: OptionalText,
  country: OptionalText,
  state: OptionalText,
  locality: OptionalText,
  raw: Schema.String,
});
export type CodecName = typeof CodecNameSchema.Type;

const PublicKeyKindSchema = Schema.Literals(["unsupported", "rsa", "ec"]);

export const CodecCertificateProfileSchema = Schema.Struct({
  signatureAlgorithmOid: Schema.String,
  publicKey: Schema.Struct({ kind: PublicKeyKindSchema, bits: Schema.Int }),
  policies: Schema.Array(Schema.String),
  ocspUrls: Schema.Array(Schema.String),
  caIssuerUrls: Schema.Array(Schema.String),
  crlUrls: Schema.Array(Schema.String),
  keyUsage: Schema.UndefinedOr(Schema.Int),
  certificateAuthority: Schema.Boolean,
  selfIssued: Schema.Boolean,
});
export type CodecCertificateProfile = typeof CodecCertificateProfileSchema.Type;

const HolderKindSchema = Schema.Literals(["e-cnpj", "e-cpf", "other"]);

export const CodecCertificateSchema = Schema.Struct({
  serialNumber: Schema.String,
  subject: CodecNameSchema,
  issuer: CodecNameSchema,
  notBefore: Schema.Date,
  notAfter: Schema.Date,
  subjectAltName: OptionalText,
  publicKeyDer: Schema.Uint8Array,
  holderKind: HolderKindSchema,
  cpf: OptionalText,
  cnpj: OptionalText,
  profile: CodecCertificateProfileSchema,
});
export type CodecCertificate = typeof CodecCertificateSchema.Type;

const SignatureSchemeSchema = Schema.Literals(["unsupported", "rsaPkcs1", "rsaPss", "ecdsa"]);

export const SignatureCheckSchema = Schema.Struct({
  scheme: SignatureSchemeSchema,
  hash: OptionalHash,
  parameter: Schema.Int,
  saltLength: Schema.Int,
  spki: Schema.Uint8Array,
  signature: Schema.Uint8Array,
  data: OptionalBytes,
});
export type SignatureCheck = typeof SignatureCheckSchema.Type;

export const CertificationPathFailure = Schema.Literals([
  "anchorSignatureInvalid",
  "issuerNotFound",
  "keyCertSignMissing",
  "notCertificateAuthority",
  "outsideValidity",
  "pathLengthExceeded",
  "pathSignatureInvalid",
  "searchLimitReached",
  "signingKeyUsageMissing",
  "tooLong",
  "tooManyCandidates",
  "unsupportedExtension",
]);
export type CertificationPathFailure = (typeof CertificationPathFailure)["Type"];

export const CandidatePathSchema = Schema.Struct({
  chain: Schema.Array(Schema.Uint8Array),
  checks: Schema.Array(SignatureCheckSchema),
});
export type CandidatePath = typeof CandidatePathSchema.Type;

export const CertificationPathSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("notEvaluated") }),
  Schema.Struct({
    kind: Schema.Literal("valid"),
    ...CandidatePathSchema.fields,
    alternatives: Schema.Array(CandidatePathSchema),
    complete: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("failed"), reason: CertificationPathFailure }),
]);
export type CertificationPath = typeof CertificationPathSchema.Type;

export const SignaturePolicyReportSchema = Schema.Struct({
  oid: Schema.String,
  hashAlgorithm: OptionalHash,
  hash: OptionalBytes,
});
export type SignaturePolicyReport = typeof SignaturePolicyReportSchema.Type;

export const SignedAttributeReportSchema = Schema.Struct({
  type: Schema.String,
  valueOids: Schema.Array(Schema.String),
  policyId: OptionalText,
});
export type SignedAttributeReport = typeof SignedAttributeReportSchema.Type;

const ContentDigestSchema = Schema.Literals(["absent", "match", "mismatch"]);
const EssBindingSchema = Schema.Literals(["missing", "bound", "unbound"]);

export const SignerReportSchema = Schema.Struct({
  digest: OptionalHash,
  signedAttributes: OptionalBytes,
  messageDigest: OptionalBytes,
  signingTime: Schema.UndefinedOr(Schema.Date),
  serialNumber: OptionalText,
  signature: Schema.Uint8Array,
  timestampTokens: Schema.Array(Schema.Uint8Array),
  contentTimestampTokens: Schema.Array(Schema.Uint8Array),
  matchingCertificates: Schema.Int,
  certificate: OptionalBytes,
  commonName: OptionalText,
  timestampAuthority: Schema.Boolean,
  check: Schema.UndefinedOr(SignatureCheckSchema),
  contentDigest: ContentDigestSchema,
  ess: EssBindingSchema,
  policy: Schema.UndefinedOr(SignaturePolicyReportSchema),
  attributes: Schema.Array(SignedAttributeReportSchema),
  path: CertificationPathSchema,
});
export type SignerReport = typeof SignerReportSchema.Type;

export const TimestampInfoSchema = Schema.Struct({
  genTime: Schema.Date,
  hash: OptionalHash,
  hashedMessage: Schema.Uint8Array,
  nonce: OptionalBytes,
});
export type TimestampInfo = typeof TimestampInfoSchema.Type;

export const SignedDataReportSchema = Schema.Struct({
  contentType: Schema.String,
  content: OptionalBytes,
  timestamp: Schema.UndefinedOr(TimestampInfoSchema),
  certificates: Schema.Array(Schema.Uint8Array),
  revocation: Schema.Struct({
    crls: Schema.Array(Schema.Uint8Array),
    ocsp: Schema.Array(Schema.Uint8Array),
  }),
  signerCount: Schema.Int,
  signer: Schema.UndefinedOr(SignerReportSchema),
});
export type SignedDataReport = typeof SignedDataReportSchema.Type;

export const SignedDataRequestSchema = Schema.Struct({
  cms: Schema.Uint8Array,
  certificates: Schema.optional(Schema.Array(Schema.Uint8Array)),
  roots: Schema.optional(Schema.Array(Schema.Uint8Array)),
  at: Schema.Date,
  inspect: Schema.optional(Schema.Boolean),
  timestamp: Schema.optional(Schema.Boolean),
  signer: Schema.optional(Schema.Int),
});
export type SignedDataRequest = (typeof SignedDataRequestSchema)["Type"];

export const DetachedTemplateRequestSchema = Schema.Struct({
  certificate: Schema.Uint8Array,
  chain: Schema.Array(Schema.Uint8Array),
  hash: HashAlgorithmSchema,
  messageDigest: Schema.Uint8Array,
  signingTime: Schema.UndefinedOr(Schema.Date),
  policy: Schema.UndefinedOr(
    Schema.Struct({
      oid: Schema.String,
      hash: HashAlgorithmSchema,
      digest: Schema.Uint8Array,
      uri: Schema.String,
    }),
  ),
});
export type DetachedTemplateRequest = (typeof DetachedTemplateRequestSchema)["Type"];

export const DetachedTemplateSchema = Schema.Struct({
  template: Schema.Uint8Array,
  signedAttributes: Schema.Uint8Array,
  signatureOffset: Schema.Int,
  signatureLength: Schema.Int,
});
export type DetachedTemplate = typeof DetachedTemplateSchema.Type;

const [GoodVerdict, UnknownVerdict] = RevocationVerdict.members;
export const RevocationVerdictReportSchema = Schema.Union([
  GoodVerdict,
  Schema.Struct({ ...UnknownVerdict.fields, revokedLater: Schema.optional(RevokedVerdict) }),
  RevokedVerdict,
  Schema.Struct({ status: Schema.Literal("malformed") }),
]);
export type RevocationVerdictReport = typeof RevocationVerdictReportSchema.Type;

export const OcspResponderSchema = Schema.Struct({
  delegation: Schema.UndefinedOr(SignatureCheckSchema),
  response: SignatureCheckSchema,
});
export type OcspResponder = typeof OcspResponderSchema.Type;

export const OcspReportSchema = Schema.Struct({
  responders: Schema.Array(OcspResponderSchema),
  producedAt: Schema.Date,
  verdict: RevocationVerdictReportSchema,
  issuedAt: Schema.Date,
});
export type OcspReport = typeof OcspReportSchema.Type;

export const CrlReportSchema = Schema.Struct({
  check: SignatureCheckSchema,
  crlNumber: Schema.UndefinedOr(Schema.BigInt),
  issuingDistributionPoint: Schema.UndefinedOr(Schema.Uint8Array),
  verdict: RevocationVerdictReportSchema,
  issuedAt: Schema.Date,
});
export type CrlReport = typeof CrlReportSchema.Type;

export const RevocationEvidenceRequestSchema = Schema.Struct({
  evidence: Schema.Uint8Array,
  signer: Schema.Uint8Array,
  issuer: Schema.Uint8Array,
  at: Schema.Date,
});
export type RevocationEvidenceRequest = (typeof RevocationEvidenceRequestSchema)["Type"];

const readCheck = (read: Reader): SignatureCheck => {
  const scheme = read.coded(SignatureSchemeSchema.literals, read.u32());
  const hash = readHash(read);
  const parameter = read.u32();
  const saltLength = read.u32();
  const spki = read.bytes();
  const signature = read.bytes();
  const data = read.optionalBytes();
  return { scheme, hash, parameter, saltLength, spki, signature, data };
};

const readPath = (read: Reader): CertificationPath => {
  const kind = read.u32();
  if (kind === PATH_VALID) {
    const complete = read.u32() === 1;
    const [first, ...alternatives] = read.list(() => {
      const chain = read.list(read.bytes);
      return { chain, checks: read.list(() => readCheck(read), CHECK_MINIMUM) };
    }, 8);
    if (first !== undefined) return { kind: "valid", ...first, alternatives, complete };
    read.invalid("The codecs result has no certification path.");
    return { kind: "notEvaluated" };
  }
  if (kind === PATH_FAILED) {
    return { kind: "failed", reason: read.named(CertificationPathFailure.literals) };
  }
  if (kind !== PATH_SKIPPED) read.invalid("The codecs result has an unknown certification path.");
  return { kind: "notEvaluated" };
};

const readAttribute = (read: Reader): SignedAttributeReport => {
  const type = read.text();
  const valueOids = read.list(read.text);
  const policyId = read.optionalText();
  return { type, valueOids, policyId };
};

const readPolicy = (read: Reader): SignaturePolicyReport => {
  const oid = read.text();
  const hashAlgorithm = readHash(read);
  const hash = read.optionalBytes();
  return { oid, hashAlgorithm, hash };
};

const readSigner = (read: Reader, inspect: boolean): SignerReport => {
  const digest = readHash(read);
  const signedAttributes = read.optionalBytes();
  const messageDigest = read.optionalBytes();
  const signingMillis = read.optionalI64();
  const signingTime = signingMillis === undefined ? undefined : read.toDate(signingMillis);
  const serialNumber = read.optionalText();
  const signature = read.bytes();
  const timestampTokens = read.list(read.bytes);
  const contentTimestampTokens = read.list(read.bytes);
  const matchingCertificates = read.u32();
  const certificate = read.optionalBytes();
  const commonName = read.optionalText();
  const timestampAuthority = read.flag();
  const check = read.flag() ? readCheck(read) : undefined;
  const contentDigest = read.coded(ContentDigestSchema.literals, read.u32());
  const ess = read.coded(EssBindingSchema.literals, read.u32());
  const policy = read.flag() ? readPolicy(read) : undefined;
  const attributes = inspect ? read.list(() => readAttribute(read), 12) : [];
  const path = readPath(read);
  return {
    digest,
    signedAttributes,
    messageDigest,
    signingTime,
    serialNumber,
    signature,
    timestampTokens,
    contentTimestampTokens,
    matchingCertificates,
    certificate,
    commonName,
    timestampAuthority,
    check,
    contentDigest,
    ess,
    policy,
    attributes,
    path,
  };
};

const readTimestamp = (read: Reader): TimestampInfo => {
  const genTime = read.toDate(read.i64());
  const hash = readHash(read);
  const hashedMessage = read.bytes();
  const nonce = read.optionalBytes();
  return { genTime, hash, hashedMessage, nonce };
};

const readSignedData = (read: Reader, inspect: boolean): SignedDataReport => {
  const contentType = read.text();
  const content = read.optionalBytes();
  const timestamp = read.flag() ? readTimestamp(read) : undefined;
  const certificates = read.list(read.bytes);
  const crls = read.list(read.bytes);
  const ocsp = read.list(read.bytes);
  const signerCount = read.u32();
  const signer = read.flag() ? readSigner(read, inspect) : undefined;
  return {
    contentType,
    content,
    timestamp,
    certificates,
    revocation: { crls, ocsp },
    signerCount,
    signer,
  };
};

const readVerdict = (read: Reader): RevocationVerdictReport => {
  const kind = read.u32();
  const at = read.i64();
  const hasReason = read.flag();
  const reason = read.u32();
  const revoked = () => ({
    status: "revoked" as const,
    at: read.toDate(at),
    ...(hasReason ? { reason } : {}),
  });
  return Match.value(kind).pipe(
    Match.when(0, (): RevocationVerdictReport => ({ status: "good" })),
    Match.when(1, (): RevocationVerdictReport => ({
      status: "unknown",
      ...(at === 0 ? {} : { revokedLater: revoked() }),
    })),
    Match.when(2, revoked),
    Match.when(3, (): RevocationVerdictReport => ({ status: "malformed" })),
    Match.orElse((): RevocationVerdictReport => {
      read.invalid("The codecs result has an unknown revocation verdict.");
      return { status: "malformed" };
    }),
  );
};

const readCertificateName = (read: Reader): CodecName => {
  const commonName = read.optionalText();
  const organization = read.optionalText();
  const organizationalUnit = read.optionalText();
  const country = read.optionalText();
  const state = read.optionalText();
  const locality = read.optionalText();
  const raw = read.text();
  return { commonName, organization, organizationalUnit, country, state, locality, raw };
};

const readCertificateProfile = (read: Reader): CodecCertificateProfile => {
  const signatureAlgorithmOid = read.text();
  const kind = read.coded(PublicKeyKindSchema.literals, read.u32());
  const bits = read.u32();
  const policies = read.list(read.text);
  const ocspUrls = read.list(read.text);
  const caIssuerUrls = read.list(read.text);
  const crlUrls = read.list(read.text);
  const hasKeyUsage = read.flag();
  const usage = read.u32();
  const certificateAuthority = read.flag();
  const selfIssued = read.flag();
  return {
    signatureAlgorithmOid,
    publicKey: { kind, bits },
    policies,
    ocspUrls,
    caIssuerUrls,
    crlUrls,
    keyUsage: hasKeyUsage ? usage : undefined,
    certificateAuthority,
    selfIssued,
  };
};

const readCertificate = (read: Reader): CodecCertificate => {
  const serialNumber = read.text();
  const subject = readCertificateName(read);
  const issuer = readCertificateName(read);
  const notBefore = read.toDate(read.i64() * 1000);
  const notAfter = read.toDate(read.i64() * 1000);
  const subjectAltName = read.optionalText();
  const publicKeyDer = read.bytes();
  const holderKind = read.named(HolderKindSchema.literals);
  const cpf = read.optionalText();
  const cnpj = read.optionalText();
  const profile = readCertificateProfile(read);
  return {
    serialNumber,
    subject,
    issuer,
    notBefore,
    notAfter,
    subjectAltName,
    publicKeyDer,
    holderKind,
    cpf,
    cnpj,
    profile,
  };
};

const readOcsp = (read: Reader): OcspReport => {
  const responders = read.list((): OcspResponder => {
    const delegation = read.flag() ? readCheck(read) : undefined;
    const response = readCheck(read);
    return { delegation, response };
  }, 4 + CHECK_MINIMUM);
  const producedAt = read.toDate(read.i64());
  const verdict = readVerdict(read);
  return { responders, producedAt, verdict, issuedAt: read.toDate(read.i64()) };
};

const readCrl = (read: Reader): CrlReport => {
  const check = readCheck(read);
  const number = read.optionalBytes();
  const issuingDistributionPoint = read.optionalBytes();
  const verdict = readVerdict(read);
  return {
    check,
    crlNumber: number === undefined ? undefined : BigInt(`0x${Hex.encode(number)}`),
    issuingDistributionPoint,
    verdict,
    issuedAt: read.toDate(read.i64()),
  };
};

const call = <A, E>(
  instance: CodecsInstance,
  name: CodecEntry,
  fields: ReadonlyArray<Field>,
  decode: (read: Reader) => A,
  fail: (failure: CodecFailure) => Effect.Effect<never, E>,
  secret = false,
): Effect.Effect<A, E | PdfCoreError> =>
  Effect.flatMap(execute(instance, name, fields, decode, secret), (outcome) =>
    outcome._tag === "decoded" ? Effect.succeed(outcome.value) : fail(outcome.failure),
  );

const readPkcs12 = (read: Reader) => {
  const certificate = read.bytes();
  const chain = read.list(read.bytes);
  const privateKey = read.bytes();
  return { certificate, chain, privateKey } satisfies Pkcs12Result;
};

const wipeMemory = ({ exports }: CodecsInstance) =>
  Effect.sync(() => new Uint8Array(exports.memory.buffer).fill(0));

export const makeCodecs = Effect.fnUntraced(function* (
  load: Effect.Effect<WebAssembly.Module, PdfCoreError>,
) {
  const module = yield* Effect.cachedWithTTL(load, (exit) =>
    Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  );
  const instance = yield* RcRef.make({
    acquire: Effect.flatMap(module, instantiate),
    idleTimeToLive: "30 seconds",
  });
  const exclusive = yield* Semaphore.make(1);
  const shared = <A, E>(
    name: CodecEntry,
    fields: ReadonlyArray<Field>,
    decode: (read: Reader) => A,
    fail: (failure: CodecFailure) => Effect.Effect<never, E>,
  ): Effect.Effect<A, E | PdfCoreError> =>
    exclusive.withPermit(
      Effect.scoped(
        Effect.flatMap(RcRef.get(instance), (current) =>
          call(current, name, fields, decode, fail).pipe(
            Effect.ensuring(
              Effect.suspend(() =>
                current.host.poisoned() ? RcRef.invalidate(instance) : Effect.void,
              ),
            ),
          ),
        ),
      ),
    );
  return {
    module,
    load: Effect.scoped(Effect.asVoid(RcRef.get(instance))),
    pkcs12: (pfx: Uint8Array, password: Redacted.Redacted<string>) =>
      isBrowserMainThread()
        ? Effect.fail(
            new CryptoError({
              code: CryptoErrorCodeValue.unavailableContext,
              operation: "pkcs12.decode",
            }),
          )
        : Effect.acquireUseRelease(
            Effect.flatMap(module, instantiate),
            (instance) =>
              Effect.acquireUseRelease(
                Effect.sync(() => encoder.encode(Redacted.value(password))),
                (phrase) =>
                  call(
                    instance,
                    "codecs_pkcs12_open",
                    [bytes(pfx), bytes(phrase)],
                    readPkcs12,
                    cryptoFailure,
                    true,
                  ),
                (phrase) => Effect.sync(() => phrase.fill(0)),
              ),
            wipeMemory,
          ),
    certificate: (der: Uint8Array) =>
      shared("codecs_x509", [bytes(der)], readCertificate, certificateFailure),
    detached: (request: DetachedTemplateRequest, operation: CmsOperation) =>
      shared(
        "codecs_cms_detached",
        [
          bytes(request.certificate),
          list(request.chain),
          u32(hashCode(request.hash)),
          bytes(request.messageDigest),
          flag(request.signingTime !== undefined),
          i64(request.signingTime?.getTime() ?? 0),
          flag(request.policy !== undefined),
          text(request.policy?.oid ?? ""),
          u32(request.policy === undefined ? 0 : hashCode(request.policy.hash)),
          bytes(request.policy?.digest ?? new Uint8Array(0)),
          text(request.policy?.uri ?? ""),
        ],
        (read): DetachedTemplate => {
          const template = read.bytes();
          const signedAttributes = read.bytes();
          const signatureOffset = read.u32();
          const signatureLength = read.u32();
          if (!withinMemory(signatureOffset, signatureLength, template.byteLength)) {
            read.invalid("The CMS signature range is outside the template.");
          }
          return { template, signedAttributes, signatureOffset, signatureLength };
        },
        cmsFailure(operation),
      ),
    cmsFinish: (template: Uint8Array, signature: Uint8Array, operation: CmsOperation) =>
      shared(
        "codecs_cms_finish",
        [bytes(template), bytes(signature)],
        (read) => read.bytes(),
        cmsFailure(operation),
      ),
    attachSignatureTimestamp: (cms: Uint8Array, token: Uint8Array) =>
      shared(
        "codecs_cms_attach_timestamp",
        [bytes(cms), bytes(token)],
        (read) => read.bytes(),
        cmsFailure("cms.timestamp"),
      ),
    signedData: (request: SignedDataRequest, operation: CmsOperation) =>
      shared(
        "codecs_signed_data",
        [
          bytes(request.cms),
          list(request.certificates ?? []),
          list(request.roots ?? []),
          i64(request.at.getTime()),
          u32((request.inspect === true ? 1 : 0) | (request.timestamp === true ? 2 : 0)),
          u32(request.signer ?? 0),
        ],
        (read) => readSignedData(read, request.inspect === true),
        cmsFailure(operation),
      ),
    unpad: (padded: Uint8Array, operation: CmsOperation) =>
      shared(
        "codecs_unpad",
        [bytes(padded)],
        (read) => {
          const length = read.u32();
          if (length > inputLength(padded)) read.invalid("The unpadded length exceeds the input.");
          return inputView(padded).subarray(0, length);
        },
        cmsFailure(operation),
      ),
    timestampRequest: (hash: HashAlgorithm, imprint: Uint8Array, random: Uint8Array) =>
      shared(
        "codecs_timestamp_request",
        [u32(hashCode(hash)), bytes(imprint), bytes(random)],
        (read) => {
          const der = read.bytes();
          const nonce = read.bytes();
          return { der, nonce };
        },
        cmsFailure("cms.timestamp"),
      ),
    timestampResponse: (response: Uint8Array) =>
      shared(
        "codecs_timestamp_response",
        [bytes(response)],
        (read) => {
          const status = read.u32();
          const token = read.optionalBytes();
          return { status, token };
        },
        cmsFailure("cms.timestamp"),
      ),
    ocsp: (request: RevocationEvidenceRequest) =>
      shared(
        "codecs_ocsp",
        [
          bytes(request.evidence),
          bytes(request.signer),
          bytes(request.issuer),
          i64(request.at.getTime()),
        ],
        readOcsp,
        revocationFailure,
      ),
    crl: (request: RevocationEvidenceRequest) =>
      shared(
        "codecs_crl",
        [
          bytes(request.evidence),
          bytes(request.signer),
          bytes(request.issuer),
          i64(request.at.getTime()),
        ],
        readCrl,
        revocationFailure,
      ),
    ocspRequest: (certificate: Uint8Array, issuer: Uint8Array) =>
      shared(
        "codecs_ocsp_request",
        [bytes(certificate), bytes(issuer)],
        (read) => read.bytes(),
        certificateFailure,
      ),
  };
});

export type CodecsService = Effect.Success<ReturnType<typeof makeCodecs>>;

export class Codecs extends Context.Service<Codecs, CodecsService>()(
  "@signature-kit/engine/Codecs",
) {}

export const codecsModuleLayer = (module: WebAssembly.Module) =>
  codecsLayer(Effect.succeed(module));

export const codecsLayer = (
  load: Effect.Effect<WebAssembly.Module, PdfCoreError>,
): Layer.Layer<Codecs> => Layer.effect(Codecs, makeCodecs(load));

const unsupportedKey = (description: string) =>
  Effect.fail(
    new EffectCryptoError.CryptoError({
      module: "Signature",
      method: "verify",
      reason: new EffectCryptoError.Unsupported({ description }),
    }),
  );

const verifyWith = (
  signature: Signature.Signature["Service"],
  check: SignatureCheck,
  data: Uint8Array,
): Effect.Effect<boolean, EffectCryptoError.CryptoError> => {
  if (check.scheme === "unsupported") return Effect.succeed(false);
  const hash = check.hash;
  if (hash === undefined) return unsupportedKey("The signature hash algorithm is not supported.");
  const algorithm = digestAlgorithm(hash);
  return Match.value(check.scheme).pipe(
    Match.when("rsaPkcs1", () =>
      KeyFormat.decodePublic(
        KeyFormat.spki,
        Signature.rsaPkcs1v15({ hash: algorithm, modulusLength: check.parameter }),
        check.spki,
      ).pipe(Effect.flatMap((key) => signature.verify(key, check.signature, data))),
    ),
    Match.when("rsaPss", () =>
      KeyFormat.decodePublic(
        KeyFormat.spki,
        Signature.rsaPss({
          hash: algorithm,
          modulusLength: check.parameter,
          saltLength: check.saltLength,
        }),
        check.spki,
      ).pipe(Effect.flatMap((key) => signature.verify(key, check.signature, data))),
    ),
    Match.when("ecdsa", () => {
      const curve = [Signature.ecdsaP256, Signature.ecdsaP384, Signature.ecdsaP521][
        check.parameter - 1
      ];
      return curve === undefined
        ? unsupportedKey("The ECDSA curve is not supported.")
        : KeyFormat.decodePublic(KeyFormat.spki, { ...curve, hash: algorithm }, check.spki).pipe(
            Effect.catchIf(
              () => check.spki.at(-check.signature.length - 1) !== 4,
              () => unsupportedKey("This runtime cannot import a compressed EC public key."),
            ),
            Effect.flatMap((key) => signature.verify(key, check.signature, data)),
          );
    }),
    Match.exhaustive,
  );
};

export const verifySignatureCheck = (
  signature: Signature.Signature["Service"],
  check: SignatureCheck,
  data: Uint8Array | undefined = check.data,
): Effect.Effect<boolean, EffectCryptoError.CryptoError> =>
  data === undefined ? Effect.succeed(false) : verifyWith(signature, check, data);

export const verifyPath = Effect.fnUntraced(function* (
  signature: Signature.Signature["Service"],
  path: CertificationPath,
) {
  if (path.kind !== "valid")
    return { path: undefined, failure: path.kind === "failed" ? path.reason : undefined };
  const faults: Array<EffectCryptoError.CryptoError> = [];
  const anchored: Array<boolean> = [];
  for (const candidate of [path, ...path.alternatives]) {
    const outcome = yield* Effect.forEach(candidate.checks, (check) =>
      verifySignatureCheck(signature, check),
    ).pipe(Effect.result);
    if (Result.isFailure(outcome)) {
      faults.push(outcome.failure);
      continue;
    }
    if (outcome.success.every(Boolean)) return { path: candidate, failure: undefined };
    anchored.push(
      outcome.success.at(-1) === true || candidate.checks.at(-1)?.scheme === "unsupported",
    );
  }
  const [fault] = faults;
  if (fault !== undefined) return yield* fault;
  const failure: CertificationPathFailure = !path.complete
    ? "searchLimitReached"
    : anchored.includes(true)
      ? "pathSignatureInvalid"
      : "anchorSignatureInvalid";
  return { path: undefined, failure };
});
