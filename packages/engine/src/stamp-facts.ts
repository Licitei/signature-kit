import { Schema } from "effect";

let zones: ReadonlySet<string> | undefined;
const supportedZones = () => (zones ??= new Set(Intl.supportedValuesOf("timeZone")));

export const StampTimeZone = Schema.String.check(
  Schema.makeFilter((zone: string) =>
    zone === "UTC" || supportedZones().has(zone) ? true : "Expected an IANA time zone name",
  ),
);
export type StampTimeZone = typeof StampTimeZone.Type;

export const StampLevel = Schema.Literals(["icpBrasil", "electronic"]);
export type StampLevel = typeof StampLevel.Type;

export const StampFactsSchema = Schema.Struct({
  name: Schema.NonEmptyString,
  document: Schema.optional(Schema.String),
  organization: Schema.optional(Schema.String),
  issuer: Schema.String,
  level: StampLevel,
  signedAt: Schema.Date,
});
export type StampFacts = typeof StampFactsSchema.Type;

export const DeclaredSignatorySchema = Schema.Struct({
  name: Schema.NonEmptyString.check(Schema.isMaxLength(160)),
  document: Schema.optional(Schema.String.check(Schema.isMaxLength(32))),
});
export type DeclaredSignatory = typeof DeclaredSignatorySchema.Type;

export type SignerIdentity = {
  readonly holderKind: "e-cpf" | "e-cnpj" | "other";
  readonly subjectName: string;
  readonly issuerName: string;
  readonly organization: string | null;
  readonly brazilian: { readonly cpf: string | null; readonly cnpj: string | null };
};

export const maskDocument = (value: string): string | undefined => {
  const digits = value.replaceAll(/\D/g, "");
  if (digits.length === 11) return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
  if (digits.length === 14)
    return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
  return undefined;
};

export const stampText = (value: string): string =>
  value
    .normalize("NFC")
    .replaceAll(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .replaceAll(
      /(?<!\d)(?:\d{3}\.\d{3}\.\d{3}-\d{2}|\d{11})(?!\d)/g,
      (cpf) => maskDocument(cpf) ?? "",
    );

export const stampTime = (
  signedAt: Date,
  timeZone: StampTimeZone = "America/Sao_Paulo",
): string => {
  const parts = new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone,
  }).format(signedAt);
  const zone =
    new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
      .formatToParts(signedAt)
      .find(({ type }) => type === "timeZoneName")?.value ?? "GMT";
  const offset = zone === "GMT" ? "UTC+00:00" : zone.replace("GMT", "UTC");
  return `${parts} (${offset})`;
};

const holderName = (subjectName: string) =>
  stampText(subjectName.replace(/:\d{11,14}$/, "")) || "Signatário";

export const signerFacts = (identity: SignerIdentity, signedAt: Date): StampFacts => {
  const { cpf, cnpj } = identity.brazilian;
  const document = maskDocument((identity.holderKind === "e-cnpj" ? cnpj : cpf) ?? cnpj ?? "");
  const organization = stampText(identity.organization ?? "");
  return {
    name: holderName(identity.subjectName),
    ...(document === undefined ? {} : { document }),
    ...(organization === "" ? {} : { organization }),
    issuer: stampText(identity.issuerName),
    level: identity.holderKind === "other" ? "electronic" : "icpBrasil",
    signedAt: new Date(Math.floor(signedAt.getTime() / 1000) * 1000),
  };
};

export const previewFacts = (
  declared: DeclaredSignatory & { readonly organization?: string | undefined },
  signedAt: Date,
): StampFacts => {
  const document = maskDocument(declared.document ?? "");
  return {
    name: stampText(declared.name),
    ...(document === undefined ? {} : { document }),
    ...(declared.organization === undefined ? {} : { organization: declared.organization }),
    issuer: "",
    level: "icpBrasil",
    signedAt,
  };
};

const fold = (value: string) =>
  value
    .normalize("NFD")
    .replaceAll(/\p{M}/gu, "")
    .toLocaleUpperCase("pt-BR")
    .replaceAll(/[^\p{L}\p{N}]/gu, "");

const digits = (value: string | null | undefined) => (value ?? "").replaceAll(/\D/g, "");

export const signatoryMatches = (declared: DeclaredSignatory, identity: SignerIdentity) => {
  const document = digits(declared.document);
  if (document !== "") {
    return (
      document === digits(identity.brazilian.cpf) || document === digits(identity.brazilian.cnpj)
    );
  }
  return fold(declared.name) === fold(holderName(identity.subjectName));
};

export const StampTextIssue = Schema.Literals(["name", "document", "time", "level"]);
export type StampTextIssue = typeof StampTextIssue.Type;

const DOCUMENTS =
  /\*{3}\.\d{3}\.\d{3}-\*{2}|\d{3}\.\d{3}\.\d{3}-\d{2}|\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|(?<!\d)(?:\d{11}|\d{14})(?!\d)/g;
const TIMES = /\d{2}\/\d{2}\/\d{4},?\d{2}:\d{2}/g;

export const stampTextIssue = (
  text: string,
  facts: StampFacts,
  timeZone: StampTimeZone | undefined,
  requireName: boolean,
): StampTextIssue | undefined => {
  const compact = text.normalize("NFC").replaceAll(/\s+/g, "");
  if (requireName && !fold(compact).includes(fold(facts.name))) return "name";
  if ((compact.match(DOCUMENTS) ?? []).some((found) => found !== facts.document)) return "document";
  const time = stampTime(facts.signedAt, timeZone).replaceAll(/[\s,]+/g, "");
  if ((compact.match(TIMES) ?? []).some((found) => !time.startsWith(found.replace(",", "")))) {
    return "time";
  }
  if (facts.level !== "icpBrasil" && /ICPBRASIL|MP220022001/.test(fold(compact))) return "level";
  return undefined;
};
