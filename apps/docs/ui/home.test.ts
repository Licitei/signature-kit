import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { renderPage } from "./entry.server";
import { installCommand } from "./home";

const assets = { scripts: [], styles: [], modulePreloads: [] };
const render = (path: string) => Effect.runPromise(renderPage(path, assets));

describe("Effect UI home", () => {
  it("renders each home section and metadata on the server", async () => {
    const html = await render("/");
    expect(html).toContain("Assinatura digital com certificado A1.");
    expect(html).toContain('lang="pt-BR"');
    for (const id of ["assinar", "site-footer"]) expect(html).toContain(`id="${id}"`);
    expect(html).not.toContain('id="auto-sign"');
    expect(html).not.toContain("hreflang");
    expect(html.split(installCommand).length).toBeGreaterThanOrEqual(2);
    expect(html).toContain('href="https://signaturekit.dev/"');
    expect(html).toContain('data-overlay="signer"');
    expect(html).toContain('href="/assine-documentos-gratis"');
    expect(html).not.toContain('id="provedores"');
    expect(html).not.toContain("/landing/clicksign.svg");
    for (const href of [
      "/blog",
      "/changelog",
      "https://licitei.com.br",
      "https://github.com/Licitei/signature-kit",
    ])
      expect(html).toContain(`href="${href}"`);
    expect(html).toContain("Apoiado pela");
    expect(html).toContain("CC BY-SA 4.0");
    expect(html).not.toContain("en-US");
  }, 30_000);

  it("renders the Portuguese signing landing and structured data", async () => {
    const html = await render("/assine-documentos-gratis");
    for (const text of [
      "Como assinar um PDF com certificado A1",
      "Validade jurídica",
      "Precisa de cadastro?",
      "Funciona com certificado A3 (token, cartão ou nuvem)?",
      'id="assinar"',
    ])
      expect(html).toContain(text);
    expect(html).toMatch(/aria-busy="true"|id="signer-certificate"/);
    const match = /<script type="application\/ld\+json">([^<]+)<\/script>/.exec(html);
    if (match?.[1] === undefined) return expect.fail("Missing JSON-LD");
    const data: unknown = JSON.parse(match[1]);
    expect(data).toMatchObject({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "SoftwareApplication",
          url: "https://signaturekit.dev/assine-documentos-gratis",
        },
        {
          "@type": "HowTo",
          step: expect.arrayContaining([
            expect.objectContaining({ name: "Carregue o certificado A1" }),
            expect.objectContaining({ name: "Assine e baixe" }),
          ]),
        },
        {
          "@type": "FAQPage",
          mainEntity: expect.arrayContaining([
            expect.objectContaining({
              name: "Funciona com certificado A3 (token, cartão ou nuvem)?",
            }),
          ]),
        },
      ],
    });
  }, 30_000);
});
