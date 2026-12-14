import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { Document, Page, Text } from "../dist/compose.js";
import { formatSignatureKitError } from "../dist/errors.js";
import { DocumentHeader } from "../dist/pdf-blocks.js";
import type { H } from "../dist/pdf-ui.js";
import {
  createComposeClient,
  createParsersClient,
  markdownNodesPromise,
  renderViewPromise,
} from "../dist/promise.js";
import {
  composePdfNode,
  createParsersNode,
  extractTextNode,
  markdownToPdfNode,
  nodeEngineLayer,
  nodeParsersLayer,
  parseA1Node,
  renderPdfViewNode,
  signDetachedCmsNode,
  verifyDetachedCmsNode,
} from "../dist/wasm/node.js";

const fixture = (path: string) =>
  readFile(new URL(`../../../${path}`, import.meta.url)).then((bytes) => new Uint8Array(bytes));
const header = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(0, 5));
const view = (h: H<never>) =>
  h.document(
    h.page.margins(48).children(
      DocumentHeader(h, {
        reference: "Pregão 7/2026",
        title: "Ata",
        issuer: { name: "Licitante Ltda." },
        meta: [],
      }),
      h.text("Sessão pública."),
    ),
  );

describe("Promise entry points without Effect", () => {
  it("composes documents, static views and Markdown in Node", async () => {
    const pdf = await composePdfNode(Document(Page([Text("Proposta comercial")])));
    expect(header(pdf)).toBe("%PDF-");
    expect(header(await renderPdfViewNode(view))).toBe("%PDF-");
    const markdown = await markdownToPdfNode(
      "# Edital\n\nDesconto de R$-100,00 e $\\sum_{i=1}^n v_i$.\n\n![logo](missing.png)\n\n```mermaid\npie\n```",
      { onMissingImage: "alt", onInvalidDiagram: "codeBlock", page: { size: "A4", margins: 40 } },
    );
    expect(header(markdown)).toBe("%PDF-");
    const text = await extractTextNode(markdown);
    expect(text.format).toBe("pdf");
    expect(text.text).toContain("R$-100,00");
    expect(text.text).toContain("∑");
    const document = await renderViewPromise(view);
    expect(document.pages).toHaveLength(1);
    expect((await markdownNodesPromise("Texto $x^2$")).length).toBe(1);
  });

  it("owns compose and parser clients with explicit layers", async () => {
    await using compose = await createComposeClient(nodeEngineLayer);
    expect(header(await compose.markdownToPdf("Olá"))).toBe("%PDF-");
    await using parsers = await createParsersClient(nodeParsersLayer);
    const csv = await parsers.writeCsv([["a", "b"]], { format: "rfc4180" });
    expect((await parsers.parseCsv(csv, { hasHeader: false })).rows).toEqual([["a", "b"]]);
    await using node = await createParsersNode();
    const prose = "Prezado senhor, conforme edital, anexo 1.\nInformamos, portanto, o seguinte.\n";
    expect((await node.extractText(new TextEncoder().encode(prose))).format).toBe("txt");
  });

  it("parses, signs and verifies A1 detached CMS and formats rejections", async () => {
    const pfx = await fixture("tooling/testing/fixtures/validation/signer.p12");
    const root = await fixture("tooling/testing/fixtures/validation/ca.der");
    const certificate = await parseA1Node({ pfx, password: "changeit" });
    expect(certificate.profile.subjectName.length).toBeGreaterThan(0);
    const content = new TextEncoder().encode("contrato");
    const cms = await signDetachedCmsNode({ pfx, password: "changeit", content, policy: "AD-RB" });
    expect(await verifyDetachedCmsNode(content, cms, { trustedRoots: [root] })).toMatchObject({
      valid: true,
      integrity: "valid",
    });
    const rejected = await parseA1Node({ pfx, password: "errada" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(rejected).toMatchObject({ _tag: "LocalError", code: "wrongPassword" });
    expect(formatSignatureKitError(rejected)).toBe("Senha do certificado incorreta.");
    expect(formatSignatureKitError(rejected, "en-US")).toBe("The PKCS#12 password is incorrect.");
  });

  it("formats every SignatureKit error family in both locales", () => {
    const cases = [
      [
        { _tag: "PdfCoreError", code: "pdfCore.INVALID_PDF" },
        "Documento PDF inválido.",
        "Invalid PDF document.",
      ],
      [
        { _tag: "ComposeError", code: "unsupportedImage", reason: "secret path /tmp/x" },
        "O formato da imagem não é suportado.",
        "The image format is not supported.",
      ],
      [
        { _tag: "ParsersError", code: "csv.TOO_MANY_ROWS" },
        "O arquivo CSV tem linhas demais.",
        "The CSV file has too many rows.",
      ],
      [
        { _tag: "ValidationError", code: "documentMismatch" },
        "Os bytes informados não são o documento deste relatório.",
        "The given bytes are not the document of this report.",
      ],
      [new Error("boom"), "Ocorreu um erro inesperado.", "An unexpected error occurred."],
    ] as const;
    for (const [error, ptBr, enUs] of cases) {
      expect(formatSignatureKitError(error)).toBe(ptBr);
      expect(formatSignatureKitError(error, "en-US")).toBe(enUs);
    }
  });
});
