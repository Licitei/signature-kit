import { Effect, Layer } from "effect";
import { Router } from "@effect/ui";
import { BrowserHost } from "@effect/ui/html";
import { expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import imagesPdfUrl from "../../../crates/pdf/tests/fixtures/pdf/render/images.pdf?inline";
import twoPagePdfUrl from "../../../crates/pdf/tests/fixtures/pdf/markdown-page-continue.pdf?inline";
import { App } from "./App";
import { AppRoute } from "./routes";

const load = (url: string) =>
  Effect.promise(async () => new Uint8Array(await (await fetch(url)).arrayBuffer()));

const mount = (url: string) =>
  Effect.gen(function* () {
    const host = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (element) => Effect.sync(() => element.remove()),
    );
    const router = Router.memory({ routes: AppRoute, url });
    const Main = BrowserHost.mount(App, Router.props(AppRoute), host, { head: false }).pipe(
      Layer.provide(router),
    );
    yield* Layer.build(Main);
    return host;
  });

const waitFor = <A>(root: HTMLElement, read: () => A | undefined) =>
  Effect.callback<A>((resume) => {
    const observer = new MutationObserver(() => {
      const value = read();
      if (value === undefined) return;
      observer.disconnect();
      resume(Effect.succeed(value));
    });
    const value = read();
    if (value !== undefined) {
      resume(Effect.succeed(value));
      return;
    }
    observer.observe(root, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });
    return Effect.sync(() => observer.disconnect());
  });

const query = <E extends Element>(host: HTMLElement, selector: string) =>
  waitFor(host, () => host.querySelector<E>(selector) ?? undefined);

const readyTool = (host: HTMLElement, tool: string) =>
  query<HTMLElement>(host, `[data-tool="${tool}"][data-engine="ready"]`);

const choose = (input: HTMLInputElement, file: File) =>
  Effect.sync(() => {
    const selection = new DataTransfer();
    selection.items.add(file);
    input.files = selection.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });

const pdfFile = (bytes: Uint8Array, name: string) =>
  new File([new Uint8Array(bytes)], name, { type: "application/pdf" });

const fetchBytes = (href: string) =>
  Effect.promise(async () => {
    const response = await fetch(href);
    return {
      type: (await response.clone().blob()).type,
      bytes: new Uint8Array(await response.arrayBuffer()),
    };
  });

const header = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(0, 5));

const click = (element: Element) => Effect.promise(() => userEvent.click(element));

const scenario = (url: string, body: (host: HTMLElement) => Effect.Effect<void>) =>
  Effect.runPromise(
    Effect.scoped(Effect.flatMap(mount(url), body)).pipe(Effect.timeout("50 seconds")),
  );

it("reads an A1 certificate and toggles the password visibility", async () => {
  await scenario("/ler-certificado-pfx", (host) =>
    Effect.gen(function* () {
      yield* readyTool(host, "certificate");
      const pfx = yield* load(ecpfUrl);
      const input = yield* query<HTMLInputElement>(host, "#tool-certificate-pfx");
      yield* choose(input, new File([new Uint8Array(pfx)], "certificate.p12"));

      const password = yield* query<HTMLInputElement>(host, "#tool-certificate-password");
      const toggle = yield* query<HTMLButtonElement>(host, "[data-password-toggle]");
      expect(toggle.getAttribute("aria-pressed")).toBe("false");
      expect(toggle.getAttribute("aria-label")).toBe("Mostrar senha");
      expect(password.type).toBe("password");
      yield* Effect.promise(() => userEvent.fill(password, "changeit"));
      yield* click(toggle);
      const pressed = yield* query<HTMLButtonElement>(
        host,
        '[data-password-toggle][aria-pressed="true"]',
      );
      expect(pressed.getAttribute("aria-label")).toBe("Ocultar senha");
      expect(host.querySelector<HTMLInputElement>("#tool-certificate-password")?.type).toBe("text");

      const submit = yield* query<HTMLButtonElement>(
        host,
        '[data-tool="certificate"] button[type="submit"]',
      );
      yield* click(submit);
      yield* query(host, '[data-tool="certificate"][data-state="done"]');
      yield* query(host, '[data-certificate-card="back"]');
    }),
  );
}, 55000);

it("compresses a PDF and offers the smaller file for download", async () => {
  await scenario("/comprimir-pdf", (host) =>
    Effect.gen(function* () {
      yield* readyTool(host, "compress");
      const input = yield* query<HTMLInputElement>(host, "#tool-compress-pdf");
      yield* choose(input, pdfFile(yield* load(imagesPdfUrl), "images.pdf"));
      const result = yield* query<HTMLElement>(host, "[data-compress-result]");
      expect(Number(result.dataset.inputBytes)).toBeGreaterThan(0);
      expect(Number(result.dataset.outputBytes)).toBeGreaterThan(0);
      expect(host.querySelector('[data-tool="compress"]')?.getAttribute("data-state")).toBe("done");
      const link = yield* query<HTMLAnchorElement>(host, "[data-compress-result] [data-download]");
      const download = yield* fetchBytes(link.href);
      expect(header(download.bytes)).toBe("%PDF-");
      expect(download.bytes.byteLength).toBe(Number(result.dataset.outputBytes));
    }),
  );
}, 55000);

it("splits a two-page PDF into one file per page", async () => {
  await scenario("/dividir-pdf", (host) =>
    Effect.gen(function* () {
      yield* readyTool(host, "split");
      const input = yield* query<HTMLInputElement>(host, "#tool-split-pdf");
      yield* choose(input, pdfFile(yield* load(twoPagePdfUrl), "two-pages.pdf"));
      yield* query(host, '[data-split-pages="2"]');
      const run = yield* query<HTMLElement>(host, "[data-split-run]");
      yield* query(host, '[data-tool="split"][data-state="idle"]');
      yield* click(run);
      yield* query(host, '[data-split-outputs="2"]');
      const links = host.querySelectorAll<HTMLAnchorElement>(
        "[data-split-outputs] [data-download]",
      );
      expect(links).toHaveLength(2);
      for (const link of links) {
        const download = yield* fetchBytes(link.href);
        expect(header(download.bytes)).toBe("%PDF-");
      }
    }),
  );
}, 55000);

it("converts every page of a PDF to Markdown", async () => {
  await scenario("/pdf-para-markdown", (host) =>
    Effect.gen(function* () {
      yield* readyTool(host, "markdown");
      const input = yield* query<HTMLInputElement>(host, "#tool-markdown-pdf");
      yield* choose(input, pdfFile(yield* load(twoPagePdfUrl), "two-pages.pdf"));
      const output = yield* waitFor(host, () => {
        const text = host.querySelector("[data-markdown-output]")?.textContent ?? "";
        return text.includes("Segundo parágrafo da página dois.") ? text : undefined;
      });
      expect(output).toContain("---");
      const link = yield* query<HTMLAnchorElement>(host, '[data-download="two-pages.md"]');
      const download = yield* fetchBytes(link.href);
      expect(new TextDecoder().decode(download.bytes)).toContain(
        "Segundo parágrafo da página dois.",
      );
    }),
  );
}, 55000);

it("composes a letterhead preview and PDF from the brand form", async () => {
  await scenario("/papel-timbrado", (host) =>
    Effect.gen(function* () {
      const preview = yield* query<HTMLImageElement>(host, "[data-letterhead-preview]");
      expect(preview.src).toMatch(/^blob:/);
      const link = yield* query<HTMLAnchorElement>(host, '[data-download="papel-timbrado.pdf"]');
      const download = yield* fetchBytes(link.href);
      expect(header(download.bytes)).toBe("%PDF-");
      expect(host.querySelector('[data-tool="letterhead"]')?.getAttribute("data-state")).toBe(
        "done",
      );
    }),
  );
}, 55000);

it("previews the signature badge without signing", async () => {
  await scenario("/selo-de-assinatura", (host) =>
    Effect.gen(function* () {
      const preview = yield* query<HTMLImageElement>(host, "[data-badge-preview]");
      expect(preview.src).toMatch(/^blob:/);
      const link = yield* query<HTMLAnchorElement>(
        host,
        '[data-download="previa-selo-de-assinatura.pdf"]',
      );
      const download = yield* fetchBytes(link.href);
      expect(header(download.bytes)).toBe("%PDF-");
      expect(new TextDecoder("latin1").decode(download.bytes)).not.toContain("/ByteRange");
    }),
  );
}, 55000);

it("renders PDF pages to JPEG images", async () => {
  await scenario("/pdf-para-jpg", (host) =>
    Effect.gen(function* () {
      yield* readyTool(host, "jpg");
      const input = yield* query<HTMLInputElement>(host, "#tool-images-pdf");
      yield* choose(input, pdfFile(yield* load(twoPagePdfUrl), "two-pages.pdf"));
      const run = yield* query<HTMLButtonElement>(host, "button[data-images-run]:not([disabled])");
      yield* click(run);
      yield* query(host, '[data-images-output="2"]');
      const items = host.querySelectorAll<HTMLElement>('[data-image-type="image/jpeg"]');
      expect(items).toHaveLength(2);
      for (const item of items) {
        const link = item.querySelector<HTMLAnchorElement>("[data-download]");
        if (link === null) return expect.fail("Missing image download");
        const download = yield* fetchBytes(link.href);
        expect(download.type).toBe("image/jpeg");
        expect([...download.bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
      }
    }),
  );
}, 55000);
