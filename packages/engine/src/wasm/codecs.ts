import { Context, Duration, Effect, Exit, Layer, Match, Option, Redacted, Schema } from "effect";
import { CryptoError as EffectCryptoError, KeyFormat, Signature } from "effect/crypto";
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
import { RevocationError, RevocationReason } from "../validation/config.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "./config.js";
import { isBrowserMainThread } from "../main-thread.js";
import { inputDataView, inputLength, inputView } from "../byte-input.js";
import { wasmInstanceRef, withWasmInstance } from "./instance.js";

const HEADER_LEN = 8;
const MAX_INPUT = 64 * 1024 * 1024;
const STATUS_OK = 0;
const STATUS_FAILED = 1;

const Entry = Schema.declare(
  (value): value is (address: number, length: number) => number => typeof value === "function",
);
const Allocate = Schema.declare(
  (value): value is (length: number) => number => typeof value === "function",
);
const Release = Schema.declare(
  (value): value is (address: number, length: number) => void => typeof value === "function",
);
const CodecsExportsSchema = Schema.Struct({
  memory: Schema.instanceOf(WebAssembly.Memory),
  sk_alloc: Allocate,
  sk_free: Release,
  codecs_wipe: Release,
  codecs_pkcs12_open: Entry,
  codecs_x509: Entry,
  codecs_cms_detached: Entry,
  codecs_cms_finish: Entry,
  codecs_cms_attach_timestamp: Entry,
  codecs_signed_data: Entry,
  codecs_unpad: Entry,
  codecs_timestamp_request: Entry,
  codecs_timestamp_response: Entry,
  codecs_ocsp: Entry,
  codecs_crl: Entry,
  codecs_ocsp_request: Entry,
});
type CodecsExports = typeof CodecsExportsSchema.Type;
type CodecEntry = Exclude<keyof CodecsExports, "memory" | "sk_alloc" | "sk_free" | "codecs_wipe">;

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

class Reader {
  readonly #payload: Uint8Array;
  readonly #view: DataView;
  #offset = 0;
  constructor(payload: Uint8Array) {
    this.#payload = payload;
    this.#view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  readonly u32 = () => {
    const value = this.#view.getUint32(this.#offset, true);
    this.#offset += 4;
    return value;
  };
  readonly i64 = () => {
    const value = Number(this.#view.getBigInt64(this.#offset, true));
    this.#offset += 8;
    return value;
  };
  readonly flag = () => this.u32() !== 0;
  readonly bytes = () => {
    const length = this.u32();
    if (this.#offset + length > this.#payload.byteLength) {
      return Effect.die("Malformed codec result.");
    }
    const value = this.#payload.slice(this.#offset, this.#offset + length);
    this.#offset += length;
    return Effect.succeed(value);
  };
  readonly text = () => Effect.map(this.bytes(), (value) => decoder.decode(value));
  readonly optionalBytes = () => (this.flag() ? Effect.asSome(this.bytes()) : Effect.succeedNone);
  readonly optionalText = () =>
    this.flag()
      ? Effect.map(this.bytes(), (value) => Option.some(decoder.decode(value)))
      : Effect.succeedNone;
  readonly optionalI64 = () => {
    const present = this.flag();
    const value = this.i64();
    return present ? Option.some(value) : Option.none<number>();
  };
  readonly list = <A, E>(read: () => Effect.Effect<A, E>) =>
    Effect.forEach(Array.from({ length: this.u32() }), read);
}

type CodecFailure = {
  readonly code: string;
  readonly asn1Code: Option.Option<typeof Asn1ErrorCodeSchema.Type>;
  readonly operation: string;
  readonly reason: string;
};

const decodeFailure = Effect.fnUntraced(function* (payload: Uint8Array) {
  const read = new Reader(payload);
  const code = yield* read.text();
  const asn1 = yield* read.text();
  const operation = yield* read.text();
  const reason = yield* read.text();
  return {
    code,
    asn1Code: Schema.decodeUnknownOption(Asn1ErrorCodeSchema)(asn1),
    operation,
    reason,
  } satisfies CodecFailure;
});

const loadFailed = (reason: string) =>
  new PdfCoreError({
    code: PdfCoreErrorCodeValue.wasmLoadFailed,
    operation: PdfCoreOperationValue.load,
    reason,
  });

const instantiate = (module: WebAssembly.Module) =>
  Effect.tryPromise({
    try: () => WebAssembly.instantiate(module),
    catch: () => loadFailed("The codecs WebAssembly module could not be instantiated."),
  }).pipe(
    Effect.flatMap((instance) =>
      Schema.decodeUnknownEffect(CodecsExportsSchema)(instance.exports).pipe(
        Effect.mapError(() => loadFailed("The codecs WebAssembly exports are invalid.")),
      ),
    ),
  );

const run = Effect.fnUntraced(function* (
  exports: CodecsExports,
  entry: CodecEntry,
  fields: ReadonlyArray<Field>,
  secret: boolean,
) {
  const length = fields.reduce((total, field) => total + fieldLength(field), 0);
  if (length > MAX_INPUT) {
    return yield* new PdfCoreError({
      code: PdfCoreErrorCodeValue.limitExceeded,
      reason: "The encoded codecs request exceeds 64 MiB.",
    });
  }
  const release = secret ? exports.codecs_wipe : exports.sk_free;
  const input = exports.sk_alloc(length) >>> 0;
  if (input === 0) {
    return yield* new PdfCoreError({
      code: PdfCoreErrorCodeValue.limitExceeded,
      reason: "The codecs module could not allocate the request.",
    });
  }
  const changed = () =>
    new PdfCoreError({
      code: PdfCoreErrorCodeValue.invalidOptions,
      reason: "The codecs input changed during serialization.",
    });
  return yield* Effect.gen(function* () {
    const complete = yield* Effect.try({
      try: () => writeRequest(fields, new Uint8Array(exports.memory.buffer, input, length)),
      catch: changed,
    });
    if (!complete) return yield* changed();
    const result = exports[entry](input, length) >>> 0;
    if (result === 0)
      return yield* new PdfCoreError({
        code: PdfCoreErrorCodeValue.limitExceeded,
        reason: "The codecs module returned no result.",
      });
    const header = new DataView(exports.memory.buffer, result, HEADER_LEN);
    const total = header.getUint32(0, true);
    const status = header.getUint32(4, true);
    const payload = new Uint8Array(
      exports.memory.buffer,
      result + HEADER_LEN,
      total - HEADER_LEN,
    ).slice();
    release(result, total);
    return { status, payload };
  }).pipe(Effect.ensuring(Effect.sync(() => release(input, length))));
});

const hashCode = (hash: HashAlgorithm): number =>
  Match.value(hash).pipe(
    Match.when("sha1", () => 1),
    Match.when("sha256", () => 2),
    Match.when("sha384", () => 3),
    Match.when("sha512", () => 4),
    Match.exhaustive,
  );

const hashOf = (code: number): HashAlgorithm | undefined => HashAlgorithmSchema.literals[code - 1];

const asn1Of = (failure: CodecFailure) =>
  Option.match(failure.asn1Code, { onNone: () => ({}), onSome: (asn1Code) => ({ asn1Code }) });

const cmsFailure = (operation: CmsOperation) => (failure: CodecFailure) =>
  Schema.decodeUnknownEffect(CmsErrorCodeSchema)(failure.code).pipe(
    Effect.orDie,
    Effect.flatMap((code) =>
      Effect.fail(new CmsError({ code, reason: failure.reason, operation, ...asn1Of(failure) })),
    ),
  );

const certificateFailure = (failure: CodecFailure) =>
  Schema.decodeUnknownEffect(CertificateErrorCodeSchema)(failure.code).pipe(
    Effect.orDie,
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
    Effect.orDie,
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
    Effect.orDie,
    Effect.flatMap((code) => Effect.fail(new RevocationError({ code }))),
  );

export type CodecName = {
  readonly commonName: string | null;
  readonly organization: string | null;
  readonly organizationalUnit: string | null;
  readonly country: string | null;
  readonly state: string | null;
  readonly locality: string | null;
  readonly raw: string;
};

export type CodecCertificate = {
  readonly serialNumber: string;
  readonly subject: CodecName;
  readonly issuer: CodecName;
  readonly notBefore: Date;
  readonly notAfter: Date;
  readonly subjectAltName: string | null;
  readonly publicKeyDer: Uint8Array;
  readonly holderKind: "e-cnpj" | "e-cpf" | "other";
  readonly cpf: string | null;
  readonly cnpj: string | null;
  readonly profile: CodecCertificateProfile | undefined;
};

export type CodecCertificateProfile = {
  readonly signatureAlgorithmOid: string;
  readonly publicKey: { readonly kind: "rsa" | "ec" | "unsupported"; readonly bits: number };
  readonly policies: ReadonlyArray<string>;
  readonly ocspUrls: ReadonlyArray<string>;
  readonly caIssuerUrls: ReadonlyArray<string>;
  readonly crlUrls: ReadonlyArray<string>;
  readonly keyUsage: number | undefined;
  readonly certificateAuthority: boolean;
  readonly selfIssued: boolean;
};

export type SignatureCheck = {
  readonly scheme: "unsupported" | "rsaPkcs1" | "rsaPss" | "ecdsa";
  readonly hash: HashAlgorithm | undefined;
  readonly parameter: number;
  readonly saltLength: number;
  readonly spki: Uint8Array;
  readonly signature: Uint8Array;
  readonly data: Uint8Array | undefined;
};

export type CertificationPath =
  | { readonly kind: "notEvaluated" }
  | {
      readonly kind: "valid";
      readonly chain: ReadonlyArray<Uint8Array>;
      readonly checks: ReadonlyArray<SignatureCheck>;
    }
  | { readonly kind: "failed"; readonly reason: CertificationPathFailure };

export const CertificationPathFailure = Schema.Literals([
  "issuerNotFound",
  "keyCertSignMissing",
  "notCertificateAuthority",
  "outsideValidity",
  "pathLengthExceeded",
  "signingKeyUsageMissing",
  "tooLong",
  "tooManyCandidates",
  "unsupportedExtension",
]);
export type CertificationPathFailure = (typeof CertificationPathFailure)["Type"];

export type SignaturePolicyReport = {
  readonly oid: string;
  readonly hashAlgorithm: HashAlgorithm | undefined;
  readonly hash: Uint8Array | undefined;
};

export type SignedAttributeReport = {
  readonly type: string;
  readonly valueOids: ReadonlyArray<string>;
  readonly policyId: string | null;
};

export type SignerReport = {
  readonly digest: HashAlgorithm | undefined;
  readonly signedAttributes: Uint8Array | undefined;
  readonly messageDigest: Uint8Array | undefined;
  readonly signingTime: Date | undefined;
  readonly serialNumber: string | null;
  readonly signature: Uint8Array;
  readonly timestampTokens: ReadonlyArray<Uint8Array>;
  readonly certificate: Uint8Array | undefined;
  readonly commonName: string | null;
  readonly timestampAuthority: boolean;
  readonly check: SignatureCheck | undefined;
  readonly contentDigest: "absent" | "match" | "mismatch";
  readonly ess: "missing" | "bound" | "unbound";
  readonly policy: SignaturePolicyReport | undefined;
  readonly attributes: ReadonlyArray<SignedAttributeReport>;
  readonly path: CertificationPath;
};

export type TimestampInfo = {
  readonly genTime: Date;
  readonly hash: HashAlgorithm | undefined;
  readonly hashedMessage: Uint8Array;
  readonly nonce: Uint8Array | undefined;
};

export type SignedDataReport = {
  readonly contentType: string;
  readonly content: Uint8Array | undefined;
  readonly timestamp: TimestampInfo | undefined;
  readonly certificates: ReadonlyArray<Uint8Array>;
  readonly revocation: {
    readonly crls: ReadonlyArray<Uint8Array>;
    readonly ocsp: ReadonlyArray<Uint8Array>;
  };
  readonly signerCount: number;
  readonly signer: SignerReport | undefined;
};

export const SignedDataRequestSchema = Schema.Struct({
  cms: Schema.Uint8Array,
  certificates: Schema.optional(Schema.Array(Schema.Uint8Array)),
  roots: Schema.optional(Schema.Array(Schema.Uint8Array)),
  at: Schema.Date,
  inspect: Schema.optional(Schema.Boolean),
  timestamp: Schema.optional(Schema.Boolean),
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

export type DetachedTemplate = {
  readonly template: Uint8Array;
  readonly signedAttributes: Uint8Array;
  readonly signatureOffset: number;
  readonly signatureLength: number;
};

export type RevocationVerdictReport =
  | { readonly status: "good" }
  | { readonly status: "unknown" }
  | { readonly status: "revoked"; readonly at: Date; readonly reason: number | undefined }
  | { readonly status: "malformed" };

export type OcspResponder = {
  readonly delegation: SignatureCheck | undefined;
  readonly response: SignatureCheck;
};

export type OcspReport = {
  readonly responders: ReadonlyArray<OcspResponder>;
  readonly verdict: RevocationVerdictReport;
};

export type CrlReport = {
  readonly check: SignatureCheck;
  readonly verdict: RevocationVerdictReport;
};

export const RevocationEvidenceRequestSchema = Schema.Struct({
  evidence: Schema.Uint8Array,
  signer: Schema.Uint8Array,
  issuer: Schema.Uint8Array,
  at: Schema.Date,
});
export type RevocationEvidenceRequest = (typeof RevocationEvidenceRequestSchema)["Type"];

const schemes = ["unsupported", "rsaPkcs1", "rsaPss", "ecdsa"] satisfies ReadonlyArray<
  SignatureCheck["scheme"]
>;

const contentDigests = ["absent", "match", "mismatch"] satisfies ReadonlyArray<
  SignerReport["contentDigest"]
>;
const essBindings = ["missing", "bound", "unbound"] satisfies ReadonlyArray<SignerReport["ess"]>;

const readCheck = Effect.fnUntraced(function* (read: Reader) {
  const scheme = schemes[read.u32()] ?? "unsupported";
  const hash = hashOf(read.u32());
  const parameter = read.u32();
  const saltLength = read.u32();
  const spki = yield* read.bytes();
  const signature = yield* read.bytes();
  const data = Option.getOrUndefined(yield* read.optionalBytes());
  return { scheme, hash, parameter, saltLength, spki, signature, data } satisfies SignatureCheck;
});

const readPath = Effect.fnUntraced(function* (read: Reader) {
  const kind = read.u32();
  if (kind === 1) {
    const chain = yield* read.list(read.bytes);
    const checks = yield* read.list(() => readCheck(read));
    return { kind: "valid", chain, checks } satisfies CertificationPath;
  }
  if (kind === 2) {
    const reason = yield* read
      .text()
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(CertificationPathFailure)), Effect.orDie);
    return { kind: "failed", reason } satisfies CertificationPath;
  }
  return { kind: "notEvaluated" } satisfies CertificationPath;
});

const readAttribute = Effect.fnUntraced(function* (read: Reader) {
  const type = yield* read.text();
  const valueOids = yield* read.list(read.text);
  const policyId = Option.getOrNull(yield* read.optionalText());
  return { type, valueOids, policyId } satisfies SignedAttributeReport;
});

const readPolicy = Effect.fnUntraced(function* (read: Reader) {
  const oid = yield* read.text();
  const hashAlgorithm = hashOf(read.u32());
  const hash = Option.getOrUndefined(yield* read.optionalBytes());
  return { oid, hashAlgorithm, hash } satisfies SignaturePolicyReport;
});

const readSigner = Effect.fnUntraced(function* (read: Reader, inspect: boolean) {
  const digest = hashOf(read.u32());
  const signedAttributes = Option.getOrUndefined(yield* read.optionalBytes());
  const messageDigest = Option.getOrUndefined(yield* read.optionalBytes());
  const signingTime = Option.getOrUndefined(
    Option.map(read.optionalI64(), (millis) => new Date(millis)),
  );
  const serialNumber = Option.getOrNull(yield* read.optionalText());
  const signature = yield* read.bytes();
  const timestampTokens = yield* read.list(read.bytes);
  const certificate = Option.getOrUndefined(yield* read.optionalBytes());
  const commonName = Option.getOrNull(yield* read.optionalText());
  const timestampAuthority = read.flag();
  const check = read.flag() ? yield* readCheck(read) : undefined;
  const contentDigest = contentDigests[read.u32()] ?? "absent";
  const ess = essBindings[read.u32()] ?? "missing";
  const policy = read.flag() ? yield* readPolicy(read) : undefined;
  const attributes = inspect ? yield* read.list(() => readAttribute(read)) : [];
  const path = yield* readPath(read);
  return {
    digest,
    signedAttributes,
    messageDigest,
    signingTime,
    serialNumber,
    signature,
    timestampTokens,
    certificate,
    commonName,
    timestampAuthority,
    check,
    contentDigest,
    ess,
    policy,
    attributes,
    path,
  } satisfies SignerReport;
});

const readSignedData = Effect.fnUntraced(function* (read: Reader, inspect: boolean) {
  const contentType = yield* read.text();
  const content = Option.getOrUndefined(yield* read.optionalBytes());
  const timestamp = read.flag()
    ? {
        genTime: new Date(read.i64()),
        hash: hashOf(read.u32()),
        hashedMessage: yield* read.bytes(),
        nonce: Option.getOrUndefined(yield* read.optionalBytes()),
      }
    : undefined;
  const certificates = yield* read.list(read.bytes);
  const crls = yield* read.list(read.bytes);
  const ocsp = yield* read.list(read.bytes);
  const signerCount = read.u32();
  const signer = read.flag() ? yield* readSigner(read, inspect) : undefined;
  return {
    contentType,
    content,
    timestamp,
    certificates,
    revocation: { crls, ocsp },
    signerCount,
    signer,
  } satisfies SignedDataReport;
});

const readVerdict = (read: Reader): RevocationVerdictReport => {
  const kind = read.u32();
  const at = read.i64();
  const hasReason = read.flag();
  const reason = read.u32();
  return Match.value(kind).pipe(
    Match.when(0, (): RevocationVerdictReport => ({ status: "good" })),
    Match.when(1, (): RevocationVerdictReport => ({ status: "unknown" })),
    Match.when(2, (): RevocationVerdictReport => ({
      status: "revoked",
      at: new Date(at),
      reason: hasReason ? reason : undefined,
    })),
    Match.orElse((): RevocationVerdictReport => ({ status: "malformed" })),
  );
};

const readCertificateName = Effect.fnUntraced(function* (read: Reader) {
  const field = () => Effect.map(read.optionalText(), Option.getOrNull);
  return {
    commonName: yield* field(),
    organization: yield* field(),
    organizationalUnit: yield* field(),
    country: yield* field(),
    state: yield* field(),
    locality: yield* field(),
    raw: yield* read.text(),
  } satisfies CodecName;
});

const holderKinds = ["e-cnpj", "e-cpf", "other"] satisfies ReadonlyArray<
  CodecCertificate["holderKind"]
>;

const publicKeyKinds = ["unsupported", "rsa", "ec"] satisfies ReadonlyArray<
  CodecCertificateProfile["publicKey"]["kind"]
>;

const readCertificateProfile = Effect.fnUntraced(function* (read: Reader) {
  const signatureAlgorithmOid = yield* read.text();
  const kind = publicKeyKinds[read.u32()];
  if (kind === undefined) return yield* Effect.die("Unknown public key kind in the codec report.");
  const bits = read.u32();
  const policies = yield* read.list(read.text);
  const ocspUrls = yield* read.list(read.text);
  const caIssuerUrls = yield* read.list(read.text);
  const crlUrls = yield* read.list(read.text);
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
  } satisfies CodecCertificateProfile;
});

const readCertificate = Effect.fnUntraced(function* (read: Reader) {
  const serialNumber = yield* read.text();
  const subject = yield* readCertificateName(read);
  const issuer = yield* readCertificateName(read);
  const notBefore = new Date(read.i64() * 1000);
  const notAfter = new Date(read.i64() * 1000);
  const subjectAltName = Option.getOrNull(yield* read.optionalText());
  const publicKeyDer = yield* read.bytes();
  const kind = yield* read.text();
  const holderKind = holderKinds.find((candidate) => candidate === kind) ?? "other";
  const cpf = Option.getOrNull(yield* read.optionalText());
  const cnpj = Option.getOrNull(yield* read.optionalText());
  const profile = read.flag() ? yield* readCertificateProfile(read) : undefined;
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
  } satisfies CodecCertificate;
});

const call = <A, E>(
  exports: CodecsExports,
  entry: CodecEntry,
  fields: ReadonlyArray<Field>,
  decode: (read: Reader) => Effect.Effect<A>,
  fail: (failure: CodecFailure) => Effect.Effect<never, E>,
  secret = false,
): Effect.Effect<A, E | PdfCoreError> =>
  Effect.acquireUseRelease(
    run(exports, entry, fields, secret),
    ({ status, payload }) =>
      Effect.gen(function* () {
        if (status === STATUS_FAILED) return yield* fail(yield* decodeFailure(payload));
        if (status !== STATUS_OK) return yield* Effect.die("Unknown codecs result status.");
        return yield* decode(new Reader(payload));
      }),
    ({ payload }) =>
      Effect.sync(() => {
        if (secret) payload.fill(0);
      }),
  );

const pkcs12Open = (exports: CodecsExports, pfx: Uint8Array, phrase: Uint8Array) =>
  call(
    exports,
    "codecs_pkcs12_open",
    [bytes(pfx), bytes(phrase)],
    (read) =>
      Effect.gen(function* () {
        const certificate = yield* read.bytes();
        const chain = yield* read.list(read.bytes);
        const privateKey = yield* read.bytes();
        return { certificate, chain, privateKey } satisfies Pkcs12Result;
      }),
    cryptoFailure,
    true,
  );

const wipeMemory = (exports: CodecsExports) =>
  Effect.sync(() => new Uint8Array(exports.memory.buffer).fill(0));

export const makeCodecs = Effect.fnUntraced(function* (
  load: Effect.Effect<WebAssembly.Module, PdfCoreError>,
) {
  const module = yield* Effect.cachedWithTTL(load, (exit) =>
    Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  );
  const instance = yield* wasmInstanceRef(Effect.flatMap(module, instantiate));
  const shared = <A, E>(
    entry: CodecEntry,
    fields: ReadonlyArray<Field>,
    decode: (read: Reader) => Effect.Effect<A>,
    fail: (failure: CodecFailure) => Effect.Effect<never, E>,
  ): Effect.Effect<A, E | PdfCoreError> =>
    withWasmInstance(instance, (exports) => call(exports, entry, fields, decode, fail));
  return {
    module,
    load: withWasmInstance(instance, () => Effect.void),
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
            (exports) =>
              Effect.acquireUseRelease(
                Effect.sync(() => encoder.encode(Redacted.value(password))),
                (phrase) => pkcs12Open(exports, pfx, phrase),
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
        (read) =>
          Effect.gen(function* () {
            const template = yield* read.bytes();
            const signedAttributes = yield* read.bytes();
            const signatureOffset = read.u32();
            const signatureLength = read.u32();
            return {
              template,
              signedAttributes,
              signatureOffset,
              signatureLength,
            } satisfies DetachedTemplate;
          }),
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
        ],
        (read) => readSignedData(read, request.inspect === true),
        cmsFailure(operation),
      ),
    unpad: (padded: Uint8Array, operation: CmsOperation) =>
      shared(
        "codecs_unpad",
        [bytes(padded)],
        (read) => Effect.succeed(inputView(padded).subarray(0, read.u32())),
        cmsFailure(operation),
      ),
    timestampRequest: (hash: HashAlgorithm, imprint: Uint8Array, random: Uint8Array) =>
      shared(
        "codecs_timestamp_request",
        [u32(hashCode(hash)), bytes(imprint), bytes(random)],
        (read) =>
          Effect.gen(function* () {
            const der = yield* read.bytes();
            const nonce = yield* read.bytes();
            return { der, nonce };
          }),
        cmsFailure("cms.timestamp"),
      ),
    timestampResponse: (response: Uint8Array) =>
      shared(
        "codecs_timestamp_response",
        [bytes(response)],
        (read) =>
          Effect.gen(function* () {
            const status = read.u32();
            const token = Option.getOrUndefined(yield* read.optionalBytes());
            return { status, token };
          }),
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
        (read) =>
          Effect.gen(function* () {
            const responders = yield* read.list(() =>
              Effect.gen(function* () {
                const delegation = read.flag() ? yield* readCheck(read) : undefined;
                const response = yield* readCheck(read);
                return { delegation, response } satisfies OcspResponder;
              }),
            );
            const verdict = readVerdict(read);
            return { responders, verdict } satisfies OcspReport;
          }),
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
        (read) =>
          Effect.gen(function* () {
            const check = yield* readCheck(read);
            const verdict = readVerdict(read);
            return { check, verdict } satisfies CrlReport;
          }),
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
