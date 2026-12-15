import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { renderPage } from "./entry.server";
import { prerenderPaths } from "./prerender";
import { llmsTxt } from "./agents";
import { pdfCoreDescription, pdfCorePath } from "./pdf-core-page";
import { toolPages } from "./tool-pages";

const assets = { scripts: [], styles: [], modulePreloads: [] };
const render = (path: string) => Effect.runPromise(renderPage(path, assets));
const structuredData = (html: string): unknown => {
  const match = /<script type="application\/ld\+json">([^<]+)<\/script>/.exec(html);
  if (match?.[1] === undefined) return expect.fail("Missing JSON-LD");
  return JSON.parse(match[1]);
};

describe("tool pages", () => {
  it("prerenders every tool page with metadata, steps, FAQ and structured data", async () => {
    expect(toolPages.map((page) => page.path)).toEqual([
      "assine-documentos-gratis",
      "assinar-pdf-em-lote",
      "rubricar-pdf",
      "verificar-assinatura-pdf",
      "ler-certificado-pfx",
      "comprimir-pdf",
      "dividir-pdf",
      "juntar-pdf",
      "organizar-pdf",
      "pdf-para-markdown",
      "papel-timbrado",
      "selo-de-assinatura",
      "pdf-para-jpg",
    ]);
    expect(new Set(toolPages.map((page) => page.path)).size).toBe(toolPages.length);
    expect(new Set(toolPages.map((page) => page.title)).size).toBe(toolPages.length);
    expect(new Set(toolPages.map((page) => page.description)).size).toBe(toolPages.length);
    const paths = prerenderPaths();
    for (const page of toolPages) {
      const path = `/${page.path}`;
      expect(paths).toContain(path);
      expect(page.description.length).toBeLessThanOrEqual(155);
      expect(`${page.title} | SignatureKit`.length).toBeLessThanOrEqual(70);
      const html = await render(path);
      expect(html).toContain(`<title data-eui>${page.title} | SignatureKit</title>`);
      expect(html).toContain(`href="https://signaturekit.dev${path}"`);
      expect(html).toContain(`name="description" content="${page.description}"`);
      expect(html).toContain(`property="og:image" content="https://signaturekit.dev${path}.webp"`);
      expect(html.match(/<h1/g)).toHaveLength(1);
      expect(html).toContain(page.heading);
      for (const step of page.steps) expect(html).toContain(step.title);
      for (const item of page.faqs) expect(html).toContain(item.question);
      for (const link of page.related) expect(html).toContain(`href="${link.href}"`);
      expect(structuredData(html)).toMatchObject({
        "@graph": [
          { "@type": "SoftwareApplication", url: `https://signaturekit.dev${path}` },
          { "@type": "HowTo", step: page.steps.map((step) => ({ name: step.title })) },
          { "@type": "FAQPage", mainEntity: page.faqs.map((item) => ({ name: item.question })) },
        ],
      });
    }
  }, 120_000);

  it("links related articles and tools that exist", () => {
    const paths = prerenderPaths();
    const internal = new Set(
      toolPages.flatMap((page) => [
        page.aside.link.href,
        page.faqLink.href,
        ...page.related.map((link) => link.href),
      ]),
    );
    for (const href of internal) {
      if (!href.startsWith("/")) continue;
      expect(paths, href).toContain(href);
    }
  });

  it("renders each tool widget and keeps honest limits in the copy", async () => {
    const verify = await render("/verificar-assinatura-pdf");
    expect(verify).toContain('data-tool="verify"');
    expect(verify).toContain("https://validar.iti.gov.br");
    expect(verify).toContain("precisa de um servidor ou proxy");
    const certificate = await render("/ler-certificado-pfx");
    expect(certificate).toContain('data-tool="certificate"');
    expect(certificate).toContain('id="tool-certificate-password"');
    expect(certificate).toMatch(
      /aria-pressed="false"[^>]*data-password-toggle|data-password-toggle[^>]*aria-pressed="false"/,
    );
    expect(certificate).toContain("Mostrar senha");
    const widgets = [
      ["/comprimir-pdf", "compress", "tool-compress-pdf"],
      ["/dividir-pdf", "split", "tool-split-pdf"],
      ["/juntar-pdf", "merge", "tool-merge-pdf"],
      ["/organizar-pdf", "organize", "tool-organize-pdf"],
      ["/pdf-para-markdown", "markdown", "tool-markdown-pdf"],
      ["/papel-timbrado", "letterhead", "tool-letterhead-design"],
      ["/selo-de-assinatura", "badge", "tool-badge-variant"],
      ["/pdf-para-jpg", "jpg", "tool-images-pdf"],
    ];
    for (const [path, tool, control] of widgets) {
      const html = await render(path);
      expect(html, path).toContain(`data-tool="${tool}"`);
      expect(html, path).toContain(`id="${control}"`);
    }
    const letterhead = await render("/papel-timbrado");
    expect(letterhead).toContain('id="tool-letterhead-photo"');
    expect(letterhead).toContain('accept="image/jpeg,image/png,image/webp"');
    expect(letterhead).toContain("A foto fica no seu navegador.");
    expect(letterhead).toContain("Usar foto de exemplo");
    expect(letterhead).not.toContain("data-photo-focus");
    const badge = await render("/selo-de-assinatura");
    expect(badge).toContain("prévia visual, sem assinatura");
    for (const path of ["/comprimir-pdf", "/dividir-pdf", "/organizar-pdf"])
      expect(await render(path), path).toContain("não altera PDFs assinados");
    const rubric = await render("/rubricar-pdf");
    expect(rubric).toContain('data-signer="rubrica"');
    expect(rubric).toContain("Posição e carimbo");
    expect(rubric).toContain("Cor do carimbo");
    expect(rubric).not.toContain("Texto da rubrica");
    expect(rubric).toContain("A rubrica nas demais páginas ainda não está disponível");
    const batch = await render("/assinar-pdf-em-lote");
    expect(batch).toContain('data-signer="lote"');
    expect(batch).toContain("Assinar lote");
  }, 120_000);

  it("publishes the pdf-core showcase with source-code structured data", async () => {
    expect(prerenderPaths()).toContain(pdfCorePath);
    expect(pdfCoreDescription.length).toBeLessThanOrEqual(155);
    const html = await render(pdfCorePath);
    expect(html).toContain('data-tool="pdfcore"');
    expect(html).toContain("2,42");
    expect(html).toContain("LiteParse 2.20.0");
    expect(html).toContain("data-pdf-core-hero");
    expect(html).toContain("@signature-kit/browser/client");
    expect(html).toContain("ManagedRuntime");
    expect(structuredData(html)).toMatchObject({
      "@type": "SoftwareSourceCode",
      url: "https://signaturekit.dev/pdf-core",
      programmingLanguage: ["Rust", "TypeScript", "WebAssembly"],
    });
    const home = await render("/");
    expect(home).toContain('href="/pdf-core"');
  }, 60_000);

  it("lists the tools for agents", () => {
    const text = llmsTxt();
    for (const page of toolPages) expect(text).toContain(`https://signaturekit.dev/${page.path}`);
    expect(text).toContain("https://signaturekit.dev/pdf-core");
  });
});
