import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { BrowserHost } from "effect/ui/html";
import { pdfCoreBrowserLayer } from "@signature-kit/engine/wasm/browser";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import imagesPdfUrl from "../../../crates/pdf/tests/fixtures/pdf/render/images.pdf?inline";
import twoPagePdfUrl from "../../../crates/pdf/tests/fixtures/pdf/markdown-page-continue.pdf?inline";
import samplePhotoUrl from "../public/photos/canteiro-de-obras.webp?inline";
import cosignedPdfUrl from "../../../tooling/testing/fixtures/cosign/cosigned.pdf?inline";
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

const choose = (input: HTMLInputElement, file: File) => chooseMany(input, [file]);

const chooseMany = (input: HTMLInputElement, files: ReadonlyArray<File>) =>
  Effect.sync(() => {
    const selection = new DataTransfer();
    for (const file of files) selection.items.add(file);
    input.files = selection.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });

const inspectPdfBytes = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    const core = yield* PdfCore;
    return yield* core.inspect(bytes, { text: false, links: false });
  }).pipe(Effect.provide(pdfCoreBrowserLayer), Effect.orDie);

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

const click = (element: Element) =>
  Effect.sync(() => {
    element.scrollIntoView({ block: "center", behavior: "instant" });
  }).pipe(Effect.andThen(Effect.promise(() => userEvent.click(element))));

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
      const verso = yield* query(host, '[data-tool="certificate"] dl');
      expect(verso.textContent).toContain("Número de série");
      expect(verso.textContent).toContain("SHA-256");
      expect(verso.textContent).not.toContain("Cadeia no arquivo");
      expect(host.querySelector('[data-certificate-card="back"]')?.textContent).toMatch(
        /CPF \d{3}\.\d{3}\.\d{3}-\d{2}/,
      );
    }),
  );
}, 55000);

it("validates a co-signed PDF and offers the report and each signed version", async () => {
  await scenario("/verificar-assinatura-pdf", (host) =>
    Effect.gen(function* () {
      yield* readyTool(host, "verify");
      const source = yield* load(cosignedPdfUrl);
      const input = yield* query<HTMLInputElement>(host, "#tool-verify-pdf");
      yield* choose(input, pdfFile(source, "contrato.pdf"));
      const verdict = yield* query<HTMLElement>(host, "[data-validation-verdict]");
      expect(verdict.dataset.validationVerdict).toBe("indeterminate");
      expect(verdict.textContent).toContain("Validação indeterminada");
      const cards = host.querySelectorAll<HTMLElement>("[data-signature-card]");
      expect(cards).toHaveLength(2);
      expect([...cards].map((card) => card.dataset.signatureStatus)).toEqual([
        "indeterminate",
        "indeterminate",
      ]);
      expect(host.querySelectorAll("[data-revision]").length).toBeGreaterThanOrEqual(3);

      yield* query(host, '[data-validation-viewer="0"] [data-signature-highlight="0"]');
      const show = yield* query<HTMLElement>(host, '[data-show-signature="1"]');
      yield* click(show);
      yield* query(host, '[data-validation-viewer="1"] [data-signature-highlight="1"]');

      const copies = yield* Effect.forEach([0, 1], (index) =>
        query<HTMLAnchorElement>(
          host,
          `[data-signature-card="${index}"] [data-download="contrato-assinatura-${index + 1}.pdf"]`,
        ).pipe(Effect.flatMap((link) => fetchBytes(link.href))),
      );
      for (const copy of copies) expect(header(copy.bytes)).toBe("%PDF-");
      expect(copies[0]?.bytes.byteLength).toBeLessThan(copies[1]?.bytes.byteLength ?? 0);
      expect(copies[1]?.bytes.byteLength).toBe(source.byteLength);
      expect(copies[0]?.bytes).toEqual(source.slice(0, copies[0]?.bytes.byteLength));

      const report = yield* query<HTMLAnchorElement>(
        host,
        '[data-validation-report="done"] [data-download="contrato-relatorio-de-validacao.pdf"]',
      );
      const reportPdf = yield* fetchBytes(report.href);
      expect(reportPdf.type).toBe("application/pdf");
      expect(header(reportPdf.bytes)).toBe("%PDF-");
    }),
  );
}, 55000);

it("rejects a file that is not a PDF before validating", async () => {
  await scenario("/verificar-assinatura-pdf", (host) =>
    Effect.gen(function* () {
      yield* readyTool(host, "verify");
      const input = yield* query<HTMLInputElement>(host, "#tool-verify-pdf");
      yield* choose(input, new File(["texto"], "nota.txt", { type: "text/plain" }));
      const problem = yield* query<HTMLElement>(host, "#tool-verify-problem");
      expect(problem.textContent).toContain("Escolha um arquivo PDF.");
      expect(host.querySelector("[data-validation-verdict]")).toBeNull();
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

const letterheadDone = (host: HTMLElement, previous: string) =>
  waitFor(host, () => {
    const tool = host.querySelector('[data-tool="letterhead"]');
    const preview = host.querySelector<HTMLImageElement>("[data-letterhead-preview]");
    return tool?.getAttribute("data-state") === "done" &&
      preview !== null &&
      preview.src !== previous
      ? preview.src
      : undefined;
  });

const focusOf = (host: HTMLElement) =>
  (host.querySelector("[data-photo-focus]")?.getAttribute("data-photo-focus") ?? "")
    .split(",")
    .map(Number);

const jpegPhoto = Effect.promise(async () => {
  const canvas = new OffscreenCanvas(320, 200);
  const context = canvas.getContext("2d");
  if (context === null) return expect.fail("Missing 2D context");
  const gradient = context.createLinearGradient(0, 0, 320, 200);
  gradient.addColorStop(0, "#0b5275");
  gradient.addColorStop(1, "#f66013");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 320, 200);
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
  return new File([blob], "obra.jpg", { type: "image/jpeg" });
});

it("rejects a letterhead photo that is not an image", async () => {
  await scenario("/papel-timbrado", (host) =>
    Effect.gen(function* () {
      const first = yield* letterheadDone(host, "");
      const input = yield* query<HTMLInputElement>(host, "#tool-letterhead-photo");
      yield* choose(
        input,
        new File([new TextEncoder().encode("not a photo")], "foto.jpg", { type: "image/jpeg" }),
      );
      const problem = yield* query<HTMLElement>(host, "[data-tool-problem]");
      expect(problem.textContent).toContain("Use uma foto em JPEG, PNG ou WebP.");
      expect(host.querySelector("[data-photo-focus]")).toBeNull();
      expect(host.querySelector<HTMLImageElement>("[data-letterhead-preview]")?.src).toBe(first);
    }),
  );
}, 55000);

it("composes a letterhead with a WebP photo and moves its focus", async () => {
  await scenario("/papel-timbrado", (host) =>
    Effect.gen(function* () {
      const first = yield* letterheadDone(host, "");
      const input = yield* query<HTMLInputElement>(host, "#tool-letterhead-photo");
      const bytes = yield* load(samplePhotoUrl);
      yield* choose(input, new File([new Uint8Array(bytes)], "obra.webp", { type: "image/webp" }));
      const frame = yield* query<HTMLElement>(host, "[data-photo-focus]");
      expect(focusOf(host)).toEqual([0.5, 0.5]);
      expect(host.querySelector("#tool-letterhead-design")?.textContent).toContain("Fotografia");
      const withPhoto = yield* letterheadDone(host, first);
      const link = yield* query<HTMLAnchorElement>(host, '[data-download="papel-timbrado.pdf"]');
      const download = yield* fetchBytes(link.href);
      expect(header(download.bytes)).toBe("%PDF-");

      const bounds = frame.getBoundingClientRect();
      yield* Effect.promise(() =>
        userEvent.click(frame, {
          position: { x: Math.round(bounds.width * 0.25), y: Math.round(bounds.height * 0.75) },
        }),
      );
      const [x = 0, y = 0] = yield* waitFor(host, () => {
        const focus = focusOf(host);
        return focus[0] !== 0.5 ? focus : undefined;
      });
      expect(x).toBeCloseTo(0.25, 1);
      expect(y).toBeCloseTo(0.75, 1);
      yield* Effect.promise(() => userEvent.keyboard("{ArrowRight}"));
      const [moved = 0] = yield* waitFor(host, () => {
        const focus = focusOf(host);
        return focus[0] !== x ? focus : undefined;
      });
      expect(moved).toBeCloseTo(x + 0.05, 2);
      const engraving = yield* query<HTMLElement>(host, '[data-photo-preset="engraving"]');
      yield* click(engraving);
      yield* query(host, '[data-photo-preset="engraving"][aria-pressed="true"]');
      yield* letterheadDone(host, withPhoto);
    }),
  );
}, 55000);

it("composes a letterhead with a JPEG photo and removes it", async () => {
  await scenario("/papel-timbrado", (host) =>
    Effect.gen(function* () {
      const first = yield* letterheadDone(host, "");
      const input = yield* query<HTMLInputElement>(host, "#tool-letterhead-photo");
      yield* choose(input, yield* jpegPhoto);
      yield* query(host, "[data-photo-focus]");
      const withPhoto = yield* letterheadDone(host, first);
      expect(withPhoto).toMatch(/^blob:/);
      const remove = yield* query<HTMLElement>(host, "[data-photo-remove]");
      yield* click(remove);
      yield* query(host, "[data-photo-sample]");
      expect(host.querySelector("[data-photo-focus]")).toBeNull();
      yield* letterheadDone(host, withPhoto);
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

it("merges two PDFs in user order and reports the combined page count", async () => {
  await scenario("/juntar-pdf", (host) =>
    Effect.gen(function* () {
      yield* readyTool(host, "merge");
      const firstBytes = yield* load(twoPagePdfUrl);
      const secondBytes = yield* load(imagesPdfUrl);
      const secondInfo = yield* inspectPdfBytes(secondBytes);
      const expectedPages = 2 + secondInfo.pages.length;

      const input = yield* query<HTMLInputElement>(host, "#tool-merge-pdf");
      yield* chooseMany(input, [
        pdfFile(firstBytes, "parte-a.pdf"),
        pdfFile(secondBytes, "parte-b.pdf"),
      ]);
      yield* query(host, '[data-merge-files="2"]');
      yield* query(host, '[data-tool="merge"][data-state="idle"]');

      const moveDown = yield* query<HTMLButtonElement>(host, '[data-merge-down="0"]');
      yield* click(moveDown);
      yield* waitFor(host, () =>
        host.querySelector('[data-merge-item="0"]')?.textContent?.includes("parte-b.pdf") === true
          ? true
          : undefined,
      );

      const run = yield* query<HTMLButtonElement>(host, "button[data-merge-run]:not([disabled])");
      yield* click(run);
      const result = yield* query<HTMLElement>(host, "[data-merge-result]");
      expect(Number(result.dataset.mergePages)).toBe(expectedPages);

      const link = yield* query<HTMLAnchorElement>(host, "[data-merge-result] [data-download]");
      const download = yield* fetchBytes(link.href);
      expect(header(download.bytes)).toBe("%PDF-");
      const mergedInfo = yield* inspectPdfBytes(download.bytes);
      expect(mergedInfo.pages).toHaveLength(expectedPages);
    }),
  );
}, 55000);

it("rotates and removes pages in the organize PDF tool", async () => {
  await scenario("/organizar-pdf", (host) =>
    Effect.gen(function* () {
      yield* readyTool(host, "organize");
      const input = yield* query<HTMLInputElement>(host, "#tool-organize-pdf");
      yield* choose(input, pdfFile(yield* load(twoPagePdfUrl), "two-pages.pdf"));
      yield* query(host, '[data-organize-pages="2"]');
      yield* query(host, '[data-tool="organize"][data-state="idle"]');

      const rotateCw = yield* query<HTMLButtonElement>(host, '[data-organize-cw="1"]');
      yield* click(rotateCw);
      yield* query(host, '[data-page="1"][data-rotation="90"]');

      const removeSecond = yield* query<HTMLButtonElement>(host, '[data-organize-toggle="2"]');
      yield* click(removeSecond);
      yield* query(host, '[data-page="2"][data-removed="true"]');

      const run = yield* query<HTMLButtonElement>(host, "[data-organize-run]");
      yield* click(run);
      const result = yield* query<HTMLElement>(host, "[data-organize-result]");
      expect(Number(result.dataset.organizeOutputPages)).toBe(1);

      const link = yield* query<HTMLAnchorElement>(host, "[data-organize-result] [data-download]");
      const download = yield* fetchBytes(link.href);
      expect(header(download.bytes)).toBe("%PDF-");
      const organizedInfo = yield* inspectPdfBytes(download.bytes);
      expect(organizedInfo.pages).toHaveLength(1);
      expect(organizedInfo.pages[0]?.rotate).toBe(90);
    }),
  );
}, 55000);
