import { Router } from "effect/ui";
import { BrowserHost } from "effect/ui/html";
import { Effect, Layer } from "effect";
import { expect, it } from "vitest";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { App } from "./App";
import { AppRoute } from "./routes";

const mount = (url: string) =>
  Effect.gen(function* () {
    const host = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (element) => Effect.sync(() => element.remove()),
    );
    const Main = BrowserHost.mount(App, Router.props(AppRoute), host, { head: false }).pipe(
      Layer.provide(Router.memory({ routes: AppRoute, url })),
    );
    yield* Layer.build(Main);
    return host;
  });

const waitFor = <A>(read: () => A, check: (value: A) => boolean, timeout = 30000) =>
  Effect.promise(() => expect.poll(() => check(read()), { timeout }).toBe(true));

const button = (root: Element, label: string) =>
  Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (candidate) => candidate.textContent?.includes(label) === true,
  );

const painted = (canvas: HTMLCanvasElement) =>
  canvas.width > 0 && canvas.height > 0 && (canvas.width !== 300 || canvas.height !== 150);

it("composes and paints the selected template from the compose docs page", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* mount("/docs/pdf/compose");
        const canvases = () =>
          Array.from(host.querySelectorAll<HTMLCanvasElement>("[data-compose-preview] canvas"));
        yield* waitFor(canvases, (list) => list.length === 2 && list.every(painted));
        const receipt = button(host, "Recibo");
        if (receipt === undefined) return expect.fail("Missing receipt template button");
        receipt.click();
        yield* waitFor(canvases, (list) => list.length === 1 && list.every(painted));
        expect(receipt.getAttribute("aria-pressed")).toBe("true");
      }),
    ),
  );
}, 60_000);

it("prepares, reviews and signs the contract batch from the batch docs page", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* mount("/docs/signing/batch");
        const pfx = yield* Effect.promise(() =>
          fetch(ecpfUrl).then((response) => response.arrayBuffer()),
        );
        const demo = () => host.querySelector("[data-batch-demo]");
        yield* waitFor(demo, (element) => element !== null);
        const certificate = host.querySelector<HTMLInputElement>("#batch-certificate");
        const password = host.querySelector<HTMLInputElement>("#batch-password");
        if (certificate === null || password === null) return expect.fail("Missing batch inputs");
        const files = new DataTransfer();
        files.items.add(new File([new Uint8Array(pfx)], "certificate.p12"));
        certificate.files = files.files;
        certificate.dispatchEvent(new Event("change", { bubbles: true }));
        password.value = "changeit";
        password.dispatchEvent(new Event("input", { bubbles: true }));
        const prepare = () => button(host, "Preparar três contratos");
        yield* waitFor(prepare, (control) => control !== undefined && !control.disabled);
        prepare()?.click();
        const previews = () =>
          Array.from(host.querySelectorAll<HTMLCanvasElement>("[data-batch-demo] canvas"));
        yield* waitFor(previews, (list) => list.length === 3 && list.every(painted), 60000);
        expect(password.isConnected).toBe(false);
        button(host, "Assinar selecionados")?.click();
        const downloads = () =>
          Array.from(host.querySelectorAll("[data-batch-demo] button")).filter((control) =>
            control.textContent?.startsWith("Baixar"),
          );
        yield* waitFor(downloads, (list) => list.length === 3, 60000);
        expect(host.querySelector("[data-batch-demo] [role=alert]")).toBeNull();
      }),
    ),
  );
}, 120_000);
