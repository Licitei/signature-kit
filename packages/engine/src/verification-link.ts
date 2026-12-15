import { Effect, Schema } from "effect";
import { ValidationError } from "./validation/report.js";
import type { ValidationReport } from "./validation/report.js";
import * as Traced from "./tracing.js";

const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

const itiHosts = new Set(["validar.iti.gov.br", "verificador.iti.gov.br", "verificador.iti.br"]);

const httpsUrl = (value: string, fragment: boolean) => {
  if (/\s/.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.hostname !== "" &&
    url.username === "" &&
    url.password === "" &&
    (fragment || !value.includes("#"))
  );
};

const ItiUrl = Schema.String.check(
  Schema.makeFilter((value: string) =>
    httpsUrl(value, true) && itiHosts.has(new URL(value).hostname)
      ? true
      : "Expected an ITI https URL",
  ),
);
export const VerificationUrlSchema = Schema.String.check(
  Schema.makeFilter((value: string) => {
    if (!httpsUrl(value, false)) return "Expected an https URL without credentials or fragment";
    return itiHosts.has(new URL(value).hostname)
      ? "ITI hosts cannot carry SignatureKit links"
      : true;
  }),
);
const SignatureIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const VERIFICATION_LINK_VERSION = 1;

export const VerificationLink = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("signatureKit"),
    version: Schema.Literal(VERIFICATION_LINK_VERSION),
    url: VerificationUrlSchema,
    documentSha256: Sha256Hex,
    signatureIndex: Schema.optional(SignatureIndex),
  }),
  Schema.Struct({ kind: Schema.Literal("iti"), url: ItiUrl }),
]);
export type VerificationLink = (typeof VerificationLink)["Type"];

export const VerificationLinkInputSchema = Schema.Struct({
  url: VerificationUrlSchema,
  documentSha256: Sha256Hex,
  signatureIndex: Schema.optional(SignatureIndex),
});
export type VerificationLinkInput = (typeof VerificationLinkInputSchema)["Type"];

export const VerificationMatch = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("document") }),
  Schema.Struct({ kind: Schema.Literal("signedRevision"), signatureIndex: Schema.Int }),
  Schema.Struct({ kind: Schema.Literal("differentDocument") }),
  Schema.Struct({ kind: Schema.Literal("externalService"), url: Schema.String }),
]);
export type VerificationMatch = (typeof VerificationMatch)["Type"];

export const verificationLinkUrl = Effect.fn(function* (input: VerificationLinkInput) {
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
}, Traced.withSpan("verificationLink.encode"));

export const parseVerificationLink = Effect.fn(function* (content: string) {
  const trimmed = content.trim();
  if (!httpsUrl(trimmed, true))
    return yield* new ValidationError({ code: "invalidVerificationLink" });
  const parsed = new URL(trimmed);
  const base = `${parsed.origin}${parsed.pathname}${parsed.search}`;
  if (itiHosts.has(parsed.hostname)) {
    return yield* Schema.decodeUnknownEffect(VerificationLink)({
      kind: "iti",
      url: `${base}${parsed.hash}`,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ValidationError({ code: "invalidVerificationLink", issueMessage: String(cause) }),
      ),
    );
  }
  const fragment = new URLSearchParams(parsed.hash.replace(/^#/, ""));
  const index = fragment.get("s");
  if (index !== null && !/^\d+$/.test(index)) {
    return yield* new ValidationError({
      code: "invalidVerificationLink",
      issueMessage: "The signature index must be a non-negative integer",
    });
  }
  return yield* Schema.decodeUnknownEffect(VerificationLink)({
    kind: "signatureKit",
    version: Number(fragment.get("sk")),
    url: base,
    documentSha256: fragment.get("d") ?? "",
    ...(index === null ? {} : { signatureIndex: Number(index) }),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ValidationError({ code: "invalidVerificationLink", issueMessage: String(cause) }),
    ),
  );
}, Traced.withSpan("verificationLink.parse"));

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
