import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { readFileSync } from "node:fs";
import { Asn1ErrorCodeSchema } from "../../src/asn1.js";
import { CertificateErrorCodeSchema } from "../../src/certificates/config.js";
import { CmsErrorCodeSchema } from "../../src/cms/config.js";
import { ComposeErrorCode } from "../../src/composition/config.js";
import {
  CryptoErrorCodeSchema,
  CryptoOperationSchema,
  HashAlgorithmSchema,
} from "../../src/crypto/config.js";
import { RevocationReason } from "../../src/validation/config.js";
import {
  MAX_PDF_CORE_SIGNATURE_CONTENTS,
  PdfCoreErrorCodeSchema,
  PdfCoreErrorCodeValue,
  PdfCoreRevisionChangeKindSchema,
  PdfCoreSignatureFailureSchema,
  ZipErrorCodeSchema,
} from "../../src/wasm/config.js";
import {
  MAX_PDF_CORE_PAGE_SIDE,
  PdfCoreDiffChangeKindSchema,
  PdfCorePageDiffStatusSchema,
  PdfCoreTextLayerSchema,
} from "../../src/wasm/tool-schemas.js";

const source = (path: string) =>
  readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8");

const camel = (variant: string) => `${variant.charAt(0).toLowerCase()}${variant.slice(1)}`;

const rustArms = (text: string, enumName: string) =>
  new Map(
    [...text.matchAll(new RegExp(`${enumName}::(\\w+) => (\\d+)`, "gu"))].map((match) => [
      match[1] ?? "",
      Number(match[2]),
    ]),
  );

const rustVariants = (text: string, enumName: string) => {
  const body =
    new RegExp(`pub(?:\\(crate\\))? enum ${enumName} \\{([^}]*)\\}`, "u").exec(text)?.[1] ?? "";
  return body
    .split(",")
    .map((line) => line.replaceAll(/#\[[^\]]*\]/gu, "").trim())
    .filter((line) => /^[A-Z]\w*$/u.test(line));
};

const literalOffset = (text: string, schema: string) => {
  const match = new RegExp(`${schema}\\.literals\\[[^\\]]*?(?:- (\\d+))?\\]`, "u").exec(text);
  return match === null ? undefined : Number(match[1] ?? 0);
};

const pdfCoreTs = source("packages/engine/src/wasm/pdf-core.ts");
const signingCoreTs = source("packages/engine/src/wasm/pdf-signing-core.ts");
const signingPayloadTs = source("packages/engine/src/wasm/signing-payload.ts");
const codecsTs = source("packages/engine/src/wasm/codecs.ts");
const composeTs = source("packages/engine/src/composition/runtime.ts");
const abiRs = source("crates/wasm/src/abi.rs");
const codecsRs = source("crates/wasm/src/codecs.rs");
const failureRs = source("crates/pdf/src/failure.rs");

const indexCatalogs = [
  {
    name: "revision.rs Reason → PdfCoreSignatureFailure",
    rust: source("crates/pdf/src/revision.rs"),
    rustEnum: "Reason",
    literals: PdfCoreSignatureFailureSchema.literals,
    decoder: signingCoreTs,
    schema: "PdfCoreSignatureFailureSchema",
  },
  {
    name: "revision_changes.rs ChangeKind → PdfCoreRevisionChangeKind",
    rust: source("crates/pdf/src/revision_changes.rs"),
    rustEnum: "ChangeKind",
    literals: PdfCoreRevisionChangeKindSchema.literals,
    decoder: signingPayloadTs,
    schema: "PdfCoreRevisionChangeKindSchema",
  },
  {
    name: "abi.rs TextLayer → PdfCoreTextLayer",
    rust: abiRs,
    rustEnum: "TextLayer",
    literals: PdfCoreTextLayerSchema.literals,
    decoder: pdfCoreTs,
    schema: "PdfCoreTextLayerSchema",
    variants: source("crates/pdf/src/diagnostics.rs"),
  },
  {
    name: "abi.rs PageDiffStatus → PdfCorePageDiffStatus",
    rust: abiRs,
    rustEnum: "PageDiffStatus",
    literals: PdfCorePageDiffStatusSchema.literals,
    decoder: pdfCoreTs,
    schema: "PdfCorePageDiffStatusSchema",
    variants: source("crates/pdf/src/diff.rs"),
  },
  {
    name: "abi.rs DiffChangeKind → PdfCoreDiffChangeKind",
    rust: abiRs,
    rustEnum: "DiffChangeKind",
    literals: PdfCoreDiffChangeKindSchema.literals,
    decoder: pdfCoreTs,
    schema: "PdfCoreDiffChangeKindSchema",
    variants: source("crates/pdf/src/diff.rs"),
  },
  {
    name: "codecs.rs Hash → HashAlgorithm",
    rust: codecsRs,
    rustEnum: "Hash",
    literals: HashAlgorithmSchema.literals,
    decoder: codecsTs,
    schema: "HashAlgorithmSchema",
  },
];

describe("TypeScript and Rust agree at the WASM boundary", () => {
  it.each(indexCatalogs)("$name", ({ rust, rustEnum, literals, decoder, schema, variants }) => {
    const arms = rustArms(rust, rustEnum);
    const offset = literalOffset(decoder, schema);
    expect(offset, `${schema}.literals[...] decoder site`).toBeDefined();
    expect(arms.size, `${rustEnum} arms`).toBeGreaterThan(0);
    const declared = rustVariants(variants ?? rust, rustEnum);
    if (declared.length > 0) expect([...arms.keys()].sort()).toEqual([...declared].sort());
    expect(
      [...arms].map(([variant, code]) => [literals[code - (offset ?? 0)], camel(variant)]),
      `${rustEnum} codes decoded through ${schema}`,
    ).toEqual([...arms].map(([variant]) => [camel(variant), camel(variant)]));
    expect(new Set([...arms.values()].map((code) => code - (offset ?? 0)))).toEqual(
      new Set(literals.map((_, index) => index)),
    );
  });

  it("every Rust failure status decodes to its PdfCore or compose error code", () => {
    const status = rustArms(failureRs, "FailureCode");
    expect([...status.keys()].sort()).toEqual([...rustVariants(failureRs, "FailureCode")].sort());
    const constants = new Map(
      [
        ...signingCoreTs.matchAll(/const (STATUS_\w+) = (\d+);/gu),
        ...pdfCoreTs.matchAll(/const (STATUS_\w+) = (\d+);/gu),
      ].map((match) => [match[1] ?? "", Number(match[2])]),
    );
    const failStatus = signingCoreTs.slice(signingCoreTs.indexOf("const failStatus"));
    const decoded = new Map(
      [
        ...failStatus.matchAll(
          /Match\.when\(\s*(\w+),\s*\(\)\s*=>\s*new PdfCoreError\(\{\s*code: PdfCoreErrorCodeValue\.(\w+)/gu,
        ),
      ].map((match) => {
        const key = match[1] ?? "";
        const value = Object.entries(PdfCoreErrorCodeValue).find(
          ([name]) => name === match[2],
        )?.[1];
        return [/^\d+$/u.test(key) ? Number(key) : (constants.get(key) ?? Number.NaN), value];
      }),
    );
    const composeCodes = new Map(
      [...composeTs.matchAll(/\[(\d+), "(\w+)"\]/gu)].map((match) => [Number(match[1]), match[2]]),
    );
    const specification: Readonly<Record<string, string>> = {
      InvalidPdf: "pdfCore.INVALID_PDF",
      EncryptedPdf: "pdfCore.ENCRYPTED_PDF",
      LimitExceeded: "pdfCore.LIMIT_EXCEEDED",
      UnsupportedFeature: "pdfCore.UNSUPPORTED_FEATURE",
      InvalidRequest: "pdfCore.INVALID_OPTIONS",
      DamagedXref: "pdfCore.DAMAGED_XREF",
      SignedPdf: "pdfCore.SIGNED_PDF",
      DocumentLocked: "pdfCore.DOCUMENT_LOCKED",
      FieldAmbiguous: "pdfCore.FIELD_AMBIGUOUS",
      FieldNotFound: "pdfCore.FIELD_NOT_FOUND",
      FieldSigned: "pdfCore.FIELD_SIGNED",
      PageOutOfRange: "pdfCore.PAGE_OUT_OF_RANGE",
      IncompleteRevision: "pdfCore.INCOMPLETE_REVISION",
      PrintEdgeExceeded: "printEdgeExceeded",
      PrintCoverageExceeded: "printCoverageExceeded",
    };
    expect(Object.keys(specification).sort()).toEqual([...status.keys()].sort());
    for (const [variant, code] of status) {
      const expected = specification[variant] ?? "";
      const actual = expected.startsWith("pdfCore.") ? decoded.get(code) : composeCodes.get(code);
      expect(actual, `${variant} = ${code}`).toBe(expected);
      expect(Schema.is(PdfCoreErrorCodeSchema)(actual) || Schema.is(ComposeErrorCode)(actual)).toBe(
        true,
      );
    }
    expect(decoded.size + composeCodes.size).toBe(status.size);
    for (const [name, value] of constants) {
      if (name === "STATUS_OK") expect(value).toBe(0);
      else
        expect(
          status.get(
            name
              .slice("STATUS_".length)
              .split("_")
              .map((part) => `${part.charAt(0)}${part.slice(1).toLowerCase()}`)
              .join(""),
          ),
          name,
        ).toBe(value);
    }
  });

  it("every error code string emitted by the Rust engines belongs to the TypeScript catalog", () => {
    const rust = [
      "crates/der/src/error.rs",
      "crates/pkcs12/src/error.rs",
      "crates/x509/src/error.rs",
      "crates/zip/src/error.rs",
      "crates/wasm/src/codecs.rs",
      "crates/wasm/src/codec_report.rs",
      "crates/wasm/src/codec_revocation.rs",
    ]
      .map(source)
      .join("\n");
    const catalogs: Readonly<Record<string, ReadonlyArray<string>>> = {
      asn1: Asn1ErrorCodeSchema.literals,
      crypto: CryptoErrorCodeSchema.literals,
      certificates: CertificateErrorCodeSchema.literals,
      cms: CmsErrorCodeSchema.literals,
      pkcs12: CryptoOperationSchema.literals,
      zip: ZipErrorCodeSchema.literals,
    };
    const emitted = [
      ...new Set(
        [...rust.matchAll(/"([a-z0-9]+)\.([A-Za-z_0-9]+)"/gu)].map((match) =>
          match[0].slice(1, -1),
        ),
      ),
    ];
    const coded = emitted.filter((code) => (code.split(".")[0] ?? "") in catalogs);
    expect(coded.length).toBeGreaterThanOrEqual(15);
    for (const code of coded) expect(catalogs[code.split(".")[0] ?? ""], code).toContain(code);
    const revocation = [
      ...[...rust.matchAll(/const [A-Z_]+: &str = "([a-z][A-Za-z]+)";/gu)].map(
        (match) => match[1] ?? "",
      ),
      ...[...rust.matchAll(/Self::MalformedEvidence => "(\w+)"/gu)].map((match) => match[1] ?? ""),
    ];
    expect(revocation.length).toBeGreaterThanOrEqual(5);
    for (const reason of revocation) expect(RevocationReason.literals, reason).toContain(reason);
  });

  it("numeric limits and signing payload headers are identical on both sides", () => {
    const pageSide = /const MAX_PAGE_SIDE: f64 = ([\d_.]+);/u.exec(
      source("crates/pdf/src/write.rs"),
    );
    expect(Number((pageSide?.[1] ?? "").replaceAll("_", ""))).toBe(MAX_PDF_CORE_PAGE_SIDE);
    const contents = /const MAX_SIGNATURE_CONTENTS: u32 = (\d+) \* (\d+) \* (\d+);/u.exec(
      source("crates/pdf/src/edit.rs"),
    );
    expect(
      (contents?.slice(1) ?? []).reduce((product, factor) => product * Number(factor), 1),
    ).toBe(MAX_PDF_CORE_SIGNATURE_CONTENTS);
    const hex = (value: string) => Number.parseInt(value.replaceAll("_", "").slice(2), 16);
    const rustHeaders = [
      ...[...abiRs.matchAll(/out\.u32\((0x[0-9a-f_]+5350)\);\s*out\.u32\((\d+)\);/gu)].map(
        (match) => [hex(match[1] ?? ""), Number(match[2])],
      ),
      ...[
        ...source("crates/pdf/src/signing.rs").matchAll(
          /REQUEST_MAGIC \|\| reader\.u32\(\)\? != (\d+)/gu,
        ),
      ].map((match) => [
        hex(
          /const REQUEST_MAGIC: u32 = (0x[0-9a-f_]+);/u.exec(
            source("crates/pdf/src/signing.rs"),
          )?.[1] ?? "",
        ),
        Number(match[1]),
      ]),
    ];
    const tsVersion = Number(
      /this\.u32\(\) === magic && this\.u32\(\) === (\d+)/u.exec(signingPayloadTs)?.[1],
    );
    const tsMagics = [
      ...[...signingPayloadTs.matchAll(/const \w+Magic = (0x[0-9a-f]+);/gu)].map((match) =>
        hex(match[1] ?? ""),
      ),
      ...[...signingPayloadTs.matchAll(/header\((0x[0-9a-f]+)\)/gu)].map((match) =>
        hex(match[1] ?? ""),
      ),
    ];
    const prepareVersion = Number(
      /writer\.u32\(prepareMagic\);\s*writer\.u32\((\d+)\);/u.exec(signingPayloadTs)?.[1],
    );
    expect(rustHeaders.length).toBe(5);
    expect(new Set(rustHeaders.map(([magic]) => magic))).toEqual(new Set(tsMagics));
    for (const [magic, version] of rustHeaders)
      expect(version, magic?.toString(16)).toBe(
        magic === hex("0x52505350") ? prepareVersion : tsVersion,
      );
  });
});
