import { Cache, Effect, Equal, Exit, Hash, SynchronizedRef } from "effect";
import { Digest } from "effect/crypto";
import { Base64 } from "effect/encoding";
import { composeSignatureBadge } from "./composition/runtime.js";
import type { ComposeRuntimeService } from "./composition/runtime.js";
import type { ComposeDocument, ComposeNode, Style, TextStyle } from "./composition/schemas.js";
import { LocalError } from "./rpc-signing.js";
import { freeTextClaims, maskDocument, stampText, stampTime, stampType } from "./stamp-facts.js";
import type { StampLevel } from "./stamp-facts.js";
import type { A1SigningProfile } from "./a1-certificate.js";
import type { A1SessionBinding, PdfSignatureBadge } from "./rpc-signing.js";

const legalBasis = "Assinatura digital qualificada ICP-Brasil (MP 2.200-2/2001; Lei 14.063/2020)";
const verificationUrl = "https://validar.iti.gov.br";
export { stampDateTime as formatBadgeSigningTime } from "./stamp-facts.js";

export const formatBadgeDocumentId = maskDocument;

export const badgeVariant = (
  requested: PdfSignatureBadge["variant"],
  width: number,
  height: number,
): "full" | "compact" => {
  if (requested === "full" || requested === "compact") return requested;
  return width + 0.001 >= 170 && height + 0.001 >= 56 ? "full" : "compact";
};

const copy = stampText;

const Stack = (children: readonly ComposeNode[], style: Style = {}): ComposeNode => ({
  kind: "view",
  style: { ...style, direction: "column" },
  children,
});
const Row = (children: readonly ComposeNode[], style: Style = {}): ComposeNode => ({
  kind: "view",
  style: { ...style, direction: "row" },
  children,
});
const Text = (text: string, style: TextStyle & Style = {}): ComposeNode => ({
  kind: "text",
  style,
  runs: [text],
});
const Image = (
  bytes: Uint8Array,
  style: Style = {},
  fit: "contain" | "cover" = "contain",
): ComposeNode => ({ kind: "image", style, bytes, fit });
const Link = (uri: string, children: readonly ComposeNode[], style: Style = {}): ComposeNode => ({
  kind: "link",
  style,
  uri,
  children,
});

export const BADGE_MIN_FONT_SIZE = 4;

const legible = (fontSize: number) => Math.max(BADGE_MIN_FONT_SIZE, fontSize);

const badgeLine = (
  value: string,
  fontSize: number,
  color: "ink" | "muted" | "accent" = "ink",
  link = false,
): ComposeNode =>
  Text(value, {
    color,
    fontSize,
    lineHeight: 1.12,
    ...(value === legalBasis ? { letterSpacing: -0.13 } : {}),
    fitMinScale: Math.max(0.05, Math.min(1, BADGE_MIN_FONT_SIZE / fontSize)),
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

type BadgeCache = Cache.Cache<BadgeRender, Uint8Array, LocalError>;

type BadgeGeneration = {
  readonly sessionId: string;
  readonly generation: number;
  readonly cache: BadgeCache;
};

const makeBadgeCache = Cache.makeWith((entry: BadgeRender) => entry.pdf, {
  capacity: 32,
  timeToLive: (exit) => (Exit.isSuccess(exit) ? "5 minutes" : 0),
});

export const makeSignatureBadge = Effect.fn(function* (runtime: ComposeRuntimeService) {
  const digest = yield* Digest.Digest;
  const active = yield* SynchronizedRef.make<BadgeGeneration | undefined>(undefined);
  const cacheFor = (session: A1SessionBinding) =>
    SynchronizedRef.modifyEffect(
      active,
      (current): Effect.Effect<readonly [BadgeCache | undefined, BadgeGeneration | undefined]> => {
        if (current?.sessionId === session.sessionId && current.generation === session.generation)
          return Effect.succeed([current.cache, current]);
        if (current !== undefined && current.generation > session.generation)
          return Effect.succeed([undefined, current]);
        return Effect.map(makeBadgeCache, (cache) => [
          cache,
          { sessionId: session.sessionId, generation: session.generation, cache },
        ]);
      },
    );
  return Effect.fn(function* (
    session: A1SessionBinding,
    [width, height]: readonly [number, number],
    badge: PdfSignatureBadge,
    profile: A1SigningProfile,
    preparedAt: Date,
    level: StampLevel,
  ) {
    if (width < 18 || height < 10) return yield* new LocalError({ code: "pdfPrepareFailed" });
    const full = badgeVariant(badge.variant, width, height) === "full";
    const scale = Math.min(1, width / (full ? 220 : 155), height / (full ? 70 : 48));
    const name = copy(profile.subjectName);
    const id = formatBadgeDocumentId(profile.brazilian.cnpj ?? profile.brazilian.cpf ?? "");
    const organization = copy(profile.organization ?? "");
    const issuer = copy(profile.issuerName);
    const time = stampTime(preparedAt);
    const basis = level === "icpBrasil" ? legalBasis : "Assinatura eletrônica";
    const url = badge.content?.verificationUrl ?? verificationUrl;
    const label = copy(`Verifique em ${url.replace(/^https:\/\//, "").replace(/\/$/, "")}`);
    if (freeTextClaims(label, level)) {
      return yield* new LocalError({ code: "stampIdentityMismatch", detail: "verificationUrl" });
    }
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
    const cache = yield* cacheFor(session);
    const render = Effect.suspend(() => {
      const detail = legible(full ? Math.max(6, stampType.detail * scale) : 5.4 * scale);
      const tight = full && (width < 215 || height < 68);
      const legal =
        tight && basis === legalBasis
          ? ["Assinatura digital qualificada ICP-Brasil", "MP 2.200-2/2001 · Lei 14.063/2020"]
          : [basis];
      const lines = [
        badgeLine(`Signatário · ${name}`, legible((full ? stampType.name : 7.0) * scale), "accent"),
        ...(id === undefined ? [] : [badgeLine(id, detail, "ink")]),
        ...(organization === ""
          ? []
          : [Text(organization, { color: "ink", fontSize: detail, lineHeight: 1.12 })]),
        badgeLine(`Assinado em ${time}`, detail),
        badgeLine(`Certificado emitido por ${issuer}`, detail, "muted"),
        ...legal.map((line) => badgeLine(line, legible(full ? 6 : 4.5 * scale), "muted")),
        ...(showLink ? [Link(url, [badgeLine(label, detail, "accent", true)])] : []),
      ];
      const details = Stack(lines, { gap: (full && !tight ? 1.6 : 0.35) * scale, grow: 1 });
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
          padding: (full && !tight ? 6 : 2) * scale,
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
        Effect.mapError(
          ({ code }) => new LocalError({ code: "pdfPrepareFailed", composeCode: code }),
        ),
      );
    });
    return yield* cache === undefined ? render : Cache.get(cache, new BadgeRender(key, render));
  });
});
