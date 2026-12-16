import assert from "node:assert/strict";
import { Schema } from "effect";
import { readFileSync } from "node:fs";
import { Asn1ErrorCodeSchema } from "../../../packages/engine/src/asn1.js";
import { CertificateErrorCodeSchema } from "../../../packages/engine/src/certificates/config.js";
import { CmsErrorCodeSchema } from "../../../packages/engine/src/cms/config.js";
import { ComposeErrorCode } from "../../../packages/engine/src/composition/config.js";
import {
  CryptoErrorCodeSchema,
  CryptoOperationSchema,
  HashAlgorithmSchema,
} from "../../../packages/engine/src/crypto/config.js";
import { RevocationReason } from "../../../packages/engine/src/validation/config.js";
import {
  MAX_PDF_CORE_SIGNATURE_CONTENTS,
  ParsersErrorCode,
  PdfCoreDiffChangeKindSchema,
  PdfCoreErrorCodeSchema,
  PdfCoreErrorCodeValue,
  PdfCoreRevisionChangeKindSchema,
  PdfCoreSignatureFailureSchema,
  ZipErrorCodeSchema,
} from "../../../packages/engine/src/wasm/config.js";
import {
  MAX_PDF_CORE_PAGE_SIDE,
  PdfCorePageDiffStatusSchema,
  PdfCoreTextLayerSchema,
} from "../../../packages/engine/src/wasm/tool-schemas.js";

const source = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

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
const pdfWireTs = source("packages/engine/src/wasm/pdf-wire.ts");
const signingCoreTs = source("packages/engine/src/wasm/pdf-bindings.ts");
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
    decoder: pdfWireTs,
    schema: "PdfCorePageDiffStatusSchema",
    variants: source("crates/pdf/src/diff.rs"),
  },
  {
    name: "abi.rs DiffChangeKind → PdfCoreDiffChangeKind",
    rust: abiRs,
    rustEnum: "DiffChangeKind",
    literals: PdfCoreDiffChangeKindSchema.literals,
    decoder: pdfWireTs,
    schema: "PdfCoreDiffChangeKindSchema",
    variants: source("crates/pdf/src/diff.rs"),
  },
  {
    name: "codecs.rs Hash → HashAlgorithm",
    rust: codecsRs,
    variants: source("crates/crypto/src/hash.rs"),
    rustEnum: "Hash",
    literals: HashAlgorithmSchema.literals,
    decoder: codecsTs,
    schema: "HashAlgorithmSchema",
  },
];

export const checkWasmBoundary = () => {
  for (const { name, rust, rustEnum, literals, decoder, schema, variants } of indexCatalogs) {
    const arms = rustArms(rust, rustEnum);
    const offset = literalOffset(decoder, schema);
    assert.ok(offset !== undefined, `${schema}.literals[...] decoder site`);
    assert.equal(arms.size, literals.length, name);
    assert.equal(new Set(arms.values()).size, literals.length, name);
    assert.deepEqual(
      [...arms.keys()].sort(),
      rustVariants(variants ?? rust, rustEnum).sort(),
      name,
    );
    for (const [variant, code] of arms)
      assert.equal(literals[code - offset], camel(variant), `${name}: ${variant} = ${code}`);
  }

  const status = rustArms(failureRs, "FailureCode");
  assert.deepEqual([...status.keys()].sort(), rustVariants(failureRs, "FailureCode").sort());
  const constants = new Map(
    [
      ...signingCoreTs.matchAll(/const (STATUS_\w+) = (\d+);/gu),
      ...pdfCoreTs.matchAll(/const (STATUS_\w+) = (\d+);/gu),
    ].map((match) => [match[1] ?? "", Number(match[2])]),
  );
  const failStatus = signingCoreTs.slice(
    signingCoreTs.indexOf("const failureStatusCodes"),
    signingCoreTs.indexOf("]);", signingCoreTs.indexOf("const failureStatusCodes")),
  );
  const decoded = new Map(
    [...failStatus.matchAll(/\[\s*(\w+),\s*PdfCoreErrorCodeValue\.(\w+)\s*\]/gu)].map((match) => {
      const key = match[1] ?? "";
      const value = Object.entries(PdfCoreErrorCodeValue).find(([name]) => name === match[2])?.[1];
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
    MemoryExhausted: "pdfCore.MEMORY_EXHAUSTED",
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
  assert.deepEqual(Object.keys(specification).sort(), [...status.keys()].sort());
  for (const [variant, code] of status) {
    const expected = specification[variant] ?? "";
    const actual = expected.startsWith("pdfCore.") ? decoded.get(code) : composeCodes.get(code);
    assert.equal(actual, expected, `${variant} = ${code}`);
    assert.ok(
      Schema.is(PdfCoreErrorCodeSchema)(actual) || Schema.is(ComposeErrorCode)(actual),
      variant,
    );
  }
  assert.equal(decoded.size + composeCodes.size, status.size);
  for (const [name, value] of constants) {
    if (name === "STATUS_OK") assert.equal(value, 0);
    else
      assert.equal(
        status.get(
          name
            .slice("STATUS_".length)
            .split("_")
            .map((part) => `${part.charAt(0)}${part.slice(1).toLowerCase()}`)
            .join(""),
        ),
        value,
        name,
      );
  }

  const rust = [
    "crates/csv/src/error.rs",
    "crates/docx/src/error.rs",
    "crates/rtf/src/error.rs",
    "crates/xlsx/src/error.rs",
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
    csv: ParsersErrorCode.literals,
    docx: ParsersErrorCode.literals,
    rtf: ParsersErrorCode.literals,
    xlsx: ParsersErrorCode.literals,
  };
  const emitted = [
    ...new Set(
      [...rust.matchAll(/"([a-z0-9]+)\.([A-Za-z_0-9]+)"/gu)].map((match) => match[0].slice(1, -1)),
    ),
  ];
  const coded = emitted.filter((code) => (code.split(".")[0] ?? "") in catalogs);
  assert.ok(coded.length >= 15, "Rust error codes");
  for (const code of coded) assert.ok(catalogs[code.split(".")[0] ?? ""]?.includes(code), code);
  const revocation = [
    ...[...rust.matchAll(/const [A-Z_]+: &str = "([a-z][A-Za-z]+)";/gu)].map(
      (match) => match[1] ?? "",
    ),
    ...[...rust.matchAll(/Self::MalformedEvidence => "(\w+)"/gu)].map((match) => match[1] ?? ""),
  ];
  assert.ok(revocation.length >= 5, "Rust revocation reasons");
  for (const reason of revocation) assert.ok(Schema.is(RevocationReason)(reason), reason);

  const pageSide = /const MAX_PAGE_SIDE: f64 = ([\d_.]+);/u.exec(source("crates/pdf/src/write.rs"));
  assert.equal(Number(pageSide?.[1]?.replaceAll("_", "")), MAX_PDF_CORE_PAGE_SIDE);
  const contents = /const MAX_SIGNATURE_CONTENTS: u32 = (\d+) \* (\d+) \* (\d+);/u.exec(
    source("crates/pdf/src/edit.rs"),
  );
  assert.equal(
    contents?.slice(1).reduce((product, factor) => product * Number(factor), 1),
    MAX_PDF_CORE_SIGNATURE_CONTENTS,
  );
  const signingRs = source("crates/pdf/src/signing.rs");
  const headers = (text: string, pattern: RegExp) =>
    [...text.matchAll(pattern)].map(([, magic = ""]) => magic).sort();
  const rustHeaders = headers(
    abiRs,
    /out\.u32\((\w+_MAGIC)\);\s*out\.u32\(SIGNING_RESULT_VERSION\);/gu,
  );
  const tsHeaders = headers(signingPayloadTs, /reader\.header\((\w+_MAGIC)\)/gu);
  assert.equal(rustHeaders.length, 4);
  assert.deepEqual(tsHeaders, rustHeaders);
  assert.match(signingRs, /!= REQUEST_MAGIC \|\| reader\.u32\(\)\? != REQUEST_VERSION/u);
  assert.match(
    signingPayloadTs,
    /writer\.u32\(REQUEST_MAGIC\);\s*writer\.u32\(REQUEST_VERSION\);/u,
  );
  assert.ok(
    signingPayloadTs.includes("this.u32() === magic && this.u32() === SIGNING_RESULT_VERSION"),
  );
  const magic = [...rustHeaders, "REQUEST_MAGIC"].map((name) => {
    const value = new RegExp(`const ${name} = ([0-9a-fx_]+);`, "u").exec(signingPayloadTs)?.[1];
    assert.ok(value, name);
    return Number(value.replaceAll("_", ""));
  });
  assert.equal(new Set(magic).size, magic.length, "Signing payload magic must be unique");
};
