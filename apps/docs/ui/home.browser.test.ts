import { Effect, Layer } from "effect";
import { Router } from "@effect/ui";
import { BrowserHost } from "@effect/ui/html";
import { expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import imageOnlyPdfUrl from "../../../crates/pdf/tests/fixtures/pdf/render/images.pdf?inline";
import pdfUrl from "../../../crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf?inline";
import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import { App } from "./App";
import { AppRoute } from "./routes";
import { installCommand } from "./home";

const createWorker = () =>
  new Worker(new URL("./compose-worker.ts", import.meta.url), { type: "module" });

const load = async (url: string) => {
  const response = await fetch(url);
  return new Uint8Array(await response.arrayBuffer());
};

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

const choose = (input: HTMLInputElement | null, files: ReadonlyArray<File>) => {
  if (input === null) return expect.fail("Missing file input");
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
};

const waitFor = <A>(read: () => A, timeout = 60000) =>
  Effect.promise(() => expect.poll(read, { timeout }).toBeTruthy());

const loadCertificate = (panel: HTMLElement, pfx: Uint8Array) =>
  Effect.gen(function* () {
    choose(panel.querySelector<HTMLInputElement>("#signer-certificate"), [
      new File([new Uint8Array(pfx)], "certificate.p12"),
    ]);
    const password = panel.querySelector<HTMLInputElement>("#signer-password");
    const form = panel.querySelector<HTMLFormElement>('form[aria-label="Certificado"]');
    if (password === null || form === null) return expect.fail("Missing certificate form");
    password.value = "changeit";
    form.requestSubmit();
    yield* waitFor(() => panel.querySelector("[data-signer-identity]")?.textContent ?? "", 30000);
  });

const chooseDocument = (panel: HTMLElement, pdf: Uint8Array) =>
  Effect.sync(() =>
    choose(panel.querySelector<HTMLInputElement>("#signer-documents"), [
      new File([new Uint8Array(pdf)], "document.pdf", { type: "application/pdf" }),
    ]),
  );

const waitReady = (panel: HTMLElement) =>
  Effect.promise(() =>
    expect.poll(() => panel.dataset.signerReady, { timeout: 60000 }).toBe("true"),
  );

const signWithSigner = (panel: HTMLElement, pfx: Uint8Array, pdf: Uint8Array) =>
  Effect.gen(function* () {
    yield* loadCertificate(panel, pfx);
    yield* chooseDocument(panel, pdf);
    yield* waitReady(panel);
    const sign = Array.from(
      panel.querySelectorAll<HTMLButtonElement>('section[aria-label="Assinar"] button'),
    ).find((button) => button.textContent?.includes("Assinar"));
    if (sign === undefined) return expect.fail("Missing sign button");
    yield* Effect.promise(() => userEvent.click(sign));
    yield* waitFor(
      () => panel.querySelector<HTMLAnchorElement>("[data-signer-result] a[download]")?.href ?? "",
    );
  });

const signedBytes = (link: HTMLAnchorElement) =>
  Effect.promise(async () => new Uint8Array(await (await fetch(link.href)).arrayBuffer()));

const verify = (signed: Uint8Array) =>
  Effect.gen(function* () {
    const worker = yield* Effect.acquireRelease(Effect.sync(createWorker), (created) =>
      Effect.sync(() => created.terminate()),
    );
    return yield* Effect.gen(function* () {
      const client = yield* LocalClient;
      const revision = yield* client.openDocument(signed);
      return yield* client.verifyPdf(revision);
    }).pipe(Effect.provide(localClientLayer(() => worker)));
  });

const observe = <A>(root: HTMLElement, read: () => A | undefined) =>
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

const openSigner = (host: HTMLElement) =>
  Effect.gen(function* () {
    yield* Effect.promise(() =>
      expect
        .poll(() => host.querySelector<HTMLAnchorElement>('[data-overlay="signer"]'), {
          timeout: 10000,
        })
        .not.toBeNull(),
    );
    const trigger = host.querySelector<HTMLAnchorElement>('[data-overlay="signer"]');
    if (trigger === null) return yield* Effect.die("Missing signer trigger");
    yield* Effect.promise(() => userEvent.click(trigger));
    yield* Effect.promise(() =>
      expect
        .poll(() => host.querySelector("[data-overlay-panel]") !== null, { timeout: 10000 })
        .toBe(true),
    );
  });

it("copies the install command from the footer in Chromium", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* mount("/");
        yield* Effect.promise(() =>
          expect.poll(() => host.querySelector(".home-install")).not.toBeNull(),
        );
        const button = host.querySelector<HTMLButtonElement>(".home-install");
        if (button === null) return expect.fail("Missing copy button");
        yield* Effect.promise(() => userEvent.click(button));
        yield* Effect.promise(() =>
          expect
            .poll(() => host.querySelector('[role="status"].home-status')?.textContent)
            .toBe("Comando copiado."),
        );
        const text = yield* Effect.promise(() => navigator.clipboard.readText());
        expect(text).toBe(installCommand);
      }),
    ).pipe(Effect.timeout("20 seconds")),
  );
}, 25000);

it("signs a PDF from the home and exposes a verifiable download", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* mount("/");
        const [pfx, pdf] = yield* Effect.promise(() => Promise.all([load(ecpfUrl), load(pdfUrl)]));
        yield* openSigner(host);
        yield* Effect.promise(() =>
          expect
            .poll(() => host.querySelector("[data-overlay-panel] [data-signer]"), {
              timeout: 30000,
            })
            .not.toBeNull(),
        );
        const panel = host.querySelector<HTMLElement>("[data-overlay-panel] [data-signer]");
        if (panel === null) return expect.fail("Missing signer");
        yield* signWithSigner(panel, pfx, pdf);
        const link = panel.querySelector<HTMLAnchorElement>("[data-signer-result] a[download]");
        if (link === null) return expect.fail("Missing signed download");
        expect(link.download).toBe("assinado-document.pdf");
        const verification = yield* verify(yield* signedBytes(link));
        expect(verification.signatures.length).toBeGreaterThan(0);
        expect(verification.signatures.at(-1)?.integrity).toBe("valid");
        expect(verification.signatures.at(-1)?.coverage.kind).toBe("wholeFile");
      }),
    ).pipe(Effect.timeout("150 seconds")),
  );
}, 155000);

it("opens the search overlay from the home page", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* mount("/");
        yield* Effect.promise(() =>
          expect
            .poll(() => host.querySelector<HTMLAnchorElement>('[data-overlay="search"]'), {
              timeout: 10000,
            })
            .not.toBeNull(),
        );
        const trigger = host.querySelector<HTMLAnchorElement>('[data-overlay="search"]');
        if (trigger === null) return expect.fail("Missing search trigger");
        trigger.click();
        yield* Effect.promise(() =>
          expect
            .poll(() => host.querySelector("[data-overlay-panel]") !== null, {
              timeout: 10000,
            })
            .toBe(true),
        );
        yield* Effect.promise(() =>
          expect
            .poll(() => host.querySelector("[data-overlay-panel] input[name=q]") !== null, {
              timeout: 10000,
            })
            .toBe(true),
        );
      }),
    ).pipe(Effect.timeout("20 seconds")),
  );
}, 25000);

it("generates illustrative PDFs without credentials", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* mount("/assine-documentos-gratis");
        yield* Effect.promise(() =>
          expect
            .poll(() => host.querySelector("[data-demo-status]")?.textContent, { timeout: 30000 })
            .toContain("Exemplos prontos"),
        );
        const run = host.querySelector<HTMLButtonElement>("[data-demo-run]");
        if (run === null) return expect.fail("Missing demo control");
        yield* Effect.promise(() => userEvent.click(run));
        yield* Effect.promise(() =>
          expect
            .poll(() => host.querySelector("[data-demo-status]")?.textContent, { timeout: 30000 })
            .toContain("Não são assinaturas digitais"),
        );
        yield* Effect.promise(() =>
          expect
            .poll(() => host.querySelector<HTMLAnchorElement>("[data-demo-download]")?.href, {
              timeout: 30000,
            })
            .toMatch(/^blob:/),
        );
        const link = host.querySelector<HTMLAnchorElement>("[data-demo-download]");
        if (link === null) return expect.fail("Missing example download");
        const bytes = yield* Effect.promise(
          async () => new Uint8Array(await (await fetch(link.href)).arrayBuffer()),
        );
        expect(bytes.length).toBeGreaterThan(0);
        expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe("%PDF-");
      }),
    ).pipe(Effect.timeout("60 seconds")),
  );
}, 65000);

it("paints the PDF core hero and extracts the first page in a browser worker", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* mount("/pdf-core");
        const canvas = yield* observe(
          host,
          () =>
            host.querySelector<HTMLCanvasElement>("[data-pdf-core-hero][data-painted=true]") ??
            undefined,
        );
        expect(canvas.width).toBeGreaterThan(0);
        expect(
          canvas
            .getContext("2d")
            ?.getImageData(0, 0, canvas.width, canvas.height)
            .data.some((byte, index) => index % 4 === 3 && byte !== 0),
        ).toBe(true);

        const tool = yield* observe(
          host,
          () =>
            host.querySelector<HTMLElement>('[data-tool="pdfcore"][data-engine="ready"]') ??
            undefined,
        );
        const input = tool.querySelector<HTMLInputElement>("#tool-pdfcore-pdf");
        if (input === null) return expect.fail("Missing PDF core file input");

        const extract = (file: File, done: (tool: HTMLElement) => string | undefined) => {
          const selection = new DataTransfer();
          selection.items.add(file);
          input.files = selection.files;
          input.dispatchEvent(new Event("change", { bubbles: true }));
          return observe(host, () => {
            const current = host.querySelector<HTMLElement>('[data-tool="pdfcore"]');
            return current === null ? undefined : done(current);
          });
        };

        const problem = yield* extract(
          new File(["Invalid file"], "invalid.pdf", { type: "application/pdf" }),
          (tool) =>
            tool.dataset.state === "failed"
              ? (tool.querySelector("[data-tool-problem]")?.textContent ?? undefined)
              : undefined,
        );
        expect(problem).toContain("Não foi possível extrair texto deste PDF.");

        const markdown = (expected: string) => (tool: HTMLElement) => {
          const text = tool.querySelector("[data-pdf-core-markdown]")?.textContent ?? "";
          return tool.dataset.state === "done" && text.includes(expected) ? text : undefined;
        };

        const imageOnly = yield* Effect.promise(() => load(imageOnlyPdfUrl));
        const empty = yield* extract(
          new File([new Uint8Array(imageOnly)], "image.pdf", { type: "application/pdf" }),
          markdown("A primeira página não contém texto selecionável."),
        );
        expect(empty).toBe("A primeira página não contém texto selecionável.");

        const bytes = yield* Effect.promise(() => load(pdfUrl));
        yield* extract(
          new File([new Uint8Array(bytes)], "fixture.pdf", { type: "application/pdf" }),
          markdown("Ação, coração, situação e à margem do edital."),
        );
      }),
    ).pipe(Effect.timeout("25 seconds")),
  );
}, 30000);

const icpBrasilAdRbPolicyOid = "0608604c0107010b0101";

const logoPng = () =>
  Effect.promise(async () => {
    const canvas = new OffscreenCanvas(16, 16);
    const context = canvas.getContext("2d");
    if (context === null) return expect.fail("Missing canvas context");
    context.fillStyle = "#c2410c";
    context.fillRect(0, 0, 16, 16);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return new File([blob], "logo.png", { type: "image/png" });
  });

const previewBytes = (panel: HTMLElement) =>
  Effect.gen(function* () {
    const source = panel.querySelector<HTMLImageElement>("[data-signer-page] img")?.src;
    if (source === undefined) return expect.fail("Missing page preview");
    const bytes = yield* Effect.promise(
      async () => new Uint8Array(await (await fetch(source)).arrayBuffer()),
    );
    return { source, bytes };
  });

const nextPreview = (panel: HTMLElement, previous: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() =>
      expect
        .poll(
          () =>
            panel.dataset.signerReady === "true" &&
            panel.querySelector<HTMLImageElement>("[data-signer-page] img")?.src !== previous,
          { timeout: 60000 },
        )
        .toBe(true),
    );
    return yield* previewBytes(panel);
  });

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

const signButton = (panel: HTMLElement, label: string) =>
  Array.from(
    panel.querySelectorAll<HTMLButtonElement>('section[aria-label="Assinar"] button'),
  ).find((button) => button.textContent?.trim().endsWith(label));

it("signs with the ICP-Brasil AD-RB policy and applies the badge colour and logo", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* mount("/rubricar-pdf");
        const [pfx, pdf] = yield* Effect.promise(() => Promise.all([load(ecpfUrl), load(pdfUrl)]));
        yield* waitFor(() => host.querySelector('[data-signer="rubrica"]'), 30000);
        const panel = host.querySelector<HTMLElement>('[data-signer="rubrica"]');
        if (panel === null) return expect.fail("Missing signer");
        yield* loadCertificate(panel, pfx);
        yield* chooseDocument(panel, pdf);
        yield* waitReady(panel);
        const initial = yield* previewBytes(panel);
        const color = panel.querySelector<HTMLInputElement>('input[type="color"]');
        if (color === null) return expect.fail("Missing colour control");
        color.value = "#c2410c";
        color.dispatchEvent(new Event("change", { bubbles: true }));
        const coloured = yield* nextPreview(panel, initial.source);
        expect(sameBytes(coloured.bytes, initial.bytes)).toBe(false);
        choose(panel.querySelector<HTMLInputElement>("#signer-logo"), [yield* logoPng()]);
        const branded = yield* nextPreview(panel, coloured.source);
        expect(sameBytes(branded.bytes, coloured.bytes)).toBe(false);
        const sign = signButton(panel, "Assinar");
        if (sign === undefined) return expect.fail("Missing sign button");
        yield* Effect.promise(() => userEvent.click(sign));
        yield* waitFor(
          () =>
            panel.querySelector<HTMLAnchorElement>("[data-signer-result] a[download]")?.href ?? "",
        );
        const link = panel.querySelector<HTMLAnchorElement>("[data-signer-result] a[download]");
        if (link === null) return expect.fail("Missing signed download");
        const signed = yield* signedBytes(link);
        expect(new TextDecoder("latin1").decode(signed).toLowerCase()).toContain(
          icpBrasilAdRbPolicyOid,
        );
        const verification = yield* verify(signed);
        expect(verification.signatures.at(-1)?.integrity).toBe("valid");
        expect(verification.signatures.at(-1)?.coverage.kind).toBe("wholeFile");
      }),
    ).pipe(Effect.timeout("170 seconds")),
  );
}, 175000);

it("signs a batch of PDFs and verifies every download", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* mount("/assinar-pdf-em-lote");
        const [pfx, pdf] = yield* Effect.promise(() => Promise.all([load(ecpfUrl), load(pdfUrl)]));
        yield* waitFor(() => host.querySelector('[data-signer="lote"]'), 30000);
        const panel = host.querySelector<HTMLElement>('[data-signer="lote"]');
        if (panel === null) return expect.fail("Missing signer");
        yield* loadCertificate(panel, pfx);
        choose(panel.querySelector<HTMLInputElement>("#signer-documents"), [
          new File([new Uint8Array(pdf)], "primeiro.pdf", { type: "application/pdf" }),
          new File([new Uint8Array(pdf)], "segundo.pdf", { type: "application/pdf" }),
        ]);
        yield* waitFor(
          () =>
            panel
              .querySelector('section[aria-label="Documentos"]')
              ?.textContent?.includes("2 PDFs") ?? false,
          30000,
        );
        const sign = signButton(panel, "Assinar lote");
        if (sign === undefined) return expect.fail("Missing batch button");
        yield* Effect.promise(() => userEvent.click(sign));
        yield* Effect.promise(() =>
          expect
            .poll(() => panel.querySelectorAll("[data-signer-result] a[download]").length, {
              timeout: 120000,
            })
            .toBe(2),
        );
        expect(panel.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
          "2",
        );
        const links = Array.from(
          panel.querySelectorAll<HTMLAnchorElement>("[data-signer-result] a[download]"),
        );
        expect(links.map((link) => link.download)).toEqual([
          "assinado-primeiro.pdf",
          "assinado-segundo.pdf",
        ]);
        for (const link of links) {
          const verification = yield* verify(yield* signedBytes(link));
          expect(verification.signatures.at(-1)?.integrity).toBe("valid");
        }
        expect(
          Array.from(panel.querySelectorAll("button")).some((button) =>
            button.textContent?.includes("Baixar todos"),
          ),
        ).toBe(true);
      }),
    ).pipe(Effect.timeout("170 seconds")),
  );
}, 175000);
