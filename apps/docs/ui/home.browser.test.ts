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
            .poll(() => host.querySelector("[data-overlay-panel] [data-signing-ready]"), {
              timeout: 30000,
            })
            .not.toBeNull(),
        );
        const form = host.querySelector<HTMLFormElement>("[data-overlay-panel] form");
        const certificate = host.querySelector<HTMLInputElement>("[data-overlay-panel] [name=pfx]");
        const documentInput = host.querySelector<HTMLInputElement>(
          "[data-overlay-panel] [name=pdf]",
        );
        const password = host.querySelector<HTMLInputElement>(
          "[data-overlay-panel] [name=password]",
        );
        if (form === null || certificate === null || documentInput === null || password === null)
          return expect.fail("Missing signer controls");
        const certificates = new DataTransfer();
        certificates.items.add(new File([new Uint8Array(pfx)], "certificate.p12"));
        certificate.files = certificates.files;
        certificate.dispatchEvent(new Event("change", { bubbles: true }));
        const documents = new DataTransfer();
        documents.items.add(
          new File([new Uint8Array(pdf)], "document.pdf", { type: "application/pdf" }),
        );
        documentInput.files = documents.files;
        documentInput.dispatchEvent(new Event("change", { bubbles: true }));
        password.value = "changeit";
        password.dispatchEvent(new Event("input", { bubbles: true }));
        const loadIdentity = host.querySelector<HTMLButtonElement>(
          "[data-overlay-panel] [data-load-identity]",
        );
        if (loadIdentity === null) return expect.fail("Missing identity control");
        loadIdentity.click();
        yield* Effect.promise(() =>
          expect
            .poll(
              () => host.querySelector("[data-overlay-panel] [data-identity]")?.textContent ?? "",
              {
                timeout: 30000,
              },
            )
            .not.toBe(""),
        );
        yield* Effect.promise(() =>
          expect
            .poll(() => host.querySelector("[data-overlay-panel] .signing-rectangle"), {
              timeout: 30000,
            })
            .not.toBeNull(),
        );
        yield* Effect.promise(() =>
          expect
            .poll(
              () =>
                host.querySelector<HTMLElement>("[data-overlay-panel] [data-preview]")?.dataset
                  .visualReady,
              { timeout: 60000 },
            )
            .toBe("true"),
        );
        form.requestSubmit();
        yield* Effect.promise(() =>
          expect
            .poll(() => host.querySelector<HTMLAnchorElement>("[data-downloads] a")?.href, {
              timeout: 60000,
            })
            .toMatch(/^blob:/),
        );
        const link = host.querySelector<HTMLAnchorElement>("[data-downloads] a");
        if (link === null) return expect.fail("Missing signed download");
        expect(link.download).toBe("assinado-document.pdf");
        const signed = yield* Effect.promise(
          async () => new Uint8Array(await (await fetch(link.href)).arrayBuffer()),
        );
        const worker = createWorker();
        yield* Effect.addFinalizer(() => Effect.sync(() => worker.terminate()));
        const verification = yield* Effect.gen(function* () {
          const client = yield* LocalClient;
          const revision = yield* client.openDocument(signed);
          return yield* client.verifyPdf(revision);
        }).pipe(Effect.provide(localClientLayer(() => worker)));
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
        const canvas = yield* waitFor(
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

        const tool = yield* waitFor(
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
          return waitFor(host, () => {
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
