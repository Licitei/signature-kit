import { localClientLayer } from "@signature-kit/browser/client";
import { BrowserHost } from "effect/ui/html";
import { Effect, Layer, Ref } from "effect";
import { expect, it } from "vitest";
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

const waitFor = (check: () => boolean) =>
  Effect.promise(() => expect.poll(check, { timeout: 30000 }).toBe(true));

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
        yield* waitFor(() => root.querySelector("[data-demo-retry]") !== null);
        const run = root.querySelector<HTMLButtonElement>("[data-demo-run]");
        expect(run?.disabled).toBe(true);
        expect(root.querySelector("[data-demo-status]")?.textContent).toContain(
          "Não foi possível iniciar",
        );
        root.querySelector<HTMLButtonElement>("[data-demo-next]")?.click();
        yield* waitFor(() =>
          (root.querySelector("[data-demo-label]")?.textContent ?? "").includes("2 / 4"),
        );
        root.querySelector<HTMLButtonElement>("[data-demo-retry]")?.click();
        yield* waitFor(() =>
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
          }),
          signerClientLayer,
        );
        const root = yield* host;
        yield* Layer.build(
          BrowserHost.mount(withSignerClient(client), { preset: "rapida", files: [] }, root, {
            head: false,
          }),
        );
        yield* waitFor(() => root.querySelector("[data-signer-unavailable]") !== null);
        expect(root.querySelector("input[name=pfx]")).toBeNull();
        const retry = Array.from(root.querySelectorAll("button")).find(
          (button) => button.textContent?.includes("Tentar novamente") === true,
        );
        if (retry === undefined) return expect.fail("Missing signer retry");
        retry.click();
        yield* waitFor(
          () =>
            root.querySelector("[data-signer-unavailable]") === null &&
            root.querySelector("[data-signer]") !== null,
        );
        expect(yield* Ref.get(attempts)).toBe(2);
      }),
    ).pipe(Effect.timeout("60 seconds")),
  );
}, 65000);
