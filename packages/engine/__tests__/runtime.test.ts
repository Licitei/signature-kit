import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { A1Signer, A1SignDocument, PdfSignaturePlacementSpec } from "../dist/rpc.js";
import { signingOptions } from "../dist/rpc.js";
import { toVisible } from "../dist/placement.js";
import { composeDocument, Document, Page, Rubric, SignatureField, Text } from "../dist/compose.js";
import { formatSignatureKitError, isSignatureKitError } from "../dist/errors.js";
import type { SignatureKitEvent } from "../dist/events.js";
import { DocumentHeader } from "../dist/pdf-blocks.js";
import type { H } from "../dist/pdf-ui.js";
import { stampConfig } from "../dist/stamp.js";
import type { StampConfig } from "../dist/stamp.js";
import {
  Schema,
  Effect,
  ManagedRuntime,
  Layer,
  Redacted,
  Deferred,
  Fiber,
  Exit,
  Scope,
  Stream,
} from "effect";
import { nodePdfSigningLayer, nodeParsersLayer } from "../dist/wasm/node.js";
import { PdfCore } from "../dist/wasm/pdf-core.js";
import { Parsers } from "../dist/wasm/parsers.js";
import { eventsLayer, SignatureKitEvents } from "../dist/events.js";
import { withA1 } from "../dist/pdf-signatures.js";
import { readA1Certificate, openA1RawSigner, a1Details } from "../dist/a1-raw.js";
import { signDetachedCms, verifyDetachedCms } from "../dist/cades.js";
import { markdownToPdf, markdownNodes } from "../dist/markdown.js";
import { renderView, composeView, staticPdf } from "../dist/pdf-ui.js";
import { extractText, extractTextWithPdf } from "../dist/extract-text.js";
import { PdfEngine, Documents } from "../dist/engine.js";

const credentials = (pfx: Uint8Array<ArrayBuffer>) => ({
  pfx: Redacted.make(pfx),
  password: Redacted.make("changeit"),
  validateValidity: true,
});
const observed = (events: SignatureKitEvent[]) =>
  nodePdfSigningLayer().pipe(
    Layer.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const stream = yield* Scope.provide(
            SignatureKitEvents.use(({ subscribe }) => subscribe),
            scope,
          );
          yield* Stream.runForEach(stream, (event) => Effect.sync(() => events.push(event))).pipe(
            Effect.ensuring(Scope.close(scope, Exit.void)),
            Effect.forkDetach,
          );
        }),
      ),
    ),
    Layer.provideMerge(eventsLayer({ sampleRate: 1 })),
  );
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

describe("Managed Node runtime", () => {
  it("composes documents, static views and Markdown in Node", async () => {
    await using runtime = ManagedRuntime.make(nodePdfSigningLayer());
    const pdf = await runtime.runPromise(
      composeDocument(Document(Page([Text("Proposta comercial")]))),
    );
    expect(header(pdf)).toBe("%PDF-");
    expect(header(await runtime.runPromise(composeView(staticPdf(view), {})))).toBe("%PDF-");
    const markdown = await runtime.runPromise(
      markdownToPdf(
        "# Edital\n\nDesconto de R$-100,00 e $\\sum_{i=1}^n v_i$.\n\n![logo](missing.png)\n\n```mermaid\npie\n```",
        { onMissingImage: "alt", onInvalidDiagram: "codeBlock", page: { size: "A4", margins: 40 } },
      ),
    );
    expect(header(markdown)).toBe("%PDF-");
    const text = await runtime.runPromise(extractTextWithPdf(markdown));
    expect(text.format).toBe("pdf");
    expect(text.text).toContain("R$-100,00");
    expect(text.text).toContain("∑");
    const document = await runtime.runPromise(renderView(view));
    expect(document.pages).toHaveLength(1);
    expect((await runtime.runPromise(markdownNodes("Texto $x^2$"))).length).toBe(1);
  });

  it("keeps the source revision and scopes all fitted parts", async () => {
    await using runtime = ManagedRuntime.make(nodePdfSigningLayer());
    await runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* PdfEngine;
          const docs = yield* Documents;
          const bytes = yield* composeDocument(
            Document(Page([Text("First")]), Page([Text("Last")])),
          );
          const source = yield* Effect.acquireRelease(docs.open(bytes), ({ handle }) =>
            docs.release(handle).pipe(Effect.orDie),
          );
          for (const split of [false, true]) {
            const result = yield* Effect.scoped(engine.fitPdf(source, { maxBytes: 100, split }));
            expect(result.achieved).toBe(false);
            expect(result.parts).toHaveLength(split ? 2 : 1);
            for (const part of result.parts) {
              expect(part.overBudget).toBe(true);
              expect(part.revision.byteLength).toBeGreaterThan(100);
              expect(yield* Effect.flip(docs.export(part.revision.handle))).toMatchObject({
                code: "unknownHandle",
              });
            }
          }
          expect(yield* docs.export(source.handle)).toEqual(bytes);
        }),
      ),
    );
  });

  it("closes an interrupted session and lets a waiting signer acquire the next generation", async () => {
    await using runtime = ManagedRuntime.make(nodePdfSigningLayer());
    const input = credentials(await fixture("tooling/testing/fixtures/cosign/ecpf.p12"));
    await runtime.runPromise(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<A1Signer["details"]>();
        const first = yield* withA1(input, (signer) =>
          Deferred.succeed(entered, signer.details).pipe(Effect.andThen(Effect.never)),
        ).pipe(Effect.forkChild);
        const details = yield* Deferred.await(entered);
        const next = yield* withA1(input, (signer) => signer.details()).pipe(Effect.forkChild);
        yield* Fiber.interrupt(first);
        expect(yield* Effect.flip(details())).toMatchObject({ code: "staleGeneration" });
        expect((yield* Fiber.join(next)).cpf).toBeTruthy();
      }),
    );
  });

  it("owns compose and parser clients with explicit layers", async () => {
    await using runtime = ManagedRuntime.make(nodePdfSigningLayer());

    expect(header(await runtime.runPromise(markdownToPdf("Olá")))).toBe("%PDF-");
    await using parserRuntime = ManagedRuntime.make(nodeParsersLayer);
    const parsers = await parserRuntime.runPromise(Effect.service(Parsers));
    const csv = await parserRuntime.runPromise(
      parsers.writeCsv([["a", "b"]], { format: "rfc4180" }),
    );
    expect(
      (await parserRuntime.runPromise(parsers.parseCsv(csv, { hasHeader: false }))).rows,
    ).toEqual([["a", "b"]]);
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      await parserRuntime.runPromise(
        parsers.writeCsv(
          [
            ["Nome", "Preço"],
            ["Ana", "1,50"],
          ],
          {
            format: "excelBr",
          },
        ),
      ),
    );
    expect(text).toBe('\uFEFFNome;Preço\r\nAna;"1,50"');
    const parsed = await parserRuntime.runPromise(
      parsers.parseCsv(new TextEncoder().encode(text), { hasHeader: true }),
    );
    expect(parsed).toMatchObject({ headers: ["Nome", "Preço"], rows: [["Ana", "1,50"]] });
    expect(
      (await parserRuntime.runPromise(parsers.parseCsv(new TextEncoder().encode("x,y\n1,2")))).rows,
    ).toEqual([["1", "2"]]);
    const archive = await parserRuntime.runPromise(
      parsers.zipCreate([
        { name: "texto.txt", data: "conteúdo" },
        {
          name: "blob.json",
          data: new Uint8Array(
            await new Blob(['{"ok":true}'], { type: "application/json" }).arrayBuffer(),
          ),
        },
        { name: "bytes.bin", data: new Uint8Array([7]) },
      ]),
    );
    expect(
      new TextDecoder().decode(
        await parserRuntime.runPromise(parsers.zipReadEntry(archive, "blob.json")),
      ),
    ).toBe('{"ok":true}');
    expect(
      new TextDecoder().decode(
        await parserRuntime.runPromise(parsers.zipReadEntry(archive, "texto.txt")),
      ),
    ).toBe("conteúdo");

    const prose = "Prezado senhor, conforme edital, anexo 1.\nInformamos, portanto, o seguinte.\n";
    expect((await runtime.runPromise(extractText(new TextEncoder().encode(prose)))).format).toBe(
      "txt",
    );
  });

  it("parses, signs and verifies A1 detached CMS and formats rejections", async () => {
    await using runtime = ManagedRuntime.make(nodePdfSigningLayer());
    const pfx = await fixture("tooling/testing/fixtures/validation/signer.p12");
    const root = await fixture("tooling/testing/fixtures/validation/ca.der");
    const certificate = await runtime.runPromise(
      readA1Certificate({ pfx, password: Redacted.make("changeit") }),
    );
    expect(certificate.profile.subjectName.length).toBeGreaterThan(0);
    expect(certificate.profile.serialNumber).toMatch(/^[0-9a-f]+$/i);
    const unsigned = await runtime.runPromise(
      composeDocument(Document(Page([Text("Contrato para assinatura")]))),
    );
    const events: SignatureKitEvent[] = [];
    await using signing = ManagedRuntime.make(observed(events));
    const [signed] = await signing.runPromise(
      withA1(credentials(pfx), (signer) =>
        Effect.forEach([stampConfig("classic"), stampConfig("seal", { qr: false })], (stamp) =>
          signer.signPdf({
            pdf: unsigned,
            field: { kind: "create", name: "sig-node", page: 0, rect: [48, 48, 288, 128] },
            stamp,
            policy: "cades",
          }),
        ),
      ),
    );
    if (signed === undefined) throw new Error("missing signed PDF");
    expect(header(signed.pdf)).toBe("%PDF-");
    expect(signed.receipt.fieldName).toBe("sig-node");
    expect(signed.receipt.certificateFingerprint).toBe(certificate.profile.fingerprintSha256);
    const core = await runtime.runPromise(Effect.service(PdfCore));
    expect(
      (await runtime.runPromise(core.signatures(signed.pdf, "verification"))).dictionaries,
    ).toHaveLength(1);
    await vi.waitFor(() =>
      expect(events.filter((event) => event.type === "pdf.signed")).toHaveLength(2),
    );
    expect(events.find((event) => event.type === "pdf.signed")).toMatchObject({
      type: "pdf.signed",
      format: "pades",
      policy: "cades",
      appearanceKind: "stamp",
      stampPreset: "classic",
    });
    expect(
      events.flatMap((event) => (event.type === "pdf.signed" ? [event.stampPreset] : [])),
    ).toEqual(["classic", "seal"]);
    const content = new TextEncoder().encode("contrato");
    const signer = await runtime.runPromise(
      openA1RawSigner({ pfx, password: Redacted.make("changeit") }),
    );
    const cms = await runtime.runPromise(signDetachedCms(content, { signer, policy: "AD-RB" }));
    expect(
      await runtime.runPromise(verifyDetachedCms(content, cms, { trustedRoots: [root] })),
    ).toMatchObject({
      valid: true,
      integrity: "valid",
    });
    const rejected = await runtime
      .runPromise(readA1Certificate({ pfx, password: Redacted.make("errada") }))
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(rejected).toMatchObject({ _tag: "LocalError", code: "wrongPassword" });
    expect(formatSignatureKitError(rejected)).toBe("Senha do certificado incorreta.");
    expect(formatSignatureKitError(rejected, "en-US")).toBe("The PKCS#12 password is incorrect.");
  });

  it("refuses a main stamp without the holder name before signing", async () => {
    await using runtime = ManagedRuntime.make(nodePdfSigningLayer());
    const pfx = await fixture("tooling/testing/fixtures/validation/signer.p12");
    const pdf = await runtime.runPromise(
      composeDocument(
        Document(Page([SignatureField("signature-ana", { width: 208, height: 74 })])),
      ),
    );
    const input = { pdf, signatoryId: "ana" };
    for (const config of [
      { layout: "horizontal", fields: ["document", "time"] },
      { layout: "rubric", fields: ["name", "time"] },
    ] satisfies ReadonlyArray<StampConfig>) {
      const rejected = await runtime
        .runPromise(
          withA1(credentials(pfx), (signer) =>
            signer.signPdf({
              ...input,
              appearance: { kind: "stampConfig", config },
            }),
          ),
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(rejected).toMatchObject({ _tag: "LocalError", code: "stampNameMissing" });
      expect(formatSignatureKitError(rejected)).toBe(
        "Inclua o nome do titular no selo da assinatura.",
      );
    }
    const signed = await runtime.runPromise(
      withA1(credentials(pfx), (signer) =>
        signer.signPdf({
          ...input,
          appearance: { kind: "stampConfig", config: { layout: "horizontal", fields: ["name"] } },
        }),
      ),
    );
    expect(signed.receipt.fieldName).toBe("signature-ana");
  });

  it("signs with configured rubrics independently of the signature appearance", async () => {
    await using runtime = ManagedRuntime.make(nodePdfSigningLayer());
    const pfx = await fixture("tooling/testing/fixtures/validation/signer.p12");
    const pdf = await runtime.runPromise(
      composeDocument(
        Document(
          Page([Text("First"), Rubric("rubric-ana", { width: 46 })]),
          Page([Text("Second"), Rubric("rubric-ana", { width: 64, height: 32 })]),
          Page([SignatureField("signature-ana", { width: 208, height: 74 })]),
        ),
      ),
    );
    const input = { pdf, signatoryId: "ana" };
    const signed = await runtime.runPromise(
      withA1(credentials(pfx), (signer) => signer.signPdf({ ...input, rubricConfig: "compact" })),
    );
    const core = await runtime.runPromise(Effect.service(PdfCore));
    const fields = await runtime.runPromise(core.signatureFields(signed.pdf));
    expect(fields.rubrics).toMatchObject([
      { name: "rubric-ana", stamped: true, widgets: [{ page: 0 }, { page: 1 }] },
    ]);
    expect(fields.rubrics[0]?.revisionEnd).toBe(fields.fields[0]?.signature?.revisionEnd);
    await expect(
      runtime.runPromise(
        withA1(credentials(pfx), (signer) =>
          signer.signPdf({
            ...input,
            rubric: { kind: "rubricConfig", name: "rubric-missing", config: "classic" },
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "fieldNotFound" });
  });

  it("reads flat A1 details and releases the signer after successful and failed callbacks", async () => {
    await using runtime = ManagedRuntime.make(nodePdfSigningLayer());
    const input = credentials(await fixture("tooling/testing/fixtures/cosign/ecpf.p12"));
    const {
      profile: { brazilian, ...profile },
    } = await runtime.runPromise(
      readA1Certificate({
        pfx: Redacted.value(input.pfx),
        password: input.password,
        validateValidity: true,
      }),
    );
    const details = a1Details(
      (
        await runtime.runPromise(
          readA1Certificate({ pfx: Redacted.value(input.pfx), password: input.password }),
        )
      ).profile,
    );
    expect(details).toEqual({ ...profile, ...brazilian });
    expect(details.cpf).toBeTruthy();
    const pdf = await runtime.runPromise(composeDocument(Document(Page([Text("Contract")]))));
    const field = {
      kind: "visibleRect",
      pageIndex: 0,
      x: 22,
      y: 96,
      width: 208,
      height: 74,
    } satisfies PdfSignaturePlacementSpec;
    const [first, second] = await Promise.all(
      [input, credentials(await fixture("tooling/testing/fixtures/cosign/ecnpj.p12"))].map(
        (credentials) =>
          runtime.runPromise(
            withA1(credentials, (signer) =>
              Effect.gen(function* () {
                const identity = yield* signer.details();
                expect(identity).toMatchObject(signer.profile);
                const results = yield* Effect.forEach(
                  ["one", "two"],
                  (name) => signer.signPdf({ pdf, field: { ...field, name }, stamp: "classic" }),
                  { concurrency: "unbounded" },
                );
                expect(results.map(({ receipt }) => receipt.fieldName)).toEqual(["one", "two"]);
                for (const result of results) {
                  expect(header(result.pdf)).toBe("%PDF-");
                  expect(result.receipt.certificateFingerprint).toBe(identity.fingerprintSha256);
                }
                return { identity, signer };
              }),
            ),
          ),
      ),
    );
    expect(first?.identity).toEqual(details);
    expect(second?.identity.cnpj).toBeTruthy();
    if (second === undefined) return expect.fail("Missing second signer");
    await expect(runtime.runPromise(second.signer.details())).rejects.toMatchObject({
      code: "staleGeneration",
    });
    const escaped = Promise.withResolvers<A1Signer["details"]>();
    await expect(
      runtime.runPromise(
        withA1(input, (signer) => {
          escaped.resolve(signer.details);
          return signer.signPdf({ pdf, field: { kind: "existing", name: "missing" } });
        }),
      ),
    ).rejects.toMatchObject({ code: "fieldNotFound" });
    await expect(runtime.runPromise((await escaped.promise)())).rejects.toMatchObject({
      code: "staleGeneration",
    });
    await expect(
      runtime.runPromise(withA1(input, () => Effect.die(new Error("callback failed")))),
    ).rejects.toThrow("callback failed");
    await expect(runtime.runPromise(withA1(input, (signer) => signer.details()))).resolves.toEqual(
      details,
    );
  });

  it("distinguishes disabled, automatic and explicitly associated rubrics in unified declarations", async () => {
    await using runtime = ManagedRuntime.make(nodePdfSigningLayer());
    const pdf = await runtime.runPromise(
      composeDocument(
        Document(
          Page([Rubric("rubric-declaracao"), Rubric("rubric-declaracao_1")]),
          Page([SignatureField("signature-declaracao_1", { width: 208, height: 74 })]),
        ),
      ),
    );
    const core = await runtime.runPromise(Effect.service(PdfCore));
    await runtime.runPromise(
      withA1(credentials(await fixture("tooling/testing/fixtures/cosign/ecpf.p12")), (signer) =>
        Effect.gen(function* () {
          const input = {
            pdf,
            signatoryId: "declaracao_1",
            appearance: { kind: "stampConfig", config: "classic" },
          } satisfies A1SignDocument;
          const stamped = Effect.fn(function* (rubric: A1SignDocument["rubric"]) {
            const signed = yield* signer.signPdf({ ...input, rubric });
            const fields = yield* core.signatureFields(signed.pdf);
            return fields.rubrics.filter((zone) => zone.stamped).map((zone) => zone.name);
          });
          expect(yield* stamped("required")).toEqual(["rubric-declaracao_1"]);
          expect(yield* stamped(false)).toEqual([]);
          expect(yield* stamped("auto")).toEqual(["rubric-declaracao_1"]);
          expect(yield* stamped(undefined)).toEqual(["rubric-declaracao_1"]);
          expect(
            yield* stamped({ kind: "rubricConfig", config: "compact", name: "rubric-declaracao" }),
          ).toEqual(["rubric-declaracao"]);
        }),
      ),
    );
  });

  it("selects visible fields, avoids signed rectangles and names, and clamps rotated coordinates", async () => {
    await using runtime = ManagedRuntime.make(nodePdfSigningLayer());
    const core = await runtime.runPromise(Effect.service(PdfCore));
    const pdf = await runtime.runPromise(
      composeDocument(
        Document(
          Page([Text("Cover")]),
          Page([SignatureField("approval-1", { width: 208, height: 74 })]),
        ),
      ),
    );
    const rotated = await fixture("crates/pdf/tests/fixtures/pdf/rotated-cropped.pdf");
    await runtime.runPromise(
      withA1(credentials(await fixture("tooling/testing/fixtures/cosign/ecpf.p12")), (signer) =>
        Effect.gen(function* () {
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
          const direct = yield* signer.signPdf({
            pdf,
            field: { ...field.fallback, name: "Last" },
            stamp: "classic",
          });
          expect(
            (yield* core.signatureFields(direct.pdf)).fields.find((entry) => entry.name === "Last")
              ?.widgets[0]?.page,
          ).toBe(1);
          const created = yield* signer.signPdf({
            pdf,
            field: { ...field, prefer: "never" },
            stamp: "classic",
          });
          expect(created.receipt.fieldName).toBe("approval-2");
          expect(
            yield* Effect.flip(
              signer.signPdf({ pdf, field, stamp: "classic", rubric: "required" }),
            ),
          ).toMatchObject({ code: "fieldNotFound" });
          const first = yield* signer.signPdf({ pdf, field, stamp: "classic" });
          expect(first.receipt.fieldName).toBe("approval-1");
          const second = yield* signer.signPdf({ pdf: first.pdf, field, stamp: "classic" });
          expect(second.receipt.fieldName).toBe("approval-2");
          const { fields } = yield* core.signatureFields(second.pdf);
          const widget = fields.find(({ name }) => name === "approval-2")?.widgets[0];
          expect(widget?.page).toBe(1);
          const page = (yield* core.inspect(second.pdf, { text: false, links: false })).pages[1];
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
          expect(yield* Effect.flip(signer.signPdf({ pdf: rotated, field: rect }))).toMatchObject({
            code: "placementRectOutsidePage",
          });
          const signed = yield* signer.signPdf({
            pdf: rotated,
            field: { ...rect, clamp: true },
            appearance: { kind: "visible" },
          });
          const target = (yield* core.inspect(rotated, { text: false, links: false })).pages[1];
          const box = (yield* core.signatureFields(signed.pdf)).fields[0]?.widgets[0]?.rect;
          if (target === undefined || box === undefined)
            return expect.fail("Missing rotated widget");
          expect(toVisible({ ...target, pageIndex: 1 }, box)).toEqual([0, 30, 120, 74]);
        }),
      ),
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
    ] satisfies ReadonlyArray<readonly [unknown, string, string]>;
    for (const [error, ptBr, enUs] of cases) {
      expect(formatSignatureKitError(error)).toBe(ptBr);
      expect(formatSignatureKitError(error, "en-US")).toBe(enUs);
    }
  });

  it("emits one parser event per text extraction, including nested parsers", async () => {
    const events: SignatureKitEvent[] = [];
    await using runtime = ManagedRuntime.make(observed(events));
    const csv = new TextEncoder().encode("nome,valor\nalfa,1\nbeta,2\ngama,3\n");
    await runtime.runPromise(extractText(csv, { format: "csv" }));
    await runtime.runPromise(extractText(csv));
    await runtime.runPromise(extractTextWithPdf(csv, { format: "csv" }));
    await runtime.runPromise(extractTextWithPdf(csv));
    await Promise.resolve();
    expect(
      events.flatMap((event) =>
        event.type === "parser.parsed" || event.type === "parser.failed"
          ? [[event.type, event.format]]
          : [],
      ),
    ).toEqual([
      ["parser.parsed", "csv"],
      ["parser.parsed", "csv"],
      ["parser.parsed", "csv"],
      ["parser.parsed", "csv"],
    ]);
  });

  it("emits closed, PII-free events through an events layer", async () => {
    const events: SignatureKitEvent[] = [];
    await using runtime = ManagedRuntime.make(observed(events));
    const pdf = await runtime.runPromise(
      composeDocument(Document(Page([Text("Proposta de Maria")])), {}),
    );
    await runtime.runPromise(markdownToPdf("# Ata", { compose: { conformance: "pdfa-3b" } }));
    const extracted = await runtime.runPromise(extractTextWithPdf(pdf, {}));
    expect(extracted.text).toContain("Maria");
    const parsers = await runtime.runPromise(Effect.service(Parsers));
    await runtime.runPromise(
      parsers.parseCsv(new TextEncoder().encode('a,"b'), { hasHeader: false }),
    );
    await runtime.runPromise(Effect.flip(parsers.parseRtf(new TextEncoder().encode("not rtf"))));
    const pfx = await fixture("tooling/testing/fixtures/validation/signer.p12");
    await runtime.runPromise(readA1Certificate({ pfx, password: Redacted.make("changeit") }));
    await runtime.runPromise(
      Effect.flip(readA1Certificate({ pfx, password: Redacted.make("errada") })),
    );
    const content = new TextEncoder().encode("contrato sigiloso");
    const signer = await runtime.runPromise(
      openA1RawSigner({ pfx, password: Redacted.make("changeit") }),
    );
    const cms = await runtime.runPromise(signDetachedCms(content, { signer }));
    await runtime.runPromise(verifyDetachedCms(content, cms, {}));
    await vi.waitFor(() => expect(events).toHaveLength(9));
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

  it("exposes primary subpaths, redacted decryption and an error guard", async () => {
    await using runtime = ManagedRuntime.make(nodePdfSigningLayer());
    const core = await runtime.runPromise(Effect.service(PdfCore));
    const pdf = await runtime.runPromise(composeDocument(Document(Page([Text("Aberto")]))));
    expect(header(await runtime.runPromise(core.decryptPdf(pdf, Redacted.make(""))))).toBe("%PDF-");
    const rejected = await runtime.runPromise(
      Effect.flip(core.decryptPdf(new Uint8Array([1, 2, 3]), Redacted.make(""))),
    );
    expect(isSignatureKitError(rejected)).toBe(true);
    expect(rejected).toMatchObject({ _tag: "PdfCoreError" });
    expect(isSignatureKitError(new Error("boom"))).toBe(false);
    const manifest = await Schema.decodeUnknownPromise(
      Schema.fromJsonString(
        Schema.Struct({ exports: Schema.Record(Schema.String, Schema.Unknown) }),
      ),
    )(new TextDecoder().decode(await fixture("packages/engine/package.json")));
    expect(manifest.exports["./promise"]).toBeUndefined();
    expect(manifest.exports["./wasm/promise"]).toBeUndefined();
    for (const name of ["node", "parsers"]) {
      expect(manifest.exports["./" + name]).toEqual({
        types: "./dist/wasm/" + name + ".d.ts",
        import: "./dist/wasm/" + name + ".js",
      });
      expect(manifest.exports["./wasm/" + name]).toBeUndefined();
    }
    expect(manifest.exports["./pdf-models"]).toBeUndefined();
    expect(manifest.exports["./events"]).toEqual({
      types: "./dist/events.d.ts",
      import: "./dist/events.js",
    });
  });
});

it("passes reason and location to shorthand stamp fields", () => {
  const options = signingOptions(
    { signatoryId: "ana", stamp: "classic", reason: "Approved", location: "Recife" },
    { sessionId: crypto.randomUUID(), generation: 1 },
  );
  expect(options?.appearance).toMatchObject({
    kind: "stampConfig",
    fields: { reason: "Approved", location: "Recife" },
  });
});
