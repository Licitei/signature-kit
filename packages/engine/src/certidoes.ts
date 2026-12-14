import { Match, Schema } from "effect";

import { isValidCnpj } from "./lgpd-pii.js";
import type { PlacementContext } from "./placement.js";
import type { OcrPageResult } from "./vision.js";

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const IsoDateSchema = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const CnpjDigitsSchema = Schema.String.check(Schema.isPattern(/^[0-9A-Z]{12}\d{2}$/));

export const CertidaoKindSchema = Schema.Literals([
  "cndFederalPgfn",
  "crfFgts",
  "cndtTrabalhista",
  "cndEstadual",
  "cndMunicipal",
  "cartaoCnpj",
  "falenciaRecuperacao",
  "unknown",
]);
export type CertidaoKind = (typeof CertidaoKindSchema)["Type"];

export const CertidaoStatusSchema = Schema.Literals([
  "valid",
  "notYetValid",
  "expiringSoon",
  "expired",
  "unknown",
]);
export type CertidaoStatus = (typeof CertidaoStatusSchema)["Type"];

export const CertidaoAnalyzeOptionsSchema = Schema.Struct({
  referenceDate: IsoDateSchema,
  expiringSoonDays: Schema.optional(NonNegativeInt),
});
export type CertidaoAnalyzeOptions = (typeof CertidaoAnalyzeOptionsSchema)["Type"];

export const CertidaoAnalysisSchema = Schema.Struct({
  kind: CertidaoKindSchema,
  status: CertidaoStatusSchema,
  cnpj: Schema.optional(CnpjDigitsSchema),
  issuedAt: Schema.optional(IsoDateSchema),
  validFrom: Schema.optional(IsoDateSchema),
  validUntil: Schema.optional(IsoDateSchema),
  daysRemaining: Schema.optional(Schema.Int),
  authenticityCode: Schema.optional(Schema.String),
  suggestedFilename: Schema.String,
});
export type CertidaoAnalysis = (typeof CertidaoAnalysisSchema)["Type"];

const defaultExpiringSoonDays = 15;

const monthByPortugueseName: Readonly<Record<string, number>> = {
  janeiro: 1,
  jan: 1,
  fevereiro: 2,
  fev: 2,
  marco: 3,
  mar: 3,
  abril: 4,
  abr: 4,
  maio: 5,
  mai: 5,
  junho: 6,
  jun: 6,
  julho: 7,
  jul: 7,
  agosto: 8,
  ago: 8,
  setembro: 9,
  set: 9,
  outubro: 10,
  out: 10,
  novembro: 11,
  nov: 11,
  dezembro: 12,
  dez: 12,
};

const normalizeAsciiLower = (value: string): string =>
  value
    .normalize("NFD")
    .replaceAll(/[\u0300-\u036f]/g, "")
    .replaceAll(/\s+/g, " ")
    .toLowerCase();

const isLeapYear = (year: number): boolean =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const daysInMonth = (year: number, month: number): number =>
  Match.value(month).pipe(
    Match.when(2, () => (isLeapYear(year) ? 29 : 28)),
    Match.when(4, () => 30),
    Match.when(6, () => 30),
    Match.when(9, () => 30),
    Match.when(11, () => 30),
    Match.orElse(() => 31),
  );

const formatIsoDate = (year: number, month: number, day: number): string | undefined => {
  if (year < 1900 || year > 2100 || month < 1 || month > 12) {
    return undefined;
  }
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    return undefined;
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
};

const daysFromCivil = (year: number, month: number, day: number): number => {
  const adjustedYear = month <= 2 ? year - 1 : year;
  const era = Math.floor(adjustedYear / 400);
  const yoe = adjustedYear - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
};

const parseIsoToDays = (isoDate: string): number | undefined => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (match === null) {
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (formatIsoDate(year, month, day) === undefined) {
    return undefined;
  }
  return daysFromCivil(year, month, day);
};

const dateFragmentPattern =
  "(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[/.\\-]\\d{1,2}[/.\\-]\\d{4}|\\d{1,2}[º°o]?\\s+de\\s+[a-z]+\\.?\\s+de\\s+\\d{4})";

const parseDateFragment = (fragment: string): string | undefined => {
  const normalized = normalizeAsciiLower(fragment).trim();
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(normalized);
  if (isoMatch !== null) {
    return formatIsoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  }
  const dmyMatch = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(normalized);
  if (dmyMatch !== null) {
    return formatIsoDate(Number(dmyMatch[3]), Number(dmyMatch[2]), Number(dmyMatch[1]));
  }
  const writtenMatch = /^(\d{1,2})[º°o]?\s+de\s+([a-z]+)\.?\s+de\s+(\d{4})$/.exec(normalized);
  if (writtenMatch !== null) {
    const monthName = writtenMatch[2];
    const month = monthName !== undefined ? monthByPortugueseName[monthName] : undefined;
    if (month !== undefined) {
      return formatIsoDate(Number(writtenMatch[3]), month, Number(writtenMatch[1]));
    }
  }
  return undefined;
};

const firstDateMatching = (
  normalizedText: string,
  patterns: ReadonlyArray<RegExp>,
): string | undefined => {
  for (const pattern of patterns) {
    const match = pattern.exec(normalizedText);
    const captured = match?.[1];
    if (captured !== undefined) {
      const parsed = parseDateFragment(captured);
      if (parsed !== undefined) {
        return parsed;
      }
    }
  }
  return undefined;
};

type Validity = {
  readonly validUntil: string | undefined;
  readonly validFrom: string | undefined;
  readonly invalid: boolean;
};

const extractValidity = (normalizedText: string): Validity => {
  const rangePattern = new RegExp(
    `(?:validade|vigencia|prazo\\s+de\\s+validade)\\s*(?::|de)?\\s*(${dateFragmentPattern})\\s*(?:a|ate|-)\\s*(${dateFragmentPattern})`,
    "i",
  );
  const rangeMatch = rangePattern.exec(normalizedText);
  if (rangeMatch !== null) {
    const first = rangeMatch[1] !== undefined ? parseDateFragment(rangeMatch[1]) : undefined;
    const second = rangeMatch[2] !== undefined ? parseDateFragment(rangeMatch[2]) : undefined;
    const start = first === undefined ? undefined : parseIsoToDays(first);
    const end = second === undefined ? undefined : parseIsoToDays(second);
    if (start === undefined || end === undefined || start > end) {
      return { validUntil: undefined, validFrom: undefined, invalid: true };
    }
    return { validUntil: second, validFrom: first, invalid: false };
  }
  const singlePatterns: ReadonlyArray<RegExp> = [
    new RegExp(
      `(?:valida\\s+ate|valido\\s+ate|validade\\s+ate|vigencia\\s+ate|expira\\s+em)\\s*(?::|o\\s+dia|dia)?\\s*(${dateFragmentPattern})`,
      "i",
    ),
    new RegExp(
      `(?:data\\s+de\\s+validade|prazo\\s+de\\s+validade|validade|data\\s+de\\s+vencimento|vencimento)\\s*[:\\-]?\\s*(${dateFragmentPattern})`,
      "i",
    ),
  ];
  return {
    validUntil: firstDateMatching(normalizedText, singlePatterns),
    validFrom: undefined,
    invalid: false,
  };
};

const extractIssuedAt = (normalizedText: string): string | undefined => {
  const patterns: ReadonlyArray<RegExp> = [
    new RegExp(
      `(?:emitid[ao]\\s+as\\s+\\d{1,2}:\\d{2}(?::\\d{2})?\\s+do\\s+dia)\\s*(${dateFragmentPattern})`,
      "i",
    ),
    new RegExp(
      `(?:emitid[ao]\\s+em|expedid[ao]\\s+em|expedid[ao]\\s+no\\s+dia|gerad[ao]\\s+em|data\\s+de\\s+emissao|data\\s+da\\s+emissao|data\\s+de\\s+expedicao|data\\s+da\\s+consulta|emissao)\\s*[:\\-]?\\s*(?:o\\s+dia\\s+|dia\\s+)?(${dateFragmentPattern})`,
      "i",
    ),
  ];
  return firstDateMatching(normalizedText, patterns);
};

type CnpjCandidate = { readonly cnpj: string; readonly rank: number; readonly index: number };

const issuerContext =
  /\b(?:emissor|emitente|emitid[ao]\s+por|expedid[ao]\s+por|orgao\s+(?:emissor|expedidor)|entidade\s+emissora)\b/;
const holderContext = /\bcnpj\b[\s:./\-–º°n]*(?:d[oa]\s+(?:contribuinte|empresa|requerente))?$/;

const cnpjRank = (text: string, start: number): number => {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const context = normalizeAsciiLower(text.slice(Math.max(lineStart, start - 48), start));
  if (issuerContext.test(context)) return 0;
  return holderContext.test(context) ? 2 : 1;
};

const extractValidCnpj = (text: string): string | undefined => {
  const candidates: Array<CnpjCandidate> = [];
  const patterns: ReadonlyArray<RegExp> = [
    /(?<![0-9A-Za-z])[0-9A-Za-z]{2}\.[0-9A-Za-z]{3}\.[0-9A-Za-z]{3}\/[0-9A-Za-z]{4}-\d{2}(?![0-9A-Za-z])/g,
    /(?<=\bcnpj\b[\s:./\-–º°n]*)[0-9A-Za-z]{2}[\s.]?[0-9A-Za-z]{3}[\s.]?[0-9A-Za-z]{3}[\s/]?[0-9A-Za-z]{4}[\s\-–]?\d{2}(?![0-9A-Za-z])/gi,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const normalized = match[0].replaceAll(/[^0-9A-Za-z]/g, "").toUpperCase();
      if (isValidCnpj(normalized)) {
        candidates.push({
          cnpj: normalized,
          rank: cnpjRank(text, match.index),
          index: match.index,
        });
      }
    }
  }
  const [best] = candidates.sort(
    (left, right) => right.rank - left.rank || left.index - right.index,
  );
  return best?.cnpj;
};

const extractAuthenticityCode = (text: string): string | undefined => {
  const nfc = text.normalize("NFC");
  const labelPatterns: ReadonlyArray<RegExp> = [
    /c[oó]digo\s+de\s+controle(?:\s+da\s+certid[aã]o)?\s*[:-]?\s*([A-Za-z0-9][A-Za-z0-9.\-/]{5,40})/i,
    /c[oó]digo\s+de\s+autenticidade\s*[:-]?\s*([A-Za-z0-9][A-Za-z0-9.\-/]{5,40})/i,
    /c[oó]digo\s+de\s+verifica[cç][aã]o\s*[:-]?\s*([A-Za-z0-9][A-Za-z0-9.\-/]{5,40})/i,
    /chave\s+de\s+autentica[cç][aã]o\s*[:-]?\s*([A-Za-z0-9][A-Za-z0-9.\-/]{5,40})/i,
    /c[oó]digo\s+verificador\s*[:-]?\s*([A-Za-z0-9][A-Za-z0-9.\-/]{5,40})/i,
    /certifica[cç][aã]o\s+n[uú]mero\s*[:-]?\s*([A-Za-z0-9][A-Za-z0-9.\-/]{5,40})/i,
    /n[uú]mero\s+da\s+certid[aã]o\s*[:-]?\s*([A-Za-z0-9][A-Za-z0-9.\-/]{5,40})/i,
  ];
  for (const pattern of labelPatterns) {
    const match = pattern.exec(nfc);
    const captured = match?.[1];
    if (captured === undefined) {
      continue;
    }
    const cleaned = captured.replace(/[.,;:-]+$/g, "");
    if (cleaned.length >= 6 && /\d/.test(cleaned)) {
      return cleaned;
    }
  }
  return undefined;
};

type KindRule = {
  readonly kind: CertidaoKind;
  readonly score: (normalized: string) => number;
};

const has = (text: string, phrase: string): boolean => text.includes(phrase);

const kindRules: ReadonlyArray<KindRule> = [
  {
    kind: "cndFederalPgfn",
    score: (text) => {
      let points = 0;
      if (
        has(text, "procuradoria-geral da fazenda nacional") ||
        has(text, "procuradoria geral da fazenda nacional") ||
        /\bpgfn\b/.test(text)
      ) {
        points += 5;
      }
      if (has(text, "tributos federais") && has(text, "divida ativa da uniao")) {
        points += 6;
      }
      if (has(text, "debitos relativos aos tributos federais")) {
        points += 5;
      }
      if (
        has(text, "receita federal") &&
        (has(text, "certidao negativa") || has(text, "certidao positiva com efeitos de negativa"))
      ) {
        points += 4;
      }
      return points;
    },
  },
  {
    kind: "crfFgts",
    score: (text) => {
      let points = 0;
      if (has(text, "certificado de regularidade do fgts")) {
        points += 8;
      }
      if (/\bcrf\b/.test(text) && has(text, "fgts")) {
        points += 6;
      }
      if (
        has(text, "fundo de garantia do tempo de servico") &&
        (has(text, "regularidade") || has(text, "certificado"))
      ) {
        points += 6;
      }
      if (has(text, "caixa economica federal") && has(text, "fgts")) {
        points += 5;
      }
      return points;
    },
  },
  {
    kind: "cndtTrabalhista",
    score: (text) => {
      let points = 0;
      if (
        has(text, "certidao negativa de debitos trabalhistas") ||
        has(text, "certidao positiva de debitos trabalhistas")
      ) {
        points += 8;
      }
      if (/\bcndt\b/.test(text)) {
        points += 6;
      }
      if (has(text, "banco nacional de devedores trabalhistas") || /\bbndt\b/.test(text)) {
        points += 6;
      }
      if (
        (has(text, "justica do trabalho") || has(text, "tribunal superior do trabalho")) &&
        has(text, "debitos trabalhistas")
      ) {
        points += 5;
      }
      return points;
    },
  },
  {
    kind: "falenciaRecuperacao",
    score: (text) => {
      let points = 0;
      if (
        has(text, "falencia") &&
        (has(text, "concordata") ||
          has(text, "recuperacao judicial") ||
          has(text, "recuperacao extrajudicial"))
      ) {
        points += 8;
      }
      if (
        has(text, "certidao de distribuicao") &&
        (has(text, "falencia") || has(text, "recuperacao judicial"))
      ) {
        points += 6;
      }
      if (has(text, "distribuidor") && has(text, "falencia")) {
        points += 5;
      }
      if (
        has(text, "tribunal de justica") &&
        (has(text, "falencia") || has(text, "recuperacao judicial"))
      ) {
        points += 5;
      }
      return points;
    },
  },
  {
    kind: "cartaoCnpj",
    score: (text) => {
      let points = 0;
      if (has(text, "comprovante de inscricao e de situacao cadastral")) {
        points += 9;
      }
      if (has(text, "cartao cnpj")) {
        points += 7;
      }
      if (
        has(text, "cadastro nacional da pessoa juridica") &&
        (has(text, "situacao cadastral") ||
          has(text, "data de abertura") ||
          has(text, "atividade economica principal"))
      ) {
        points += 6;
      }
      return points;
    },
  },
  {
    kind: "cndEstadual",
    score: (text) => {
      let points = 0;
      if (
        has(text, "tributos estaduais") ||
        has(text, "debitos estaduais") ||
        has(text, "divida ativa estadual")
      ) {
        points += 6;
      }
      if (
        (has(text, "fazenda estadual") ||
          has(text, "secretaria de estado da fazenda") ||
          has(text, "secretaria da fazenda do estado") ||
          has(text, "receita estadual") ||
          /\bsefaz\b/.test(text)) &&
        (has(text, "certidao") || has(text, "debitos") || has(text, "icms"))
      ) {
        points += 5;
      }
      return points;
    },
  },
  {
    kind: "cndMunicipal",
    score: (text) => {
      let points = 0;
      if (
        has(text, "tributos municipais") ||
        has(text, "debitos municipais") ||
        has(text, "debitos mobiliarios") ||
        has(text, "divida ativa municipal")
      ) {
        points += 6;
      }
      if (
        (has(text, "fazenda municipal") ||
          has(text, "secretaria municipal de fazenda") ||
          has(text, "secretaria municipal da fazenda") ||
          has(text, "prefeitura")) &&
        (has(text, "certidao") || has(text, "tributos") || has(text, "iss") || has(text, "iptu"))
      ) {
        points += 5;
      }
      return points;
    },
  },
];

const classifyKind = (normalizedText: string): CertidaoKind => {
  let bestKind: CertidaoKind = "unknown";
  let bestScore = 0;
  for (const rule of kindRules) {
    const score = rule.score(normalizedText);
    if (score > bestScore) {
      bestScore = score;
      bestKind = rule.kind;
    }
  }
  return bestScore >= 4 ? bestKind : "unknown";
};

const filenamePrefixForKind = (kind: CertidaoKind): string =>
  Match.value(kind).pipe(
    Match.when("cndFederalPgfn", () => "CND_Federal_PGFN"),
    Match.when("crfFgts", () => "CRF_FGTS"),
    Match.when("cndtTrabalhista", () => "CNDT_Trabalhista"),
    Match.when("cndEstadual", () => "CND_Estadual"),
    Match.when("cndMunicipal", () => "CND_Municipal"),
    Match.when("cartaoCnpj", () => "Cartao_CNPJ"),
    Match.when("falenciaRecuperacao", () => "Certidao_Falencia_Recuperacao"),
    Match.when("unknown", () => "Certidao"),
    Match.exhaustive,
  );

export const suggestCertidaoFilename = (parts: {
  readonly kind: CertidaoKind;
  readonly cnpj?: string | undefined;
  readonly validUntil?: string | undefined;
  readonly issuedAt?: string | undefined;
}): string => {
  const segments: Array<string> = [filenamePrefixForKind(parts.kind)];
  if (parts.cnpj !== undefined && /^[0-9A-Z]{12}\d{2}$/.test(parts.cnpj)) {
    segments.push(parts.cnpj);
  }
  if (parts.validUntil !== undefined) {
    segments.push(`val_${parts.validUntil}`);
  } else if (parts.issuedAt !== undefined) {
    segments.push(`em_${parts.issuedAt}`);
  }
  return `${segments.join("_")}.pdf`;
};

const resolveStatus = (
  validity: Validity,
  referenceDate: string,
  expiringSoonDays: number,
): { readonly status: CertidaoStatus; readonly daysRemaining: number | undefined } => {
  const refDays = parseIsoToDays(referenceDate);
  const validDays =
    validity.validUntil === undefined ? undefined : parseIsoToDays(validity.validUntil);
  if (validity.invalid || validDays === undefined || refDays === undefined) {
    return { status: "unknown", daysRemaining: undefined };
  }
  const daysRemaining = validDays - refDays;
  const startDays =
    validity.validFrom === undefined ? undefined : parseIsoToDays(validity.validFrom);
  if (startDays !== undefined && refDays < startDays) {
    return { status: "notYetValid", daysRemaining };
  }
  if (daysRemaining < 0) {
    return { status: "expired", daysRemaining };
  }
  if (daysRemaining <= expiringSoonDays) {
    return { status: "expiringSoon", daysRemaining };
  }
  return { status: "valid", daysRemaining };
};

export const analyzeCertidaoText = (
  text: string,
  options: CertidaoAnalyzeOptions,
): CertidaoAnalysis => {
  const normalized = normalizeAsciiLower(text);
  const kind = classifyKind(normalized);
  const cnpj = extractValidCnpj(text);
  const validity = extractValidity(normalized);
  const { validUntil, validFrom } = validity;
  const issuedAt = extractIssuedAt(normalized) ?? validFrom;
  const authenticityCode = extractAuthenticityCode(text);
  const expiringSoonDays = options.expiringSoonDays ?? defaultExpiringSoonDays;
  const { status, daysRemaining } = resolveStatus(
    validity,
    options.referenceDate,
    expiringSoonDays,
  );
  const suggestedFilename = suggestCertidaoFilename({
    kind,
    cnpj,
    validUntil,
    issuedAt,
  });
  return {
    kind,
    status,
    ...(cnpj !== undefined ? { cnpj } : {}),
    ...(issuedAt !== undefined ? { issuedAt } : {}),
    ...(validFrom !== undefined ? { validFrom } : {}),
    ...(validUntil !== undefined ? { validUntil } : {}),
    ...(daysRemaining !== undefined ? { daysRemaining } : {}),
    ...(authenticityCode !== undefined ? { authenticityCode } : {}),
    suggestedFilename,
  };
};

export const parseCertidao = analyzeCertidaoText;

export const analyzeCertidaoPages = (
  pages: ReadonlyArray<string>,
  options: CertidaoAnalyzeOptions,
): CertidaoAnalysis => analyzeCertidaoText(pages.join("\n"), options);

export const analyzeCertidaoOcrPages = (
  ocrPages: ReadonlyArray<OcrPageResult>,
  options: CertidaoAnalyzeOptions,
): CertidaoAnalysis => {
  const ordered = [...ocrPages].sort((left, right) => left.pageIndex - right.pageIndex);
  const pageTexts = ordered.map((page) =>
    page.words
      .map((word) => word.text.trim())
      .filter((word) => word.length > 0)
      .join(" "),
  );
  return analyzeCertidaoPages(pageTexts, options);
};

export const analyzeCertidaoPlacementContext = (
  context: PlacementContext,
  options: CertidaoAnalyzeOptions,
): CertidaoAnalysis => {
  const byPage = new Map<number, Array<string>>();
  for (const item of context.text) {
    const trimmed = item.text.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const bucket = byPage.get(item.page);
    if (bucket !== undefined) {
      bucket.push(trimmed);
    } else {
      byPage.set(item.page, [trimmed]);
    }
  }
  const pageTexts = [...byPage.keys()]
    .sort((left, right) => left - right)
    .map((pageIndex) => (byPage.get(pageIndex) ?? []).join(" "));
  return analyzeCertidaoPages(pageTexts, options);
};
