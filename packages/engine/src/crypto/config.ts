import type { Locale } from "../locale.js";
import { Match, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Asn1ErrorCodeSchema } from "../asn1.js";

export const HashAlgorithmSchema = Schema.Literals(["sha1", "sha256", "sha384", "sha512"]);
export type HashAlgorithm = (typeof HashAlgorithmSchema)["Type"];

export const digestAlgorithm = (algorithm: HashAlgorithm): Digest.Algorithm =>
  Match.value(algorithm).pipe(
    Match.when("sha1", () => Digest.sha1),
    Match.when("sha256", () => Digest.sha256),
    Match.when("sha384", () => Digest.sha384),
    Match.when("sha512", () => Digest.sha512),
    Match.exhaustive,
  );

export const CryptoErrorCodeSchema = Schema.Literals([
  "crypto.DECODE_ERROR",
  "crypto.INVALID_FORMAT",
  "crypto.UNSUPPORTED_ALGORITHM",
  "crypto.WRONG_PASSWORD",
  "crypto.NO_CERTIFICATE",
  "crypto.NO_PRIVATE_KEY",
  "crypto.CORRUPTED_FILE",
  "crypto.LIMIT_EXCEEDED",
  "crypto.CIPHER_ERROR",
  "crypto.UNAVAILABLE_CONTEXT",
  "crypto.UNKNOWN",
]);
export type CryptoErrorCode = (typeof CryptoErrorCodeSchema)["Type"];
export const CryptoErrorCodeValue = {
  decodeError: "crypto.DECODE_ERROR",
  invalidFormat: "crypto.INVALID_FORMAT",
  unsupportedAlgorithm: "crypto.UNSUPPORTED_ALGORITHM",
  wrongPassword: "crypto.WRONG_PASSWORD",
  noCertificate: "crypto.NO_CERTIFICATE",
  noPrivateKey: "crypto.NO_PRIVATE_KEY",
  corruptedFile: "crypto.CORRUPTED_FILE",
  limitExceeded: "crypto.LIMIT_EXCEEDED",
  cipherError: "crypto.CIPHER_ERROR",
  unavailableContext: "crypto.UNAVAILABLE_CONTEXT",
  unknown: "crypto.UNKNOWN",
} satisfies Record<string, CryptoErrorCode>;

export const CryptoOperationSchema = Schema.Literals([
  "pkcs12.decode",
  "pkcs12.mac",
  "pkcs12.decrypt",
  "cipher.aes",
  "cipher.des",
  "cipher.rc2",
]);

const cryptoErrorMessagesEnUs = {
  "crypto.DECODE_ERROR": "Failed to decode PKCS#12 ASN.1.",
  "crypto.INVALID_FORMAT": "Unsupported PKCS#12 format.",
  "crypto.UNSUPPORTED_ALGORITHM": "Unsupported PKCS#12 encryption algorithm.",
  "crypto.WRONG_PASSWORD": "Wrong PKCS#12 password.",
  "crypto.NO_CERTIFICATE": "No certificate found in PKCS#12 file.",
  "crypto.NO_PRIVATE_KEY": "No private key found in PKCS#12 file.",
  "crypto.CORRUPTED_FILE": "Corrupted PKCS#12 file.",
  "crypto.LIMIT_EXCEEDED":
    "The PKCS#12 file needs more key derivation work than the library allows.",
  "crypto.CIPHER_ERROR": "Cipher operation failed.",
  "crypto.UNAVAILABLE_CONTEXT":
    "PKCS#12 private keys open only in a dedicated worker or a server runtime.",
  "crypto.UNKNOWN": "Unknown crypto failure.",
} satisfies Record<CryptoErrorCode, string>;

export const cryptoErrorMessages = {
  "en-US": cryptoErrorMessagesEnUs,
  "pt-BR": {
    "crypto.DECODE_ERROR": "Não foi possível decodificar o ASN.1 do PKCS#12.",
    "crypto.INVALID_FORMAT": "Formato de PKCS#12 não suportado.",
    "crypto.UNSUPPORTED_ALGORITHM": "Algoritmo de criptografia do PKCS#12 não suportado.",
    "crypto.WRONG_PASSWORD": "Senha do PKCS#12 incorreta.",
    "crypto.NO_CERTIFICATE": "Nenhum certificado encontrado no arquivo PKCS#12.",
    "crypto.NO_PRIVATE_KEY": "Nenhuma chave privada encontrada no arquivo PKCS#12.",
    "crypto.CORRUPTED_FILE": "Arquivo PKCS#12 corrompido.",
    "crypto.LIMIT_EXCEEDED":
      "O arquivo PKCS#12 exige mais derivação de chave do que a biblioteca permite.",
    "crypto.CIPHER_ERROR": "A operação de cifra falhou.",
    "crypto.UNAVAILABLE_CONTEXT":
      "Chaves privadas PKCS#12 só podem ser abertas em um worker dedicado ou em um runtime de servidor.",
    "crypto.UNKNOWN": "Falha de criptografia desconhecida.",
  },
} satisfies Record<Locale, Record<CryptoErrorCode, string>>;

const cryptoErrorReasonOverridableByCode = {
  "crypto.DECODE_ERROR": true,
  "crypto.INVALID_FORMAT": true,
  "crypto.UNSUPPORTED_ALGORITHM": true,
  "crypto.WRONG_PASSWORD": false,
  "crypto.NO_CERTIFICATE": false,
  "crypto.NO_PRIVATE_KEY": false,
  "crypto.CORRUPTED_FILE": true,
  "crypto.LIMIT_EXCEEDED": false,
  "crypto.CIPHER_ERROR": true,
  "crypto.UNAVAILABLE_CONTEXT": false,
  "crypto.UNKNOWN": true,
} satisfies Record<CryptoErrorCode, boolean>;

export class CryptoError extends Schema.TaggedError<
  CryptoError,
  { readonly brand: unique symbol }
>()("CryptoError", {
  code: CryptoErrorCodeSchema,
  reason: Schema.optional(Schema.String),
  operation: Schema.optional(CryptoOperationSchema),
  asn1Code: Schema.optional(Asn1ErrorCodeSchema),
}) {
  get message(): string {
    const defaultMessage = cryptoErrorMessagesEnUs[this.code];
    return cryptoErrorReasonOverridableByCode[this.code]
      ? (this.reason ?? defaultMessage)
      : defaultMessage;
  }
}

export const Pkcs12ResultSchema = Schema.Struct({
  certificate: Schema.Uint8Array,
  privateKey: Schema.Uint8Array,
  chain: Schema.Array(Schema.Uint8Array),
});
export type Pkcs12Result = (typeof Pkcs12ResultSchema)["Type"];
