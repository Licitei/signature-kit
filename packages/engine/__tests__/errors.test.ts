import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  CertificateError,
  CertificateErrorFamily,
  CertificateErrorFamilyCode,
  ComposeError,
  ComposeErrorFamily,
  formatSignatureKitError,
  isSignatureKitError,
  ParserErrorCode,
  ParserErrorFamily,
  PdfErrorCode,
  PdfErrorFamily,
  RuntimeErrorCode,
  RuntimeErrorFamily,
  CryptoError,
  CryptoErrorFamily,
  NetworkPolicyError,
  NetworkPolicyErrorFamily,
  RevocationError,
  RevocationErrorFamily,
  signatureKitErrorMessages,
  SignatureKitErrorLocale,
  SigningErrorCode,
  SigningErrorFamily,
} from "../dist/errors.js";
import { certificateErrorMessages } from "../dist/certificates/config.js";
import { CmsError, CmsErrorCodeSchema, cmsErrorMessages } from "../dist/cms/config.js";
import { ComposeErrorCode, composeErrorMessages } from "../dist/composition/config.js";
import { LocalError, LocalErrorCode, localErrorMessages } from "../dist/rpc-signing.js";
import {
  ValidationError,
  ValidationErrorCode,
  validationErrorMessages,
} from "../dist/validation/report.js";
import {
  ParsersError,
  ParsersErrorCode,
  parsersErrorMessages,
  PdfCoreError,
  PdfCoreErrorCodeSchema,
  PdfCoreErrorCodeValue,
  pdfCoreErrorMessages,
} from "../dist/wasm/config.js";
import {
  EvidenceFetchCode,
  EvidenceFetchError,
  evidenceFetchErrorMessages,
  RevocationReason,
  revocationErrorMessages,
} from "../dist/validation/config.js";
import { CryptoErrorCodeSchema, cryptoErrorMessages } from "../dist/crypto/config.js";
import {
  NetworkPolicyErrorCode,
  networkPolicyErrorMessages,
} from "../dist/network-policy-error.js";
import { VisionError, VisionErrorCodeSchema, visionErrorMessages } from "../dist/vision.js";

const families = [
  CertificateErrorFamily,
  PdfErrorFamily,
  SigningErrorFamily,
  ComposeErrorFamily,
  ParserErrorFamily,
  RuntimeErrorFamily,
  CryptoErrorFamily,
  RevocationErrorFamily,
  NetworkPolicyErrorFamily,
].map((family) => Schema.is(family));

const familyCount = (error: unknown) => families.filter((is) => is(error)).length;

describe("SignatureKit error families", () => {
  for (const locale of SignatureKitErrorLocale.literals) {
    it(`classifies every engine code into exactly one family (${locale})`, () => {
      const instances = [
        ...LocalErrorCode.literals.map((code) => ({
          error: new LocalError({ code }),
          message: localErrorMessages[locale][code],
        })),
        ...PdfCoreErrorCodeSchema.literals.map((code) => ({
          error: new PdfCoreError({ code }),
          message: pdfCoreErrorMessages[locale][code],
        })),
        ...ComposeErrorCode.literals.map((code) => ({
          error: new ComposeError({ code, reason: "detail" }),
          message: composeErrorMessages[locale][code],
        })),
        ...ParsersErrorCode.literals.map((code) => ({
          error: new ParsersError({ code }),
          message: parsersErrorMessages[locale][code],
        })),
        ...CmsErrorCodeSchema.literals.map((code) => ({
          error: new CmsError({ code, reason: "detail" }),
          message: cmsErrorMessages[locale][code],
        })),
        ...ValidationErrorCode.literals.map((code) => ({
          error: new ValidationError({ code }),
          message: validationErrorMessages[locale][code],
        })),
        ...VisionErrorCodeSchema.literals.map((code) => ({
          error: new VisionError({ code }),
          message: visionErrorMessages[locale][code],
        })),
        ...EvidenceFetchCode.literals.map((code) => ({
          error: new EvidenceFetchError({ code, operation: "ocsp" }),
          message: evidenceFetchErrorMessages[locale][code],
        })),
        ...CryptoErrorCodeSchema.literals.map((code) => ({
          error: new CryptoError({ code }),
          message: cryptoErrorMessages[locale][code],
        })),
        ...RevocationReason.literals.map((code) => ({
          error: new RevocationError({ code }),
          message: revocationErrorMessages[locale][code],
        })),
        ...NetworkPolicyErrorCode.literals.map((code) => ({
          error: new NetworkPolicyError({ code }),
          message: networkPolicyErrorMessages[locale][code],
        })),
      ];
      for (const { error, message } of instances) {
        expect(isSignatureKitError(error)).toBe(true);
        expect(familyCount(error), `${error._tag}:${error.code}`).toBe(1);
        expect(formatSignatureKitError(error, locale)).toBe(message);
      }
      const certificate = new CertificateError({ code: "certificates.X509_PARSE_FAILED" });
      expect(familyCount(certificate)).toBe(1);
      expect(certificate.message).toBe(certificateErrorMessages["en-US"][certificate.code]);
      expect(formatSignatureKitError(certificate, locale)).toBe(
        certificateErrorMessages[locale][certificate.code],
      );
      expect(formatSignatureKitError(certificate, locale)).toBe(
        signatureKitErrorMessages[locale].CertificateError["certificates.X509_PARSE_FAILED"],
      );
    });

    it(`formats every family catalog code with its own text (${locale})`, () => {
      const messages = signatureKitErrorMessages[locale];
      for (const code of CertificateErrorFamilyCode.literals)
        expect(messages.CertificateError[code].length).toBeGreaterThan(0);
      for (const code of PdfErrorCode.literals)
        expect(messages.PdfError[code].length).toBeGreaterThan(0);
      for (const code of SigningErrorCode.literals)
        expect(messages.SigningError[code].length).toBeGreaterThan(0);
      for (const code of ParserErrorCode.literals)
        expect(messages.ParserError[code].length).toBeGreaterThan(0);
      for (const code of RuntimeErrorCode.literals)
        expect(messages.RuntimeError[code].length).toBeGreaterThan(0);
    });
  }

  it("keeps catalogs complete for both locales", () => {
    const { "pt-BR": ptBR, "en-US": enUS } = signatureKitErrorMessages;
    const names = [
      "CertificateError",
      "PdfError",
      "SigningError",
      "ComposeError",
      "ParserError",
      "RuntimeError",
      "CryptoError",
      "RevocationError",
      "NetworkPolicyError",
    ] satisfies ReadonlyArray<keyof typeof enUS>;
    expect(Object.keys(enUS).sort()).toEqual([...names].sort());
    for (const name of names)
      expect(Object.keys(ptBR[name]).sort()).toEqual(Object.keys(enUS[name]).sort());
    expect(Object.keys(enUS.RuntimeError).sort()).toEqual([...RuntimeErrorCode.literals].sort());
  });

  it("rejects structural tags that no engine error class carries", () => {
    for (const [_tag, code] of [
      ["PdfError", "pdfReadFailed"],
      ["SigningError", "digestFailed"],
      ["ParserError", "invalidUtf8"],
      ["RuntimeError", "staleHandle"],
    ]) {
      const error = { _tag, code };
      expect(isSignatureKitError(error), _tag).toBe(false);
      expect(familyCount(error), _tag).toBe(0);
      expect(formatSignatureKitError(error, "en-US")).toBe("An unexpected error occurred.");
    }
  });

  it("uses en-US defaults and preserves a supplied compose reason", () => {
    expect(new LocalError({ code: "workerTimeout" }).message).toBe(
      localErrorMessages["en-US"].workerTimeout,
    );
    expect(new ComposeError({ code: "wasmFailed", reason: "custom" }).message).toBe("custom");
  });

  it("reports password-protected PDFs and unknown failures", () => {
    const encrypted = new LocalError({
      code: "pdfReadFailed",
      pdfCode: PdfCoreErrorCodeValue.encryptedPdf,
    });
    expect(formatSignatureKitError(encrypted, "en-US")).toBe(
      localErrorMessages["en-US"].pdfPasswordRequired,
    );
    const wrong = new LocalError({
      code: "pdfWrongPassword",
      pdfCode: PdfCoreErrorCodeValue.encryptedPdf,
    });
    expect(formatSignatureKitError(wrong)).toBe(localErrorMessages["pt-BR"].pdfWrongPassword);
    expect(isSignatureKitError(new Error("boom"))).toBe(false);
    expect(formatSignatureKitError(new Error("boom"), "en-US")).toBe(
      "An unexpected error occurred.",
    );
    expect(formatSignatureKitError({ _tag: "LocalError", code: "nope" })).toBe(
      "Ocorreu um erro inesperado.",
    );
  });
});
