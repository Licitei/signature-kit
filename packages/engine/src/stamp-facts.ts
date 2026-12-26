import { compactCnpj, formattedCnpj } from "./cnpj.js";
import { Function, Schema } from "effect";
import type { PdfCoreInspection } from "./wasm/pdf-schemas.js";

const TEXT_ITEM_FLOATS = 5;
const MIN_VISIBLE_TEXT_POINTS = 1;

export const DocumentId = Schema.Union([
  Schema.String.check(Schema.isPattern(/^(?:\d{11}|\d{3}\.\d{3}\.\d{3}-\d{2})$/)),
  Schema.String.check(Schema.isPattern(compactCnpj)),
  Schema.String.check(Schema.isPattern(formattedCnpj)),
]);

const timeZoneCatalog: { readonly name: "timeZone" } = { name: "timeZone" };
const zoneSet = Function.memoize(
  (catalog: { readonly name: "timeZone" }): ReadonlySet<string> =>
    new Set(Intl.supportedValuesOf(catalog.name)),
);
const supportedZones = () => zoneSet(timeZoneCatalog);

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

const documentId = (value: string | null | undefined) =>
  (value ?? "").replaceAll(/[./\s-]/g, "").toUpperCase();

export const maskDocument = (value: string): string | undefined => {
  const digits = documentId(value);
  if (/^\d{11}$/.test(digits)) return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
  if (compactCnpj.test(digits))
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

export const DEFAULT_STAMP_TIME_ZONE = "America/Sao_Paulo";
type StampFormatters = {
  readonly dateTime: Intl.DateTimeFormat;
  readonly offset: Intl.DateTimeFormat;
};
const makeStampFormatters = (timeZone: StampTimeZone): StampFormatters => ({
  dateTime: new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone,
  }),
  offset: new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" }),
});
const stampFormatterCache = new Map<string, StampFormatters>();
export const stampFormatters = (timeZone: StampTimeZone): StampFormatters => {
  const cached = stampFormatterCache.get(timeZone);
  if (cached !== undefined) return cached;
  const formatters = makeStampFormatters(timeZone);
  if (timeZone === "UTC" || supportedZones().has(timeZone))
    stampFormatterCache.set(timeZone, formatters);
  return formatters;
};

export const stampDateTime = (signedAt: Date, timeZone: StampTimeZone = DEFAULT_STAMP_TIME_ZONE) =>
  stampFormatters(timeZone).dateTime.format(signedAt);

export const stampType = { name: 9.4, detail: 6.4, leading: 1.24 };

export const stampTime = (
  signedAt: Date,
  timeZone: StampTimeZone = DEFAULT_STAMP_TIME_ZONE,
): string => {
  const parts = stampDateTime(signedAt, timeZone);
  const zone =
    stampFormatters(timeZone)
      .offset.formatToParts(signedAt)
      .find(({ type }) => type === "timeZoneName")?.value ?? "GMT";
  const offset = zone === "GMT" ? "UTC+00:00" : zone.replace("GMT", "UTC");
  return `${parts} (${offset})`;
};

const holderName = (subjectName: string) =>
  stampText(subjectName.replace(/:(?:\d{11}|[\dA-Z]{12}\d{2})$/, "")) || "Signatário";

export const signerFacts = (
  identity: SignerIdentity,
  signedAt: Date,
  icpBrasilChain: boolean,
): StampFacts => {
  const { cpf, cnpj } = identity.brazilian;
  const document = maskDocument((identity.holderKind === "e-cnpj" ? cnpj : cpf) ?? cnpj ?? "");
  const organization = stampText(identity.organization ?? "");
  return {
    name: holderName(identity.subjectName),
    ...(document === undefined ? {} : { document }),
    ...(organization === "" ? {} : { organization }),
    issuer: stampText(identity.issuerName),
    level: icpBrasilChain && identity.holderKind !== "other" ? "icpBrasil" : "electronic",
    signedAt: new Date(Math.floor(signedAt.getTime() / 1000) * 1000),
  };
};

export const previewFacts = (
  declared: DeclaredSignatory & { readonly organization?: string | undefined },
  signedAt: Date,
  level: StampLevel = "electronic",
): StampFacts => {
  const document = maskDocument(declared.document ?? "");
  return {
    name: stampText(declared.name),
    ...(document === undefined ? {} : { document }),
    ...(declared.organization === undefined ? {} : { organization: declared.organization }),
    issuer: "",
    level,
    signedAt,
  };
};

const fold = (value: string) =>
  value
    .normalize("NFD")
    .replaceAll(/\p{M}/gu, "")
    .toLocaleUpperCase("pt-BR")
    .replaceAll(/[^\p{L}\p{N}]/gu, "");

export const signatoryMatches = (declared: DeclaredSignatory, identity: SignerIdentity) => {
  const document = documentId(declared.document);
  if (document !== "") {
    return (
      document === documentId(identity.brazilian.cpf) ||
      document === documentId(identity.brazilian.cnpj)
    );
  }
  return fold(declared.name) === fold(holderName(identity.subjectName));
};

export const StampTextIssue = Schema.Literals(["name", "document", "time", "issuer", "level"]);
export type StampTextIssue = typeof StampTextIssue.Type;

export const StampRefusal = Schema.Literals(["noReadableText", "contradictsCertificate"]);
export type StampRefusal = typeof StampRefusal.Type;

const DOCUMENTS =
  /\*{3}\.\d{3}\.\d{3}-\*{2}|\d{3}\.\d{3}\.\d{3}-\d{2}|[\dA-Z]{2}\.[\dA-Z]{3}\.[\dA-Z]{3}\/[\dA-Z]{4}-\d{2}|(?<!\d)(?:\d{11}|\d{14})(?!\d)/g;
const TIMES = /\d{2}\/\d{2}\/\d{4},?\d{2}:\d{2}/g;
const QUALIFIED = /ICPBRASIL|MP220022001|QUALIFICADA/;

const ISSUER_LABEL = /emitido\s+por\s+/giu;

const issuerShown = (rest: string, issuer: ReadonlyArray<string>) => {
  const shown = rest.split(/\r?\n/u).flatMap((line) =>
    line
      .split(/\s+/u)
      .filter((token) => token !== "")
      .map((token, index, tokens) => ({ token, lineEnd: index === tokens.length - 1 })),
  );
  for (const [index, expected] of issuer.entries()) {
    const token = shown[index]?.token ?? "";
    if (fold(token) === expected) continue;
    return token.endsWith("…") && expected.startsWith(fold(token));
  }
  return issuer.length === 0 || shown[issuer.length - 1]?.lineEnd === true;
};

export const freeTextClaims = (text: string, level: StampLevel): boolean => {
  const compact = text.normalize("NFC").replaceAll(/\s+/g, "");
  return (
    compact.match(DOCUMENTS) !== null ||
    compact.match(TIMES) !== null ||
    /EMITIDOPOR/.test(fold(compact)) ||
    (level !== "icpBrasil" && QUALIFIED.test(fold(compact)))
  );
};

export const stampTextItems = ({
  text,
  offsets,
}: {
  readonly text: string;
  readonly offsets: Uint32Array;
}): string =>
  offsets.length === 0
    ? text
    : Array.from(offsets, (start, index) =>
        text.slice(start, offsets[index + 1] ?? text.length),
      ).join("\n");

export const stampVisibleText = ({ pages, text }: Pick<PdfCoreInspection, "pages" | "text">) =>
  text
    .flatMap(({ pageIndex, text: content, offsets, rects }) => {
      const page = pages[pageIndex];
      if (page === undefined) return [];
      const [left, bottom, right, top] = page.cropBox;
      return Array.from(offsets, (start, index) => {
        const [x0 = 0, y0 = 0, x1 = 0, y1 = 0, size = 0] = rects.subarray(
          index * TEXT_ITEM_FLOATS,
          (index + 1) * TEXT_ITEM_FLOATS,
        );
        return size >= MIN_VISIBLE_TEXT_POINTS && x0 < right && x1 > left && y0 < top && y1 > bottom
          ? content.slice(start, offsets[index + 1] ?? content.length)
          : "";
      });
    })
    .join("\n");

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
  const normalized = text.normalize("NFC");
  const issuer = stampText(facts.issuer)
    .split(" ")
    .map(fold)
    .filter((token) => token !== "");
  const forged = [...normalized.matchAll(ISSUER_LABEL)].some(
    (found) => !issuerShown(normalized.slice(found.index + found[0].length), issuer),
  );
  if (forged) return "issuer";
  if (facts.level !== "icpBrasil" && QUALIFIED.test(fold(compact))) {
    return "level";
  }
  return undefined;
};

export const stampRefusal = (
  texts: ReadonlyArray<string>,
  facts: StampFacts,
  timeZone: StampTimeZone | undefined,
  requireName: boolean,
): StampRefusal | undefined => {
  const refused = texts.filter(
    (text) => stampTextIssue(text, facts, timeZone, requireName) !== undefined,
  );
  if (refused.length === 0) return undefined;
  return refused.some((text) => fold(text) !== "") ? "contradictsCertificate" : "noReadableText";
};
