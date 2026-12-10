import { Effect, Schema } from "effect";
import { ValidationError } from "./validation/report.js";
import type { ValidationReport } from "./validation/report.js";

const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const HttpsUrl = Schema.String.check(Schema.isPattern(/^https:\/\/[^\s#]+$/));

export const VERIFICATION_LINK_VERSION = 1;

export const VerificationLink = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("signatureKit"),
    version: Schema.Literal(VERIFICATION_LINK_VERSION),
    url: HttpsUrl,
    documentSha256: Sha256Hex,
    signatureIndex: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  Schema.Struct({ kind: Schema.Literal("iti"), url: HttpsUrl }),
]);
export type VerificationLink = (typeof VerificationLink)["Type"];

export const VerificationLinkInputSchema = Schema.Struct({
  url: HttpsUrl,
  documentSha256: Sha256Hex,
  signatureIndex: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type VerificationLinkInput = (typeof VerificationLinkInputSchema)["Type"];

export const VerificationMatch = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("document") }),
  Schema.Struct({ kind: Schema.Literal("signedRevision"), signatureIndex: Schema.Int }),
  Schema.Struct({ kind: Schema.Literal("differentDocument") }),
  Schema.Struct({ kind: Schema.Literal("externalService"), url: Schema.String }),
]);
export type VerificationMatch = (typeof VerificationMatch)["Type"];

const itiHosts = new Set(["validar.iti.gov.br", "verificador.iti.gov.br", "verificador.iti.br"]);

export const verificationLinkUrl = Effect.fn("verificationLink.encode")(function* (
  input: VerificationLinkInput,
) {
  const { url, documentSha256, signatureIndex } = yield* Schema.decodeUnknownEffect(
    VerificationLinkInputSchema,
  )(input).pipe(
    Effect.mapError(
      (cause) =>
        new ValidationError({ code: "invalidVerificationLink", issueMessage: String(cause) }),
    ),
  );
  const fragment = new URLSearchParams({
    sk: String(VERIFICATION_LINK_VERSION),
    d: documentSha256,
  });
  if (signatureIndex !== undefined) fragment.set("s", String(signatureIndex));
  return `${url}#${fragment.toString()}`;
});

export const parseVerificationLink = Effect.fn("verificationLink.parse")(function* (
  content: string,
) {
  const trimmed = content.trim();
  if (!URL.canParse(trimmed))
    return yield* new ValidationError({ code: "invalidVerificationLink" });
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    return yield* new ValidationError({ code: "invalidVerificationLink" });
  }
  const base = `${parsed.origin}${parsed.pathname}${parsed.search}`;
  if (itiHosts.has(parsed.hostname)) {
    return yield* Schema.decodeUnknownEffect(VerificationLink)({ kind: "iti", url: base }).pipe(
      Effect.mapError(() => new ValidationError({ code: "invalidVerificationLink" })),
    );
  }
  const fragment = new URLSearchParams(parsed.hash.replace(/^#/, ""));
  const index = fragment.get("s");
  return yield* Schema.decodeUnknownEffect(VerificationLink)({
    kind: "signatureKit",
    version: Number(fragment.get("sk")),
    url: base,
    documentSha256: fragment.get("d") ?? "",
    ...(index === null || !/^\d+$/.test(index) ? {} : { signatureIndex: Number(index) }),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ValidationError({ code: "invalidVerificationLink", issueMessage: String(cause) }),
    ),
  );
});

export const matchVerificationLink = (
  link: VerificationLink,
  report: ValidationReport,
): VerificationMatch => {
  if (link.kind === "iti") return { kind: "externalService", url: link.url };
  if (link.documentSha256 === report.document.sha256) return { kind: "document" };
  const signature = report.signatures.find(
    ({ coverage, index }) =>
      coverage.revisionSha256 === link.documentSha256 &&
      (link.signatureIndex === undefined || link.signatureIndex === index),
  );
  return signature === undefined
    ? { kind: "differentDocument" }
    : { kind: "signedRevision", signatureIndex: signature.index };
};
