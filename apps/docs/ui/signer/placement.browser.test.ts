import { Router } from "@effect/ui";
import { BrowserHost } from "@effect/ui/html";
import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import { component as pdfComponent, renderDocument } from "@signature-kit/engine/pdf-ui";
import { findAnchors, pdfToViewer } from "@signature-kit/engine/placement";
import type {
  PlacementBox,
  PlacementContext,
  PlacementPage,
} from "@signature-kit/engine/placement";
import { Effect, Layer, Schema } from "effect";
import { expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import ecpfUrl from "../../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import { App } from "../App";
import { AppRoute } from "../routes";

const createWorker = () =>
  new Worker(new URL("../compose-worker.ts", import.meta.url), { type: "module" });

const withClient = <A, E>(effect: Effect.Effect<A, E, LocalClient>) =>
  Effect.gen(function* () {
    const worker = yield* Effect.acquireRelease(Effect.sync(createWorker), (created) =>
      Effect.sync(() => created.terminate()),
    );
    return yield* effect.pipe(Effect.provide(localClientLayer(() => worker)));
  });

const body =
  "Cláusula primeira. As partes acordam a prestação dos serviços descritos neste contrato, pelo prazo e pelas condições aqui definidos.";

const Contract = pdfComponent({
  name: "PlacementContract",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.document(
      h.page.children(
        h.text.children(body),
        h.text.children(body),
        h.view.style({ height: 180 }),
        h.text.children("______________________________"),
        h.text.children("Assinatura do contratante"),
      ),
    ),
});

const composeContract = withClient(
  Effect.gen(function* () {
    const client = yield* LocalClient;
    const document = yield* renderDocument(Contract, {});
    const revision = yield* client.composePdf({ document });
    const bytes = yield* client.exportDocument(revision.handle);
    const context = yield* client.pdfPlacementContext(revision);
    return { bytes, context };
  }),
);

const signedField = (bytes: Uint8Array) =>
  withClient(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const revision = yield* client.openDocument(bytes);
      const verification = yield* client.verifyPdf(revision);
      const context = yield* client.pdfPlacementContext(revision);
      return {
        verification,
        field: context.fields.find((field) => field.name === "SignatureKit" && field.signed),
      };
    }),
  );

const load = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer());

const mount = (url: string) =>
  Effect.gen(function* () {
    const host = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (element) => Effect.sync(() => element.remove()),
    );
    const router = Router.memory({ routes: AppRoute, url });
    yield* Layer.build(
      BrowserHost.mount(App, Router.props(AppRoute), host, { head: false }).pipe(
        Layer.provide(router),
      ),
    );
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

const required = <A>(value: A | null | undefined, name: string): A =>
  value === null || value === undefined ? expect.fail(`Missing ${name}`) : value;

const rectOf = (panel: HTMLElement): PlacementBox => {
  const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = required(
    panel.querySelector<HTMLElement>("[data-signer-marker]")?.dataset.signerRect,
    "marker rect",
  )
    .split(" ")
    .map(Number);
  return [x0, y0, x1, y1];
};

const statusOf = (panel: HTMLElement) =>
  panel.querySelector("#signer-placement-status")?.textContent ?? "";

const screen = (panel: HTMLElement, page: PlacementPage) => {
  const bounds = required(
    panel.querySelector<HTMLElement>("[data-signer-page]"),
    "page",
  ).getBoundingClientRect();
  const zoom = bounds.width / pdfToViewer(page, { zoom: 1 }, page.cropBox).width;
  return { bounds, zoom };
};

const centerOnScreen = (panel: HTMLElement, page: PlacementPage, rect: PlacementBox) => {
  const { bounds, zoom } = screen(panel, page);
  const view = pdfToViewer(page, { zoom }, rect);
  return { x: bounds.left + view.x + view.width / 2, y: bounds.top + view.y + view.height / 2 };
};

const pointer = (
  type: string,
  point: { readonly x: number; readonly y: number },
  buttons: number,
) =>
  new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 7,
    isPrimary: true,
    button: 0,
    buttons,
    clientX: point.x,
    clientY: point.y,
  });

const nextFrame = Effect.promise(() => new Promise((resolve) => requestAnimationFrame(resolve)));

const dragMarker = (
  panel: HTMLElement,
  page: PlacementPage,
  to: { readonly x: number; readonly y: number },
) =>
  Effect.gen(function* () {
    const target = required(panel.querySelector("[data-signer-page]"), "page");
    const from = centerOnScreen(panel, page, rectOf(panel));
    target.dispatchEvent(pointer("pointerdown", from, 1));
    yield* nextFrame;
    target.dispatchEvent(
      pointer("pointermove", { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }, 1),
    );
    yield* nextFrame;
    target.dispatchEvent(pointer("pointermove", to, 1));
    yield* nextFrame;
    target.dispatchEvent(pointer("pointerup", to, 0));
    yield* nextFrame;
  });

const pageOf = (context: PlacementContext) => required(context.pages[0], "page geometry");

it("drags, snaps, resizes and signs where the stamp is shown", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const [pfx, composed] = yield* Effect.all([
          Effect.promise(() => load(ecpfUrl)),
          composeContract,
        ]);
        const page = pageOf(composed.context);
        const line = required(
          findAnchors(composed.context).find((anchor) => anchor.kind === "signatureLine"),
          "signature line",
        );
        const paragraph = required(
          composed.context.text.find((item) => item.text.includes("Cláusula")),
          "body text",
        );
        const host = yield* mount("/assine-documentos-gratis");
        yield* waitFor(() => host.querySelector("[data-signer]"), 30000);
        const panel = required(host.querySelector<HTMLElement>("[data-signer]"), "signer");
        const complete = required(
          Array.from(panel.querySelectorAll<HTMLElement>('[role="tab"]')).find((tab) =>
            tab.textContent?.includes("Completa"),
          ),
          "Completa tab",
        );
        yield* Effect.promise(() => userEvent.click(complete));
        choose(panel.querySelector<HTMLInputElement>("#signer-certificate"), [
          new File([new Uint8Array(pfx)], "certificate.p12"),
        ]);
        const password = required(
          panel.querySelector<HTMLInputElement>("#signer-password"),
          "password",
        );
        password.value = "changeit";
        required(
          panel.querySelector<HTMLFormElement>('form[aria-label="Certificado"]'),
          "certificate form",
        ).requestSubmit();
        yield* waitFor(() => panel.querySelector("[data-signer-identity]")?.textContent ?? "");
        choose(panel.querySelector<HTMLInputElement>("#signer-documents"), [
          new File([new Uint8Array(composed.bytes)], "contrato.pdf", { type: "application/pdf" }),
        ]);
        yield* waitFor(() => panel.querySelector("[data-signer-marker]"));

        yield* dragMarker(panel, page, centerOnScreen(panel, page, paragraph.rect));
        yield* Effect.promise(() =>
          expect.poll(() => statusOf(panel)).toContain("Sobrepõe texto do documento"),
        );
        expect(panel.querySelector("[data-signer-page]")?.getAttribute("aria-label")).toContain(
          "Sobrepõe texto do documento",
        );

        const stamp = rectOf(panel);
        const height = stamp[3] - stamp[1];
        const lineView = pdfToViewer(page, { zoom: 1 }, line.rect);
        const { bounds, zoom } = screen(panel, page);
        yield* dragMarker(panel, page, {
          x: bounds.left + (lineView.x + lineView.width / 2 + 6) * zoom,
          y: bounds.top + (lineView.y + lineView.height * 0.8 - height / 2 - 4) * zoom,
        });
        yield* Effect.promise(() =>
          expect
            .poll(
              () => panel.querySelector<HTMLElement>("[data-signer-marker]")?.dataset.signerSnap,
            )
            .toBe("signatureLine"),
        );
        expect(statusOf(panel)).toContain("Encaixado na linha de assinatura");
        const snapped = rectOf(panel);
        const snappedView = pdfToViewer(page, { zoom: 1 }, snapped);
        expect(snappedView.x + snappedView.width / 2).toBeCloseTo(
          lineView.x + lineView.width / 2,
          6,
        );

        required(panel.querySelector<HTMLElement>("[data-signer-page]"), "page").focus();
        yield* Effect.promise(() => userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}"));
        yield* Effect.promise(() =>
          expect
            .poll(() => rectOf(panel)[2] - rectOf(panel)[0])
            .toBeGreaterThan(snapped[2] - snapped[0] + 1),
        );
        const grown = rectOf(panel);
        const width = grown[2] - grown[0];
        expect(width).toBeCloseTo(snapped[2] - snapped[0] + 2, 6);
        expect(width / (grown[3] - grown[1])).toBeCloseTo(
          (snapped[2] - snapped[0]) / (snapped[3] - snapped[1]),
          6,
        );

        yield* Effect.promise(() =>
          expect.poll(() => panel.dataset.signerReady, { timeout: 60000 }).toBe("true"),
        );
        const sign = required(
          Array.from(
            panel.querySelectorAll<HTMLButtonElement>('section[aria-label="Assinar"] button'),
          ).find((button) => button.textContent?.trim().endsWith("Assinar")),
          "sign button",
        );
        yield* Effect.promise(() => userEvent.click(sign));
        yield* waitFor(
          () => panel.querySelector<HTMLAnchorElement>("[data-signer-result] a[download]")?.href,
        );
        const link = required(
          panel.querySelector<HTMLAnchorElement>("[data-signer-result] a[download]"),
          "signed download",
        );
        const signed = yield* Effect.promise(() => load(link.href));
        const { verification, field } = yield* signedField(signed);
        expect(verification.signatures.at(-1)?.integrity).toBe("valid");
        const widget = required(field, "signed widget");
        expect(widget.page).toBe(0);
        widget.rect.forEach((value, index) => {
          expect(Math.abs(value - (grown[index] ?? Number.NaN))).toBeLessThanOrEqual(0.01);
        });
      }),
    ).pipe(Effect.timeout("170 seconds")),
  );
}, 175000);
