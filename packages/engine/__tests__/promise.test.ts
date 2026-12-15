import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import type { A1SignDocument, PdfSignaturePlacementSpec } from "../dist/rpc.js";
import { toVisible } from "../dist/placement.js";
import { Document, Page, Rubric, SignatureField, Text } from "../dist/compose.js";
import { formatSignatureKitError, isSignatureKitError } from "../dist/errors.js";
import type { SignatureKitEvent } from "../dist/events.js";
import { DocumentHeader } from "../dist/pdf-blocks.js";
import type { H } from "../dist/pdf-ui.js";
import type { StampConfig } from "../dist/stamp.js";
import {
  createComposeClient,
  createParsersClient,
  isSignatureKitError as promiseIsSignatureKitError,
  markdownNodesPromise,
  renderViewPromise,
} from "../dist/promise.js";
import {
  composePdfNode,
  createParsersNode,
  extractTextNode,
  loadPdfCoreNode,
  markdownToPdfNode,
  nodeEngineLayer,
  nodeParsersLayer,
  parseA1Node,
  readA1Node,
  withA1Node,
  renderPdfViewNode,
  signDetachedCmsNode,
  signPdfNode,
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
    const text = await parsers.writeCsv(
      [
        ["Nome", "Preço"],
        ["Ana", "1,50"],
      ],
      {
        format: "excelBr",
        output: "text",
      },
    );
    expect(text).toBe('\uFEFFNome;Preço\r\nAna;"1,50"');
    const parsed = await parsers.parseCsv(text, { hasHeader: true });
    expect(parsed).toMatchObject({ headers: ["Nome", "Preço"], rows: [["Ana", "1,50"]] });
    expect((await parsers.parseCsv("x,y\n1,2")).rows).toEqual([["1", "2"]]);
    const archive = await parsers.zipCreate([
      { name: "texto.txt", data: "conteúdo" },
      { name: "blob.json", data: new Blob(['{"ok":true}'], { type: "application/json" }) },
      { name: "bytes.bin", data: new Uint8Array([7]) },
    ]);
    expect(new TextDecoder().decode(await parsers.zipReadEntry(archive, "blob.json"))).toBe(
      '{"ok":true}',
    );
    expect(new TextDecoder().decode(await parsers.zipReadEntry(archive, "texto.txt"))).toBe(
      "conteúdo",
    );
    await using node = await createParsersNode();
    const prose = "Prezado senhor, conforme edital, anexo 1.\nInformamos, portanto, o seguinte.\n";
    expect((await node.extractText(new TextEncoder().encode(prose))).format).toBe("txt");
  });

  it("parses, signs and verifies A1 detached CMS and formats rejections", async () => {
    const pfx = await fixture("tooling/testing/fixtures/validation/signer.p12");
    const root = await fixture("tooling/testing/fixtures/validation/ca.der");
    const certificate = await parseA1Node({ pfx, password: "changeit" });
    expect(certificate.profile.subjectName.length).toBeGreaterThan(0);
    expect(certificate.profile.serialNumber).toMatch(/^[0-9a-f]+$/i);
    const unsigned = await composePdfNode(Document(Page([Text("Contrato para assinatura")])));
    const events: SignatureKitEvent[] = [];
    const signed = await signPdfNode(
      {
        pdf: unsigned,
        pfx,
        password: "changeit",
        field: { kind: "create", name: "sig-node", page: 0, rect: [48, 48, 288, 128] },
        stamp: "classic",
        policy: "cades",
      },
      { onEvent: (event) => events.push(event) },
    );
    expect(header(signed.pdf)).toBe("%PDF-");
    expect(signed.receipt.fieldName).toBe("sig-node");
    expect(signed.receipt.certificateFingerprint).toBe(certificate.profile.fingerprintSha256);
    const core = await loadPdfCoreNode();
    expect((await core.signatures(signed.pdf, "verification")).dictionaries).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events[0]).toMatchObject({
      type: "pdf.signed",
      format: "pades",
      policy: "cades",
      appearanceKind: "stamp",
      stampPreset: "classic",
    });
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

  it("refuses a main stamp without the holder name before signing", async () => {
    const pfx = await fixture("tooling/testing/fixtures/validation/signer.p12");
    const pdf = await composePdfNode(
      Document(Page([SignatureField("signature-ana", { width: 208, height: 74 })])),
    );
    const input = { pdf, pfx, password: "changeit", signatoryId: "ana" };
    for (const config of [
      { layout: "horizontal", fields: ["document", "time"] },
      { layout: "rubric", fields: ["name", "time"] },
    ] satisfies ReadonlyArray<StampConfig>) {
      const rejected = await signPdfNode({
        ...input,
        appearance: { kind: "stampConfig", config },
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(rejected).toMatchObject({ _tag: "LocalError", code: "stampNameMissing" });
      expect(formatSignatureKitError(rejected)).toBe(
        "Inclua o nome do titular no selo da assinatura.",
      );
    }
    const signed = await signPdfNode({
      ...input,
      appearance: { kind: "stampConfig", config: { layout: "horizontal", fields: ["name"] } },
    });
    expect(signed.receipt.fieldName).toBe("signature-ana");
  });

  it("signs with configured rubrics independently of the signature appearance", async () => {
    const pfx = await fixture("tooling/testing/fixtures/validation/signer.p12");
    const pdf = await composePdfNode(
      Document(
        Page([Text("First"), Rubric("rubric-ana", { width: 46 })]),
        Page([Text("Second"), Rubric("rubric-ana", { width: 64, height: 32 })]),
        Page([SignatureField("signature-ana", { width: 208, height: 74 })]),
      ),
    );
    const input = { pdf, pfx, password: "changeit", signatoryId: "ana" };
    const signed = await signPdfNode({ ...input, rubricConfig: "compact" });
    const core = await loadPdfCoreNode();
    const fields = await core.signatureFields(signed.pdf);
    expect(fields.rubrics).toMatchObject([
      { name: "rubric-ana", stamped: true, widgets: [{ page: 0 }, { page: 1 }] },
    ]);
    expect(fields.rubrics[0]?.revisionEnd).toBe(fields.fields[0]?.signature?.revisionEnd);
    await expect(
      signPdfNode({
        ...input,
        rubric: { kind: "rubricConfig", name: "rubric-missing", config: "classic" },
      }),
    ).rejects.toMatchObject({ code: "fieldNotFound" });
  });

  it("reads flat A1 details and releases the signer after successful and failed callbacks", async () => {
    const input = {
      pfx: await fixture("tooling/testing/fixtures/cosign/ecpf.p12"),
      password: "changeit",
      validateValidity: true,
    };
    const {
      profile: { brazilian, ...profile },
    } = await parseA1Node(input);
    const details = await readA1Node(input);
    expect(details).toEqual({ ...profile, ...brazilian });
    expect(details.cpf).toBeTruthy();
    const pdf = await composePdfNode(Document(Page([Text("Contract")])));
    const field = {
      kind: "visibleRect",
      pageIndex: 0,
      x: 22,
      y: 96,
      width: 208,
      height: 74,
    } satisfies PdfSignaturePlacementSpec;
    const [first, second] = await Promise.all(
      [input, { ...input, pfx: await fixture("tooling/testing/fixtures/cosign/ecnpj.p12") }].map(
        (credentials) =>
          withA1Node(credentials, async (signer) => {
            const identity = await signer.details();
            expect(identity).toMatchObject(signer.profile);
            const results = await Promise.all(
              ["one", "two"].map((name) =>
                signer.signPdf({ pdf, field: { ...field, name }, stamp: "classic" }),
              ),
            );
            expect(results.map(({ receipt }) => receipt.fieldName)).toEqual(["one", "two"]);
            for (const result of results) {
              expect(header(result.pdf)).toBe("%PDF-");
              expect(result.receipt.certificateFingerprint).toBe(identity.fingerprintSha256);
            }
            return { identity, signer };
          }),
      ),
    );
    expect(first?.identity).toEqual(details);
    expect(second?.identity.cnpj).toBeTruthy();
    await expect(second?.signer.details()).rejects.toMatchObject({ code: "staleGeneration" });
    const escaped = Promise.withResolvers<() => Promise<unknown>>();
    await expect(
      withA1Node(input, async (signer) => {
        escaped.resolve(signer.details);
        return signer.signPdf({ pdf, field: { kind: "existing", name: "missing" } });
      }),
    ).rejects.toMatchObject({ code: "fieldNotFound" });
    await expect((await escaped.promise)()).rejects.toMatchObject({ code: "staleGeneration" });
    await expect(
      withA1Node(input, async () => Promise.reject(new Error("callback failed"))),
    ).rejects.toThrow("callback failed");
    await expect(withA1Node(input, (signer) => signer.details())).resolves.toEqual(details);
  });

  it("distinguishes disabled, automatic and explicitly associated rubrics in unified declarations", async () => {
    const pdf = await composePdfNode(
      Document(
        Page([Rubric("rubric-declaracao"), Rubric("rubric-declaracao_1")]),
        Page([SignatureField("signature-declaracao_1", { width: 208, height: 74 })]),
      ),
    );
    const core = await loadPdfCoreNode();
    await withA1Node(
      { pfx: await fixture("tooling/testing/fixtures/cosign/ecpf.p12"), password: "changeit" },
      async (signer) => {
        const input = {
          pdf,
          signatoryId: "declaracao_1",
          appearance: { kind: "stampConfig", config: "classic" },
        } satisfies A1SignDocument;
        const stamped = async (rubric: A1SignDocument["rubric"]) => {
          const signed = await signer.signPdf({ ...input, rubric });
          const fields = await core.signatureFields(signed.pdf);
          return fields.rubrics.filter((zone) => zone.stamped).map((zone) => zone.name);
        };
        expect(await stamped(false)).toEqual([]);
        expect(await stamped("auto")).toEqual(["rubric-declaracao_1"]);
        expect(await stamped(undefined)).toEqual(["rubric-declaracao_1"]);
        expect(
          await stamped({ kind: "rubricConfig", config: "compact", name: "rubric-declaracao" }),
        ).toEqual(["rubric-declaracao"]);
      },
    );
  });

  it("selects visible fields, avoids signed rectangles and names, and clamps rotated coordinates", async () => {
    const core = await loadPdfCoreNode();
    const pdf = await composePdfNode(
      Document(
        Page([Text("Cover")]),
        Page([SignatureField("approval-1", { width: 208, height: 74 })]),
      ),
    );
    const rotated = await fixture("crates/pdf/tests/fixtures/pdf/rotated-cropped.pdf");
    await withA1Node(
      { pfx: await fixture("tooling/testing/fixtures/cosign/ecpf.p12"), password: "changeit" },
      async (signer) => {
        const field = {
          kind: "auto",
          namePrefix: "approval-",
          fallback: {
            kind: "lastPage",
            position: "topLeft",
            margin: 18,
            size: { width: 208, height: 74 },
          },
        } satisfies PdfSignaturePlacementSpec;
        const first = await signer.signPdf({ pdf, field, stamp: "classic" });
        expect(first.receipt.fieldName).toBe("approval-1");
        const second = await signer.signPdf({ pdf: first.pdf, field, stamp: "classic" });
        expect(second.receipt.fieldName).toBe("approval-2");
        const { fields } = await core.signatureFields(second.pdf);
        const widget = fields.find(({ name }) => name === "approval-2")?.widgets[0];
        expect(widget?.page).toBe(1);
        const page = (await core.inspect(second.pdf, { text: false, links: false })).pages[1];
        if (page === undefined || widget?.rect === undefined)
          return expect.fail("Missing fallback widget");
        expect(toVisible({ ...page, pageIndex: 1 }, widget.rect)[0]).toBeGreaterThan(226);
        const rect = {
          kind: "visibleRect",
          pageIndex: 1,
          x: -15,
          y: 30,
          width: 120,
          height: 44,
        } satisfies PdfSignaturePlacementSpec;
        await expect(signer.signPdf({ pdf: rotated, field: rect })).rejects.toMatchObject({
          code: "placementRectOutsidePage",
        });
        const signed = await signer.signPdf({
          pdf: rotated,
          field: { ...rect, clamp: true },
          appearance: { kind: "visible" },
        });
        const target = (await core.inspect(rotated, { text: false, links: false })).pages[1];
        const box = (await core.signatureFields(signed.pdf)).fields[0]?.widgets[0]?.rect;
        if (target === undefined || box === undefined) return expect.fail("Missing rotated widget");
        expect(toVisible({ ...target, pageIndex: 1 }, box)).toEqual([0, 30, 120, 74]);
      },
    );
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

  it("emits closed, PII-free events from the Promise helpers", async () => {
    const events: SignatureKitEvent[] = [];
    const telemetry = { onEvent: (event: SignatureKitEvent) => events.push(event) };
    const pdf = await composePdfNode(Document(Page([Text("Proposta de Maria")])), {}, telemetry);
    await markdownToPdfNode("# Ata", { compose: { conformance: "pdfa-3b" } }, telemetry);
    const extracted = await extractTextNode(pdf, {}, telemetry);
    expect(extracted.text).toContain("Maria");
    await using parsers = await createParsersClient(nodeParsersLayer, telemetry);
    await parsers.parseCsv(new TextEncoder().encode('a,"b'), { hasHeader: false });
    await parsers.parseRtf(new TextEncoder().encode("not rtf")).catch(() => undefined);
    const pfx = await fixture("tooling/testing/fixtures/validation/signer.p12");
    await parseA1Node({ pfx, password: "changeit" }, telemetry);
    await parseA1Node({ pfx, password: "errada" }, telemetry).catch(() => undefined);
    const content = new TextEncoder().encode("contrato sigiloso");
    const cms = await signDetachedCmsNode({ pfx, password: "changeit", content }, telemetry);
    await verifyDetachedCmsNode(content, cms, {}, telemetry);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events.map(({ type }) => type)).toEqual([
      "pdf.composed",
      "pdf.composed",
      "parser.parsed",
      "parser.parsed",
      "parser.failed",
      "a1.opened",
      "a1.failed",
      "pdf.signed",
      "pdf.validated",
    ]);
    expect(events[1]).toMatchObject({ format: "markdown", conformance: "pdfa-3b" });
    expect(events[2]).toMatchObject({ format: "pdf", pageBucket: "1", byteBucket: "<100KB" });
    expect(events[3]).toMatchObject({ format: "csv", diagnosticCodes: ["unterminatedQuote"] });
    expect(events[5]).toMatchObject({ holderKind: expect.any(String) });
    expect(events[6]).toMatchObject({ code: "wrongPassword" });
    expect(events[7]).toMatchObject({ format: "cades", policy: "cades" });
    for (const event of events) {
      expect(event).toMatchObject({ schemaVersion: 1, engineVersion: expect.any(String) });
      expect(event.durationMs).toBeGreaterThanOrEqual(0);
      const serialized = JSON.stringify(event);
      for (const secret of ["Maria", "changeit", "errada", "contrato", "Proposta", "signer"])
        expect(serialized).not.toContain(secret);
    }
    expect(new Set(events.map(({ operationId }) => operationId)).size).toBe(events.length);
  });

  it("exposes primary subpaths, plain-string decryption and an error guard", async () => {
    const core = await loadPdfCoreNode();
    const pdf = await composePdfNode(Document(Page([Text("Aberto")])));
    expect(header(await core.decryptPdf(pdf, ""))).toBe("%PDF-");
    const rejected = await core.decryptPdf(new Uint8Array([1, 2, 3]), "").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isSignatureKitError(rejected)).toBe(true);
    expect(promiseIsSignatureKitError(rejected)).toBe(true);
    expect(isSignatureKitError(new Error("boom"))).toBe(false);
    const manifest = await Schema.decodeUnknownPromise(
      Schema.fromJsonString(
        Schema.Struct({ exports: Schema.Record(Schema.String, Schema.Unknown) }),
      ),
    )(new TextDecoder().decode(await fixture("packages/engine/package.json")));
    expect(manifest.exports["./node"]).toEqual(manifest.exports["./wasm/node"]);
    expect(manifest.exports["./parsers"]).toEqual(manifest.exports["./wasm/parsers"]);
    expect(manifest.exports["./events"]).toEqual({
      types: "./dist/events.d.ts",
      import: "./dist/events.js",
    });
  });
});
