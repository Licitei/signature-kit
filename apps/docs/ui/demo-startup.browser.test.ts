import { lifecycleLayer, localClientLayer } from "@signature-kit/browser/client";
import { BrowserHost } from "effect/ui/html";
import { Effect, Layer, Ref } from "effect";
import { expect, it } from "vitest";
import pdfUrl from "../../../crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf?inline";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { docsClientLayer } from "./docs-client";
import { withHomeDemoEngine } from "./home-demo";
import { homeDemoEngine } from "./home-demo-engine";
import { withSignerClient } from "./signer/component";
import { signerClientLayer } from "./signer/engine";

const unavailableWorker = (): Worker => {
  throw new Error("Workers are unavailable");
};

const host = Effect.acquireRelease(
  Effect.sync(() => document.body.appendChild(document.createElement("div"))),
  (element) => Effect.sync(() => element.remove()),
);

const failingFirst = <A, E>(
  attempts: Ref.Ref<number>,
  failing: Layer.Layer<A, E>,
  working: Layer.Layer<A, E>,
) =>
  Layer.unwrap(
    Ref.getAndUpdate(attempts, (count) => count + 1).pipe(
      Effect.map((count) => (count === 0 ? failing : working)),
    ),
  );

const load = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer());

const waitFor = (message: string, check: () => boolean) =>
  Effect.promise(() => expect.poll(check, { timeout: 30000, message }).toBe(true));

it("keeps the home demo usable when its worker fails to start and retries on request", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const engine = failingFirst(
          attempts,
          homeDemoEngine(localClientLayer(unavailableWorker)),
          homeDemoEngine(docsClientLayer),
        );
        const root = yield* host;
        yield* Layer.build(
          BrowserHost.mount(withHomeDemoEngine(engine), {}, root, { head: false }),
        );
        yield* waitFor(
          "home demo retry offered",
          () => root.querySelector("[data-demo-retry]") !== null,
        );
        const run = root.querySelector<HTMLButtonElement>("[data-demo-run]");
        expect(run?.disabled).toBe(true);
        expect(root.querySelector("[data-demo-status]")?.textContent).toContain(
          "Não foi possível iniciar",
        );
        root.querySelector<HTMLButtonElement>("[data-demo-next]")?.click();
        yield* waitFor("navigation while unavailable", () =>
          (root.querySelector("[data-demo-label]")?.textContent ?? "").includes("2 / 4"),
        );
        root.querySelector<HTMLButtonElement>("[data-demo-retry]")?.click();
        yield* waitFor("examples after retry", () =>
          (root.querySelector("[data-demo-status]")?.textContent ?? "").includes(
            "Exemplos prontos",
          ),
        );
        expect(yield* Ref.get(attempts)).toBe(2);
        expect(root.querySelector("[data-demo-retry]")).toBeNull();
        expect(root.querySelector<HTMLAnchorElement>("[data-demo-download]")?.href).toMatch(
          /^blob:/,
        );
      }),
    ).pipe(Effect.timeout("60 seconds")),
  );
}, 65000);

it("shows a retry instead of signer controls when the signing workers fail to start", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const client = failingFirst(
          attempts,
          localClientLayer({
            createSignerWorker: unavailableWorker,
            createToolsWorker: unavailableWorker,
          }).pipe(Layer.provideMerge(lifecycleLayer)),
          signerClientLayer,
        );
        const [pdf, pfx] = yield* Effect.promise(() => Promise.all([load(pdfUrl), load(ecpfUrl)]));
        const file = new File([pdf], "contrato.pdf", { type: "application/pdf" });
        const root = yield* host;
        yield* Layer.build(
          BrowserHost.mount(withSignerClient(client), { preset: "rapida", files: [file] }, root, {
            head: false,
          }),
        );
        yield* waitFor(
          "signer retry offered",
          () => root.querySelector("[data-signer-unavailable]") !== null,
        );
        expect(root.querySelector("#signer-certificate")).toBeNull();
        const retry = Array.from(root.querySelectorAll("button")).find(
          (button) => button.textContent?.includes("Tentar novamente") === true,
        );
        if (retry === undefined) return expect.fail("Missing signer retry");
        retry.click();
        yield* waitFor(
          "certificate input after retry",
          () => root.querySelector("#signer-certificate") !== null,
        );
        expect(root.querySelector("[data-signer-unavailable]")).toBeNull();
        const certificate = root.querySelector<HTMLInputElement>("#signer-certificate");
        const password = root.querySelector<HTMLInputElement>("#signer-password");
        const form = root.querySelector<HTMLFormElement>('form[aria-label="Certificado"]');
        if (certificate === null || password === null || form === null)
          return expect.fail("Missing certificate form");
        const transfer = new DataTransfer();
        transfer.items.add(new File([pfx], "certificate.p12"));
        certificate.files = transfer.files;
        certificate.dispatchEvent(new Event("change", { bubbles: true }));
        password.value = "changeit";
        form.requestSubmit();
        yield* waitFor(
          "certificate loaded",
          () => (root.querySelector("[data-signer-identity]")?.textContent ?? "") !== "",
        );
        yield* waitFor(
          "PDF from props previewed without choosing it again",
          () => root.querySelector("[data-signer]")?.getAttribute("data-signer-ready") === "true",
        );
        const sign = Array.from(
          root.querySelectorAll<HTMLButtonElement>('section[aria-label="Assinar"] button'),
        ).find((button) => button.textContent?.includes("Assinar") === true);
        expect(sign?.disabled).toBe(false);
        expect(yield* Ref.get(attempts)).toBe(2);
      }),
    ).pipe(Effect.timeout("60 seconds")),
  );
}, 65000);
