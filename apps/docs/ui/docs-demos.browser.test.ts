import { Router } from "effect/ui";
import { BrowserHost } from "effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import { Effect, Exit, Layer, Option, Ref, Scope } from "effect";
import { expect, it } from "vitest";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { App } from "./App";
import type { HeldBatch } from "./batch-demo";
import { HeldContractBatch, withBatchClient } from "./batch-demo";
import { docsClientLayer } from "./docs-client";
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

const prepareContracts = (host: HTMLElement) =>
  Effect.gen(function* () {
    const pfx = yield* Effect.promise(() =>
      fetch(ecpfUrl).then((response) => response.arrayBuffer()),
    );
    yield* waitFor(
      () => host.querySelector("#batch-certificate"),
      (element) => element !== null,
    );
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
  });

it("prepares, reviews and signs the contract batch from the batch docs page", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* mount("/docs/signing/batch");
        yield* prepareContracts(host);
        expect(host.querySelector("#batch-password")).toBeNull();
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

it("releases the demo batch and its session on restart and when the demo goes away", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(docsClientLayer);
        const client = yield* Effect.service(LocalClient).pipe(Effect.provide(context));
        const held = yield* Ref.make(Option.none<HeldBatch>());
        const host = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (element) => Effect.sync(() => element.remove()),
        );
        const scope = yield* Scope.fork(yield* Effect.scope);
        yield* Layer.buildWithScope(
          BrowserHost.mount(
            withBatchClient(
              Layer.succeed(LocalClient, client),
              Layer.succeed(HeldContractBatch, held),
            ),
            {},
            host,
            { head: false },
          ),
          scope,
        );
        const current = Ref.get(held).pipe(
          Effect.map(Option.getOrElse(() => expect.fail("No batch held"))),
        );
        const alive = ({ batchId, session }: Effect.Success<typeof current>) =>
          Effect.all([
            client.batchSnapshot(batchId).pipe(Effect.isSuccess),
            client.pdfStampFacts(session).pipe(Effect.isSuccess),
          ]);
        yield* prepareContracts(host);
        const first = yield* current;
        expect(yield* alive(first)).toEqual([true, true]);
        button(host, "Assinar selecionados")?.click();
        yield* waitFor(
          () => button(host, "Assinar outro lote"),
          (control) => control !== undefined,
          60000,
        );
        expect(yield* alive(first)).toEqual([true, true]);
        button(host, "Assinar outro lote")?.click();
        yield* waitFor(
          () => Ref.getUnsafe(held),
          (value) => Option.isNone(value),
        );
        yield* alive(first).pipe(
          Effect.repeat({ until: (parts) => parts.every((part) => !part) }),
          Effect.timeout("30 seconds"),
        );
        yield* prepareContracts(host);
        const second = yield* current;
        expect(yield* alive(second)).toEqual([true, true]);
        yield* Scope.close(scope, Exit.void);
        expect(yield* alive(second)).toEqual([false, false]);
      }),
    ),
  );
}, 120_000);
