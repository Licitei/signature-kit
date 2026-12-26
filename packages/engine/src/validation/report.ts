import { Schema } from "effect";
import type { Locale } from "../locale.js";
import { PdfLtvLevel } from "./config.js";
import { PageIndex, Sha256 } from "../contracts/signing.js";

export const VALIDATION_REPORT_VERSION = 1;

export const ValidationStatus = Schema.Literals([
  "valid",
  "validWithWarnings",
  "invalid",
  "indeterminate",
]);
export type ValidationStatus = (typeof ValidationStatus)["Type"];

export const EtsiIndication = Schema.Literals(["TOTAL-PASSED", "INDETERMINATE", "TOTAL-FAILED"]);
export type EtsiIndication = (typeof EtsiIndication)["Type"];

export const EtsiSubIndication = Schema.Literals([
  "FORMAT_FAILURE",
  "HASH_FAILURE",
  "SIG_CRYPTO_FAILURE",
  "REVOKED",
  "EXPIRED",
  "NOT_YET_VALID",
  "SIG_CONSTRAINTS_FAILURE",
  "CHAIN_CONSTRAINTS_FAILURE",
  "CERTIFICATE_CHAIN_GENERAL_FAILURE",
  "CRYPTO_CONSTRAINTS_FAILURE",
  "CRYPTO_CONSTRAINTS_FAILURE_NO_POE",
  "NO_SIGNING_CERTIFICATE_FOUND",
  "NO_CERTIFICATE_CHAIN_FOUND",
  "REVOKED_NO_POE",
  "REVOKED_CA_NO_POE",
  "TIMESTAMP_ORDER_FAILURE",
  "OUT_OF_BOUNDS_NO_POE",
  "TRY_LATER",
  "SIGNED_DATA_NOT_FOUND",
]);
export type EtsiSubIndication = (typeof EtsiSubIndication)["Type"];

export const ValidationCode = Schema.Literals([
  "noSignatures",
  "unreadableDocument",
  "encryptedDocument",
  "modifiedAfterSigning",
  "trailingBytes",
  "unknownChangesAfterSigning",
  "signatureIntact",
  "byteRangeInvalid",
  "unsupportedSignatureFormat",
  "signatureDataMalformed",
  "digestMismatch",
  "signatureMismatch",
  "signerCertificateMissing",
  "chainUntrusted",
  "forgedTrustAnchor",
  "chainConstraintsFailure",
  "chainGeneralFailure",
  "chainSearchLimitReached",
  "certificateExpired",
  "certificateNotYetValid",
  "certificateOutOfBoundsNoProof",
  "certificateExpiredSinceSigning",
  "certificateNotForSigning",
  "revoked",
  "revokedNoProof",
  "revokedAfterSigning",
  "caRevoked",
  "certificateOnHold",
  "revocationNotChecked",
  "revocationEvidenceInvalid",
  "revocationFetchFailed",
  "fetchedEvidenceUnusable",
  "caRevocationNotChecked",
  "timestampInvalid",
  "timestampUntrusted",
  "timestampChainSearchLimitReached",
  "timestampRevocationNotChecked",
  "timestampOrderContradictory",
  "contentTimestampNotVerified",
  "noTimestamp",
  "claimedTimeMismatch",
  "weakDigestAlgorithm",
  "weakKey",
  "mdpViolation",
  "pageContentChangedAfterSigning",
  "unknownObjectsAfterSigning",
  "forbiddenChangesAfterSigning",
  "signedTextCovered",
  "signedTextNotChecked",
  "fieldAppearanceChanged",
  "permittedChangesAfterSigning",
  "rubricsAfterSigning",
  "laterRevisions",
  "ltvIncomplete",
  "notIcpBrasil",
  "noSignaturePolicy",
  "documentTimestampInvalid",
  "documentTimestampValid",
]);
export type ValidationCode = (typeof ValidationCode)["Type"];

export const ValidationSeverity = Schema.Literals(["error", "indeterminate", "warning", "info"]);
export type ValidationSeverity = (typeof ValidationSeverity)["Type"];

export const validationSeverities = {
  noSignatures: "indeterminate",
  unreadableDocument: "error",
  encryptedDocument: "indeterminate",
  modifiedAfterSigning: "error",
  trailingBytes: "error",
  unknownChangesAfterSigning: "error",
  signatureIntact: "info",
  byteRangeInvalid: "error",
  unsupportedSignatureFormat: "indeterminate",
  signatureDataMalformed: "error",
  digestMismatch: "error",
  signatureMismatch: "error",
  signerCertificateMissing: "indeterminate",
  chainUntrusted: "indeterminate",
  forgedTrustAnchor: "error",
  chainConstraintsFailure: "indeterminate",
  chainGeneralFailure: "indeterminate",
  chainSearchLimitReached: "indeterminate",
  certificateExpired: "error",
  certificateNotYetValid: "error",
  certificateOutOfBoundsNoProof: "indeterminate",
  certificateExpiredSinceSigning: "info",
  certificateNotForSigning: "indeterminate",
  revoked: "error",
  revokedNoProof: "indeterminate",
  revokedAfterSigning: "warning",
  caRevoked: "indeterminate",
  certificateOnHold: "indeterminate",
  revocationNotChecked: "indeterminate",
  revocationEvidenceInvalid: "warning",
  revocationFetchFailed: "warning",
  fetchedEvidenceUnusable: "warning",
  caRevocationNotChecked: "warning",
  timestampInvalid: "warning",
  timestampUntrusted: "warning",
  timestampChainSearchLimitReached: "warning",
  timestampRevocationNotChecked: "warning",
  timestampOrderContradictory: "indeterminate",
  contentTimestampNotVerified: "warning",
  noTimestamp: "info",
  claimedTimeMismatch: "warning",
  weakDigestAlgorithm: "indeterminate",
  weakKey: "indeterminate",
  mdpViolation: "error",
  pageContentChangedAfterSigning: "error",
  unknownObjectsAfterSigning: "error",
  forbiddenChangesAfterSigning: "error",
  signedTextCovered: "warning",
  signedTextNotChecked: "warning",
  fieldAppearanceChanged: "warning",
  permittedChangesAfterSigning: "info",
  rubricsAfterSigning: "info",
  laterRevisions: "info",
  ltvIncomplete: "info",
  notIcpBrasil: "info",
  noSignaturePolicy: "info",
  documentTimestampInvalid: "warning",
  documentTimestampValid: "info",
} satisfies Record<ValidationCode, ValidationSeverity>;

export const validationMessages = {
  "pt-BR": {
    noSignatures: "O documento não contém assinaturas digitais.",
    unreadableDocument: "O arquivo não pôde ser lido como um PDF íntegro.",
    encryptedDocument:
      "O PDF está protegido por senha. Desbloqueie o documento com a senha para validar as assinaturas.",
    modifiedAfterSigning: "O documento foi alterado depois de assinado.",
    trailingBytes: "Há dados após a última revisão do PDF que nenhuma assinatura cobre.",
    unknownChangesAfterSigning:
      "Há alterações após a assinatura que não puderam ser classificadas.",
    signatureIntact: "A assinatura está íntegra e o conteúdo assinado não foi alterado.",
    byteRangeInvalid: "A região assinada (ByteRange) é inválida.",
    unsupportedSignatureFormat: "O formato desta assinatura não é suportado.",
    signatureDataMalformed: "Os dados da assinatura estão corrompidos.",
    digestMismatch: "O resumo criptográfico não confere: o conteúdo assinado foi modificado.",
    signatureMismatch: "O valor da assinatura não confere com a chave do certificado.",
    signerCertificateMissing: "O certificado do signatário não está presente na assinatura.",
    chainUntrusted:
      "O certificado não leva a uma raiz confiável (ICP-Brasil ou lista configurada).",
    forgedTrustAnchor:
      "A cadeia termina em uma raiz que imita uma raiz confiável, mas não é ela: certificado forjado.",
    chainConstraintsFailure:
      "A cadeia de certificados viola restrições das autoridades certificadoras.",
    chainGeneralFailure: "Não foi possível montar a cadeia de certificados.",
    chainSearchLimitReached:
      "A busca pela cadeia de certificados parou no limite antes de testar todos os caminhos.",
    certificateExpired: "O certificado já estava expirado no momento da assinatura.",
    certificateNotYetValid: "O certificado ainda não era válido no momento da assinatura.",
    certificateOutOfBoundsNoProof:
      "O certificado está fora da validade e não há carimbo do tempo provando que a assinatura foi feita dentro dela.",
    certificateExpiredSinceSigning:
      "O certificado expirou depois da assinatura; o carimbo do tempo prova que foi assinado dentro da validade.",
    certificateNotForSigning: "O certificado não declara uso para assinatura digital.",
    revoked: "O certificado do signatário estava revogado no momento da assinatura.",
    revokedNoProof:
      "O certificado está revogado e não há carimbo do tempo provando que a assinatura é anterior à revogação.",
    revokedAfterSigning:
      "O certificado foi revogado depois da assinatura; o carimbo do tempo prova que a assinatura é anterior.",
    caRevoked: "Uma autoridade certificadora da cadeia está revogada.",
    certificateOnHold:
      "Um certificado da cadeia está suspenso, e a suspensão ainda pode ser cancelada. Valide de novo mais tarde.",
    revocationNotChecked:
      "Não foi possível confirmar que o certificado não estava revogado (sem dados de revogação).",
    revocationEvidenceInvalid: "Há dados de revogação embutidos que não puderam ser validados.",
    revocationFetchFailed: "A consulta online de revogação (OCSP/LCR) falhou.",
    fetchedEvidenceUnusable:
      "Os certificados obtidos online não puderam ser usados; o resultado considera apenas as evidências do documento.",
    caRevocationNotChecked:
      "A revogação das autoridades certificadoras intermediárias não foi verificada.",
    timestampInvalid: "O carimbo do tempo da assinatura é inválido.",
    timestampUntrusted: "O carimbo do tempo não foi emitido por uma autoridade confiável.",
    timestampChainSearchLimitReached:
      "A busca pela cadeia do carimbo do tempo parou no limite antes de testar todos os caminhos.",
    timestampRevocationNotChecked:
      "Não foi possível confirmar que o certificado da autoridade de carimbo do tempo não estava revogado; a data do carimbo não foi usada como prova.",
    timestampOrderContradictory:
      "Os carimbos do tempo se contradizem: um carimbo é posterior a outro que o cobre, e não foi possível estabelecer a data da assinatura.",
    contentTimestampNotVerified:
      "Não foi possível verificar o carimbo do tempo do conteúdo; a data dele não foi usada como prova.",
    noTimestamp:
      "A assinatura não tem carimbo do tempo; a data informada é a declarada pelo signatário.",
    claimedTimeMismatch: "A data declarada pelo signatário difere da data do carimbo do tempo.",
    weakDigestAlgorithm: "A assinatura usa um algoritmo de resumo considerado fraco (SHA-1).",
    weakKey: "A chave do certificado é menor que o mínimo recomendado.",
    mdpViolation:
      "Alterações feitas depois da assinatura violam as permissões definidas pelo signatário.",
    pageContentChangedAfterSigning: "O conteúdo de páginas foi alterado depois da assinatura.",
    unknownObjectsAfterSigning: "Objetos não reconhecidos foram adicionados depois da assinatura.",
    forbiddenChangesAfterSigning: "Alterações não permitidas foram feitas depois da assinatura.",
    signedTextCovered:
      "Algo adicionado depois desta assinatura está sobre texto assinado. Compare com a versão assinada.",
    signedTextNotChecked:
      "Não foi possível ler todo o texto assinado para verificar se algo adicionado depois desta assinatura está sobre ele. Compare com a versão assinada.",
    fieldAppearanceChanged:
      "A aparência de um campo de formulário foi alterada sem alteração correspondente no valor.",
    permittedChangesAfterSigning:
      "Houve alterações permitidas depois da assinatura (novas assinaturas, campos ou dados de validação).",
    rubricsAfterSigning: "Rubricas foram adicionadas depois desta assinatura.",
    laterRevisions: "O documento tem revisões posteriores a esta assinatura.",
    ltvIncomplete:
      "O documento não contém todos os dados para ser validado no futuro sem consulta online.",
    notIcpBrasil: "O certificado não é da ICP-Brasil.",
    noSignaturePolicy: "A assinatura não declara política de assinatura ICP-Brasil.",
    documentTimestampInvalid: "O carimbo do tempo do documento é inválido ou não confiável.",
    documentTimestampValid: "O carimbo do tempo do documento é válido.",
  },
  "en-US": {
    noSignatures: "The document has no digital signatures.",
    unreadableDocument: "The file could not be read as a well-formed PDF.",
    encryptedDocument:
      "The PDF is password protected. Unlock it with its password to validate the signatures.",
    modifiedAfterSigning: "The document was changed after it was signed.",
    trailingBytes: "There is data after the last PDF revision that no signature covers.",
    unknownChangesAfterSigning: "Some changes after signing could not be classified.",
    signatureIntact: "The signature is intact and the signed content was not changed.",
    byteRangeInvalid: "The signed region (ByteRange) is invalid.",
    unsupportedSignatureFormat: "This signature format is not supported.",
    signatureDataMalformed: "The signature data is corrupt.",
    digestMismatch: "The digest does not match: the signed content was modified.",
    signatureMismatch: "The signature value does not match the certificate key.",
    signerCertificateMissing: "The signer certificate is not present in the signature.",
    chainUntrusted:
      "The certificate does not chain to a trusted root (ICP-Brasil or configured list).",
    forgedTrustAnchor:
      "The chain ends at a root that imitates a trusted root but is not it: forged certificate.",
    chainConstraintsFailure: "The certificate chain violates certification authority constraints.",
    chainGeneralFailure: "The certificate chain could not be built.",
    chainSearchLimitReached:
      "The certificate chain search stopped at its limit before trying every path.",
    certificateExpired: "The certificate had already expired when the document was signed.",
    certificateNotYetValid: "The certificate was not yet valid when the document was signed.",
    certificateOutOfBoundsNoProof:
      "The certificate is outside its validity and no timestamp proves the signature was made within it.",
    certificateExpiredSinceSigning:
      "The certificate expired after signing; the timestamp proves it was signed while valid.",
    certificateNotForSigning: "The certificate does not declare digital signature usage.",
    revoked: "The signer certificate was revoked when the document was signed.",
    revokedNoProof:
      "The certificate is revoked and no timestamp proves the signature predates the revocation.",
    revokedAfterSigning:
      "The certificate was revoked after signing; the timestamp proves the signature predates it.",
    caRevoked: "A certification authority in the chain is revoked.",
    certificateOnHold:
      "A certificate in the chain is on hold, and the hold can still be lifted. Validate again later.",
    revocationNotChecked:
      "It could not be confirmed that the certificate was not revoked (no revocation data).",
    revocationEvidenceInvalid: "Embedded revocation data could not be validated.",
    revocationFetchFailed: "The online revocation lookup (OCSP/CRL) failed.",
    fetchedEvidenceUnusable:
      "Certificates fetched online could not be used; the result relies only on the document's own evidence.",
    caRevocationNotChecked:
      "Revocation of the intermediate certification authorities was not checked.",
    timestampInvalid: "The signature timestamp is invalid.",
    timestampUntrusted: "The timestamp was not issued by a trusted authority.",
    timestampChainSearchLimitReached:
      "The timestamp chain search stopped at its limit before trying every path.",
    timestampRevocationNotChecked:
      "It could not be confirmed that the timestamp authority's certificate was not revoked; the timestamp was not used as proof of time.",
    timestampOrderContradictory:
      "The timestamps contradict each other: one is later than another that covers it, so the time of signing could not be established.",
    contentTimestampNotVerified:
      "The content timestamp could not be verified; its time was not used as proof.",
    noTimestamp: "The signature has no timestamp; the time shown is the one claimed by the signer.",
    claimedTimeMismatch: "The time claimed by the signer differs from the timestamp.",
    weakDigestAlgorithm: "The signature uses a digest algorithm considered weak (SHA-1).",
    weakKey: "The certificate key is shorter than the recommended minimum.",
    mdpViolation: "Changes made after signing violate the permissions set by the signer.",
    pageContentChangedAfterSigning: "Page content was changed after signing.",
    unknownObjectsAfterSigning: "Unrecognised objects were added after signing.",
    forbiddenChangesAfterSigning: "Changes that are not permitted were made after signing.",
    signedTextCovered:
      "Something added after this signature lies over signed text. Compare with the signed version.",
    signedTextNotChecked:
      "The signed text could not be read in full to check whether something added after this signature lies over it. Compare with the signed version.",
    fieldAppearanceChanged:
      "The appearance of a form field was changed without a matching change to its value.",
    permittedChangesAfterSigning:
      "Permitted changes were made after signing (new signatures, fields or validation data).",
    rubricsAfterSigning: "Initials were added after this signature.",
    laterRevisions: "The document has revisions after this signature.",
    ltvIncomplete:
      "The document does not hold all data needed to validate it later without going online.",
    notIcpBrasil: "The certificate is not an ICP-Brasil certificate.",
    noSignaturePolicy: "The signature does not declare an ICP-Brasil signature policy.",
    documentTimestampInvalid: "The document timestamp is invalid or untrusted.",
    documentTimestampValid: "The document timestamp is valid.",
  },
} satisfies Record<Locale, Record<ValidationCode, string>>;

export const ValidationIssue = Schema.Struct({
  code: ValidationCode,
  severity: ValidationSeverity,
});
export type ValidationIssue = (typeof ValidationIssue)["Type"];

export const ValidationVerdict = Schema.Struct({
  status: ValidationStatus,
  indication: EtsiIndication,
  subIndication: Schema.optional(EtsiSubIndication),
  reason: ValidationCode,
});
export type ValidationVerdict = (typeof ValidationVerdict)["Type"];

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]*$/));
export const ValidationRect = Schema.Tuple([
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
]);

export const IcpBrasilCertificateType = Schema.Literals([
  "A1",
  "A2",
  "A3",
  "A4",
  "S1",
  "S2",
  "S3",
  "S4",
  "SE-S",
  "SE-H",
  "T3",
  "T4",
  "AE-S",
  "AE-H",
  "CF-e-SAT",
  "OM-BR",
  "other",
]);
export type IcpBrasilCertificateType = (typeof IcpBrasilCertificateType)["Type"];

export const ValidationCertificate = Schema.Struct({
  subject: Schema.String,
  commonName: Schema.NullOr(Schema.String),
  issuer: Schema.String,
  serialNumber: Hex,
  notBefore: Schema.Date,
  notAfter: Schema.Date,
  sha256: Hex,
  role: Schema.Literals(["signer", "intermediate", "root"]),
  anchor: Schema.optional(Schema.String),
});
export type ValidationCertificate = (typeof ValidationCertificate)["Type"];

export const ValidationSigner = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  holderKind: Schema.Literals(["e-cpf", "e-cnpj", "other"]),
  document: Schema.optional(
    Schema.Struct({
      kind: Schema.Literals(["cpf", "cnpj"]),
      masked: Schema.String,
    }),
  ),
  organization: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  icpBrasilType: Schema.optional(IcpBrasilCertificateType),
  policies: Schema.Array(Schema.String),
});
export type ValidationSigner = (typeof ValidationSigner)["Type"];

export const SignaturePolicyKind = Schema.Literals(["AD-RB", "AD-RT", "AD-RV", "AD-RC", "AD-RA"]);
export type SignaturePolicyKind = (typeof SignaturePolicyKind)["Type"];

export const ValidationPolicySchema = Schema.Struct({
  oid: Schema.String,
  family: Schema.optional(Schema.Literals(["CAdES", "PAdES", "XAdES"])),
  kind: Schema.optional(SignaturePolicyKind),
  version: Schema.optional(Schema.String),
});
export type ValidationPolicy = (typeof ValidationPolicySchema)["Type"];

export const LegalLevel = Schema.Literals(["simple", "advanced", "qualified"]);
export type LegalLevel = (typeof LegalLevel)["Type"];

export const TimeSource = Schema.Literals([
  "signatureTimestamp",
  "documentTimestamp",
  "validationTime",
]);
export type TimeSource = (typeof TimeSource)["Type"];

export const RevocationStatus = Schema.Literals([
  "good",
  "revoked",
  "unknown",
  "notChecked",
  "failed",
]);
export type RevocationStatus = (typeof RevocationStatus)["Type"];

export const ValidationRevocation = Schema.Struct({
  status: RevocationStatus,
  source: Schema.optional(Schema.Literals(["ocsp", "crl"])),
  origin: Schema.optional(Schema.Literals(["embedded", "fetched"])),
  checkedAt: Schema.optional(Schema.Date),
  revokedAt: Schema.optional(Schema.Date),
  reasonCode: Schema.optional(Schema.Int),
  chain: Schema.Literals(["checked", "partial", "notChecked", "revoked", "notApplicable"]),
});
export type ValidationRevocation = (typeof ValidationRevocation)["Type"];

const TimestampStatus = Schema.Struct({
  status: Schema.Literals(["valid", "invalid", "untrusted", "indeterminate"]),
  genTime: Schema.optional(Schema.Date),
  tsaRevocation: Schema.optional(ValidationRevocation),
});

export const ValidationTime = Schema.Struct({
  claimed: Schema.optional(Schema.Date),
  contentTimestamp: Schema.optional(TimestampStatus),
  signatureTimestamp: Schema.optional(TimestampStatus),
  documentTimestamp: Schema.optional(Schema.Date),
  bestSignatureTime: Schema.Date,
  source: TimeSource,
});
export type ValidationTime = (typeof ValidationTime)["Type"];

export const ValidationIntegrity = Schema.Struct({
  status: Schema.Literals(["intact", "broken", "unsupported"]),
  byteRange: Schema.optional(Schema.Tuple([Count, Count, Count, Count])),
  digestAlgorithm: Schema.optional(Schema.String),
  subFilter: Schema.optional(Schema.String),
});
export type ValidationIntegrity = (typeof ValidationIntegrity)["Type"];

export const ValidationCoverage = Schema.Struct({
  kind: Schema.Literals(["wholeDocument", "earlierRevision", "invalid"]),
  revisionIndex: Schema.optional(Count),
  revisionEnd: Schema.optional(Count),
  revisionSha256: Schema.optional(Sha256),
  bytesAfter: Schema.optional(Count),
  laterRevisions: Count,
});
export type ValidationCoverage = (typeof ValidationCoverage)["Type"];

export const ChangeCategory = Schema.Literals([
  "signature",
  "signatureField",
  "rubric",
  "formFill",
  "fieldAppearance",
  "annotation",
  "validationData",
  "documentTimestamp",
  "pageContent",
  "metadata",
  "unknown",
]);
export type ChangeCategory = (typeof ChangeCategory)["Type"];

export const ValidationChange = Schema.Struct({
  category: ChangeCategory,
  change: Schema.Literals(["added", "modified", "removed"]),
  revisionIndex: Count,
  count: Count,
  permitted: Schema.Boolean,
  fieldNames: Schema.Array(Schema.String),
});
export type ValidationChange = (typeof ValidationChange)["Type"];

export const ValidationModifications = Schema.Struct({
  docMdp: Schema.optional(Schema.Literals([1, 2, 3])),
  fieldLock: Schema.Boolean,
  status: Schema.Literals(["none", "permitted", "forbidden"]),
  changes: Schema.Array(ValidationChange),
  pageContentChanged: Schema.Boolean,
});
export type ValidationModifications = (typeof ValidationModifications)["Type"];

const MissingLtv = Schema.Literals([
  "timestamp",
  "revocation",
  "caRevocation",
  "tsaRevocation",
  "archiveTimestamp",
]);
export const ProfileEvidence = Schema.Struct({
  observedLevel: Schema.optional(PdfLtvLevel),
  verifiedLevel: Schema.optional(PdfLtvLevel),
  policyHashValid: Schema.optional(Schema.Boolean),
  complete: Schema.Boolean,
  missing: Schema.Array(
    Schema.Literals([
      ...MissingLtv.literals,
      "policy",
      "signerChain",
      "tsaChain",
      "validationData",
      "integrity",
      "verdict",
    ]),
  ),
});
export type ProfileEvidence = typeof ProfileEvidence.Type;

export const ValidationLtv = Schema.Struct({
  level: Schema.optional(PdfLtvLevel),
  selfContained: Schema.Boolean,
  missing: Schema.Array(MissingLtv),
});
export type ValidationLtv = (typeof ValidationLtv)["Type"];

export const ValidationCurve = Schema.Literals(["P-256", "P-384", "P-521"]);
export type ValidationCurve = (typeof ValidationCurve)["Type"];

export const ValidationAlgorithms = Schema.Struct({
  digest: Schema.optional(Schema.String),
  signature: Schema.optional(Schema.String),
  curve: Schema.optional(ValidationCurve),
  keyBits: Schema.optional(Count),
  weak: Schema.Boolean,
});
export type ValidationAlgorithms = (typeof ValidationAlgorithms)["Type"];

export const ValidationWidget = Schema.Struct({
  page: PageIndex,
  rect: ValidationRect,
});
export type ValidationWidget = (typeof ValidationWidget)["Type"];

export const ValidationTrust = Schema.Struct({
  status: Schema.Literals(["trusted", "untrusted"]),
  anchor: Schema.optional(Schema.String),
  anchorKind: Schema.optional(Schema.Literals(["icpBrasil", "custom"])),
});
export type ValidationTrust = (typeof ValidationTrust)["Type"];

export const SignatureValidation = Schema.Struct({
  index: Count,
  kind: Schema.Literals(["signature", "documentTimestamp"]),
  fieldName: Schema.optional(Schema.String),
  widget: Schema.optional(ValidationWidget),
  verdict: ValidationVerdict,
  signer: Schema.optional(ValidationSigner),
  chain: Schema.Array(ValidationCertificate),
  trust: ValidationTrust,
  policy: Schema.optional(ValidationPolicySchema),
  legalLevel: Schema.optional(LegalLevel),
  profileEvidence: Schema.optional(ProfileEvidence),
  time: ValidationTime,
  integrity: ValidationIntegrity,
  coverage: ValidationCoverage,
  modifications: ValidationModifications,
  revocation: ValidationRevocation,
  ltv: ValidationLtv,
  algorithms: ValidationAlgorithms,
  issues: Schema.Array(ValidationIssue),
});
export type SignatureValidation = (typeof SignatureValidation)["Type"];

export const RevisionEventSchema = Schema.Struct({
  kind: Schema.Literals([
    "original",
    "signature",
    "documentTimestamp",
    "validationData",
    "rubric",
    "formFill",
    "fieldAppearance",
    "annotation",
    "fields",
    "pageContent",
    "unknown",
  ]),
  signatureIndex: Schema.optional(Count),
  count: Count,
});
export type RevisionEvent = (typeof RevisionEventSchema)["Type"];

export const ValidationRevision = Schema.Struct({
  index: Count,
  end: Count,
  events: Schema.Array(RevisionEventSchema),
  permitted: Schema.Boolean,
});
export type ValidationRevision = (typeof ValidationRevision)["Type"];

export const ValidationMode = Schema.Literals(["offline", "online"]);
export type ValidationMode = (typeof ValidationMode)["Type"];

export const ValidationReport = Schema.Struct({
  format: Schema.Literal("signature-kit/validation-report"),
  version: Schema.Literal(VALIDATION_REPORT_VERSION),
  document: Schema.Struct({
    sha256: Sha256,
    byteLength: Count,
    revisionCount: Count,
  }),
  validatedAt: Schema.Date,
  mode: ValidationMode,
  trustStore: Schema.Struct({ id: Schema.String, version: Schema.String }),
  verdict: ValidationVerdict,
  signatures: Schema.Array(SignatureValidation),
  revisions: Schema.Array(ValidationRevision),
  issues: Schema.Array(ValidationIssue),
});
export type ValidationReport = (typeof ValidationReport)["Type"];

export const ValidationReportJson = Schema.fromJsonString(Schema.toCodecJson(ValidationReport));
export const encodeValidationReport = Schema.encodeEffect(ValidationReportJson);
export const decodeValidationReport = Schema.decodeUnknownEffect(ValidationReportJson);

export const ValidationOptionsSchema = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("offline"), at: Schema.optional(Schema.Date) }),
  Schema.Struct({
    mode: Schema.Literal("online"),
    at: Schema.optional(Schema.Date),
    network: Schema.Struct({
      timeout: Schema.optional(Schema.Duration),
      maxFetches: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 64 }))),
      hosts: Schema.NonEmptyArray(
        Schema.String.check(Schema.isPattern(/^(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*$/)),
      ).check(Schema.isMaxLength(256)),
    }),
  }),
]);
export type ValidationOptions = (typeof ValidationOptionsSchema)["Type"];

export const ValidationErrorCode = Schema.Literals([
  "invalidOptions",
  "networkUnavailable",
  "documentMismatch",
  "signatureNotFound",
  "reportFailed",
  "invalidVerificationLink",
  "invalidTrustAnchor",
]);
export type ValidationErrorCode = (typeof ValidationErrorCode)["Type"];

export const validationErrorMessages = {
  "pt-BR": {
    invalidOptions: "As opções de validação são inválidas.",
    networkUnavailable: "A validação online foi pedida, mas nenhum acesso à rede foi fornecido.",
    documentMismatch: "Os bytes informados não são o documento deste relatório.",
    signatureNotFound: "A assinatura indicada não existe neste relatório.",
    reportFailed: "Não foi possível gerar o relatório de validação.",
    invalidVerificationLink: "O conteúdo do QR Code não é um link de verificação reconhecido.",
    invalidTrustAnchor:
      "Uma âncora de confiança da lista informada não é um certificado X.509 válido.",
  },
  "en-US": {
    invalidOptions: "The validation options are invalid.",
    networkUnavailable: "Online validation was requested but no network access was provided.",
    documentMismatch: "The given bytes are not the document of this report.",
    signatureNotFound: "The requested signature does not exist in this report.",
    reportFailed: "The validation report could not be produced.",
    invalidVerificationLink: "The QR code content is not a recognised verification link.",
    invalidTrustAnchor:
      "A trust anchor in the provided trust store is not a valid X.509 certificate.",
  },
} satisfies Record<Locale, Record<ValidationErrorCode, string>>;

export class ValidationError extends Schema.TaggedError<
  ValidationError,
  { readonly brand: unique symbol }
>()("ValidationError", {
  code: ValidationErrorCode,
  issueMessage: Schema.optional(Schema.String),
}) {
  get message(): string {
    return validationErrorMessages["en-US"][this.code];
  }
}
