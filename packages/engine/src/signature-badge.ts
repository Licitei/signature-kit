import { Cache, Effect, Equal, Exit, Hash } from "effect";
import { Digest } from "effect/crypto";
import { Base64 } from "effect/encoding";
import { Image, Link, Row, Stack, Text, composeSignatureBadge } from "./compose.js";
import type { ComposeDocument, ComposeNode, ComposeRuntimeService } from "./compose.js";
import { LocalError } from "./rpc-signing.js";
import type { A1SigningProfile } from "./a1-certificate.js";
import type { A1SessionBinding, PdfSignatureBadge, PdfWidget } from "./rpc-signing.js";

const legalBasis = "Assinatura digital qualificada ICP-Brasil (MP 2.200-2/2001; Lei 14.063/2020)";
const verificationLabel = "Verifique em validar.iti.gov.br";
const verificationUrl = "https://validar.iti.gov.br";
const twoDigits = (value: number) => String(value).padStart(2, "0");

export const formatBadgeSigningTime = (value: Date): string =>
  `${twoDigits(value.getUTCDate())}/${twoDigits(value.getUTCMonth() + 1)}/${String(value.getUTCFullYear()).padStart(4, "0")}, ${twoDigits(value.getUTCHours())}:${twoDigits(value.getUTCMinutes())}`;

export const formatBadgeDocumentId = (value: string): string | undefined => {
  const digits = value.replaceAll(/\D/g, "");
  if (digits.length === 11) return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
  if (digits.length === 14)
    return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
  return undefined;
};

export const badgeVariant = (
  requested: PdfSignatureBadge["variant"],
  width: number,
  height: number,
): "full" | "compact" => {
  if (requested === "full" || requested === "compact") return requested;
  return width >= 170 && height >= 56 ? "full" : "compact";
};

const copy = (value: string): string =>
  value
    .normalize("NFC")
    .replaceAll(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .replaceAll(
      /(?<!\d)(?:\d{3}\.\d{3}\.\d{3}-\d{2}|\d{11})(?!\d)/g,
      (cpf) => formatBadgeDocumentId(cpf) ?? "",
    );

const badgeLine = (
  value: string,
  fontSize: number,
  color: "ink" | "muted" | "accent" = "ink",
  link = false,
): ComposeNode =>
  Text(value, {
    color,
    fontSize,
    lineHeight: 1.26,
    fitSingleLine: true,
    ...(link ? { textDecoration: "underline" } : {}),
  });

class BadgeRender implements Equal.Equal {
  constructor(
    readonly key: string,
    readonly pdf: Effect.Effect<Uint8Array, LocalError>,
  ) {}

  [Equal.symbol](other: Equal.Equal): boolean {
    return "key" in other && other.key === this.key;
  }

  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

export const makeSignatureBadge = Effect.fn(function* (runtime: ComposeRuntimeService | undefined) {
  const digest = yield* Digest.Digest;
  const cache = yield* Cache.makeWith((entry: BadgeRender) => entry.pdf, {
    capacity: 32,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? "5 minutes" : 0),
  });
  let binding: A1SessionBinding | undefined;
  return Effect.fn(function* (
    session: A1SessionBinding,
    widget: Extract<PdfWidget, { kind: "visible" }>,
    badge: PdfSignatureBadge,
    profile: A1SigningProfile,
    preparedAt: Date,
  ) {
    if (runtime === undefined) return yield* new LocalError({ code: "operationUnavailable" });
    const [left, bottom, right, top] = widget.rect;
    const width = right - left;
    const height = top - bottom;
    if (width < 18 || height < 10) return yield* new LocalError({ code: "pdfPrepareFailed" });
    const full = badgeVariant(badge.variant, width, height) === "full";
    const scale = Math.min(1, width / (full ? 220 : 155), height / (full ? 70 : 48));
    const content = badge.content;
    const name = copy(content?.signerName ?? profile.subjectName);
    const id = formatBadgeDocumentId(
      content?.documentId ?? profile.brazilian.cnpj ?? profile.brazilian.cpf ?? "",
    );
    const organization = copy(content?.organization ?? profile.organization ?? "");
    const issuer = copy(content?.issuerName ?? profile.issuerName);
    const time = `${formatBadgeSigningTime(content?.signingTime ?? preparedAt)} (UTC+00:00)`;
    const basis = copy(
      content?.legalBasis ??
        (profile.holderKind === "other" ? "Assinatura eletrônica" : legalBasis),
    );
    const label = copy(content?.verificationLabel ?? verificationLabel);
    const url = content?.verificationUrl ?? verificationUrl;
    const showLink = width >= 100 && height >= 30;
    const logo = badge.logo;
    const key = JSON.stringify([
      session.sessionId,
      session.generation,
      width,
      height,
      full,
      name,
      id,
      organization,
      issuer,
      time,
      basis,
      label,
      url,
      badge.theme,
      logo === undefined ? undefined : Base64.encode(yield* digest.digest(Digest.sha256, logo)),
    ]);
    if (binding?.sessionId !== session.sessionId || binding.generation !== session.generation) {
      yield* Cache.invalidateAll(cache);
      binding = session;
    }
    const render = Effect.suspend(() => {
      const detail = (full ? 6.5 : 5.4) * scale;
      const lines = [
        badgeLine(`Signatário · ${name}`, (full ? 9.4 : 7.0) * scale, "accent"),
        ...(id === undefined && organization === ""
          ? []
          : [badgeLine([id, organization].filter(Boolean).join(" · "), detail, "ink")]),
        badgeLine(`Assinado em ${time}`, detail),
        badgeLine(`Certificado emitido por ${issuer}`, detail, "muted"),
        badgeLine(basis, (full ? 5.2 : 4.5) * scale, "muted"),
        ...(showLink ? [Link(url, [badgeLine(label, detail, "accent", true)])] : []),
      ];
      const details = Stack(lines, { gap: (full ? 1.6 : 0.35) * scale, grow: 1 });
      const body = Stack(
        [
          logo === undefined
            ? details
            : Row([Image(logo, { width: 20 * scale, height: 20 * scale }, "contain"), details], {
                gap: 4 * scale,
                align: "start",
              }),
        ],
        {
          width,
          height,
          padding: (full ? 6 : 2) * scale,
          background: "paper",
          borderColor: "line",
          borderWidth: 0.7 * scale,
          borderRadius: 4 * scale,
        },
      );
      const document: ComposeDocument = {
        pages: [{ size: [width, height], margins: 0, header: Stack([]), footer: Stack([]), body }],
      };
      return composeSignatureBadge(runtime, document, { theme: badge.theme }).pipe(
        Effect.mapError(() => new LocalError({ code: "pdfPrepareFailed" })),
      );
    });
    return yield* Cache.get(cache, new BadgeRender(key, render));
  });
});
