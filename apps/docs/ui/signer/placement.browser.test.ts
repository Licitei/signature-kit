import { Router } from "effect/ui";
import { BrowserHost } from "effect/ui/html";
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
        h.textField.name("SignatureKit").style({ height: 22, width: 200, margin: [40, 0, 0, 0] }),
      ),
    ),
});

const composeContract = withClient(
  Effect.gen(function* () {
    const client = yield* LocalClient;
    const document = yield* renderDocument(Contract, {});
    const revision = yield* client.composeDocument({ document });
    const bytes = yield* client.exportDocument(revision.handle);
    const context = yield* client.pdfPlacementContext(revision);
    return { bytes, context };
  }),
);

const holderName = "SignatureKit synthetic e-CPF";

const Signatories = pdfComponent({
  name: "PlacementSignatories",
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
        h.view.style({ height: 90 }),
        h.view.style({ width: 220, borderTopWidth: 0.8, borderColor: "ink" }),
        h.text.children("Maria Aparecida Souza"),
        h.text.children("Contratada"),
        h.view.style({ height: 110 }),
        h.view.style({ width: 220, borderTopWidth: 0.8, borderColor: "ink" }),
        h.text.children(holderName),
        h.text.children("Contratante"),
      ),
    ),
});

const composeSignatories = withClient(
  Effect.gen(function* () {
    const client = yield* LocalClient;
    const document = yield* renderDocument(Signatories, {});
    const revision = yield* client.composeDocument({ document });
    const bytes = yield* client.exportDocument(revision.handle);
    const context = yield* client.pdfPlacementContext(revision);
    return { bytes, context };
  }),
);

const signedField = (bytes: Uint8Array) =>
  withClient(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const revision = yield* client.openDocument(bytes, { transfer: false });
      const verification = yield* client.verifyPdf(revision);
      const context = yield* client.pdfPlacementContext(revision);
      return { verification, fields: context.fields };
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

const centerOnPage = (panel: HTMLElement, page: PlacementPage, rect: PlacementBox) => {
  const { zoom } = screen(panel, page);
  const view = pdfToViewer(page, { zoom }, rect);
  return { x: view.x + view.width / 2, y: view.y + view.height / 2 };
};

const dragMarker = (
  panel: HTMLElement,
  page: PlacementPage,
  to: { readonly x: number; readonly y: number },
  target?: Element,
) => {
  const element = required(panel.querySelector("[data-signer-page]"), "page");
  return Effect.promise(() =>
    userEvent.dragAndDrop(element, target ?? element, {
      sourcePosition: centerOnPage(panel, page, rectOf(panel)),
      targetPosition: to,
    }),
  );
};

const loadCertificate = (panel: HTMLElement, pfx: Uint8Array) =>
  Effect.gen(function* () {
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
    yield* Effect.promise(() =>
      expect
        .poll(() => panel.querySelector("#signer-status")?.textContent ?? "", { timeout: 60000 })
        .toMatch(/Certificado carregado|Prévia pronta/u),
    );
  });

const waitReady = (panel: HTMLElement) =>
  Effect.promise(() =>
    expect.poll(() => panel.dataset.signerReady, { timeout: 60000 }).toBe("true"),
  );

const signedDownload = (panel: HTMLElement) =>
  Effect.gen(function* () {
    yield* waitReady(panel);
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
    return yield* Effect.promise(() => load(link.href));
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
        yield* loadCertificate(panel, pfx);
        choose(panel.querySelector<HTMLInputElement>("#signer-documents"), [
          new File([new Uint8Array(composed.bytes)], "contrato.pdf", { type: "application/pdf" }),
        ]);
        yield* Effect.promise(() =>
          expect
            .poll(
              () =>
                panel.querySelector("[data-signer-marker]") === null
                  ? (panel.querySelector("#signer-status")?.textContent ?? "")
                  : "placed",
              { timeout: 60000 },
            )
            .toBe("placed"),
        );

        yield* waitReady(panel);
        yield* dragMarker(panel, page, centerOnPage(panel, page, paragraph.rect));
        yield* Effect.promise(() =>
          expect.poll(() => statusOf(panel)).toContain("Sobrepõe texto do documento"),
        );
        expect(panel.querySelector("[data-signer-page]")?.getAttribute("aria-label")).toContain(
          "Sobrepõe texto do documento",
        );

        const stamp = rectOf(panel);
        const height = stamp[3] - stamp[1];
        const lineView = pdfToViewer(page, { zoom: 1 }, line.rect);
        const { zoom } = screen(panel, page);
        yield* dragMarker(panel, page, {
          x: (lineView.x + lineView.width / 2 + 6) * zoom,
          y: (lineView.y + lineView.height * 0.8 - height / 2 + 2) * zoom,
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

        const signed = yield* signedDownload(panel);
        const first = yield* signedField(signed);
        expect(first.verification.signatures.at(-1)?.integrity).toBe("valid");
        const widget = required(
          first.fields.find((field) => field.name === "SignatureKit-2" && field.signed),
          "signed widget",
        );
        expect(widget.page).toBe(0);
        widget.rect.forEach((value, index) => {
          expect(Math.abs(value - (grown[index] ?? Number.NaN))).toBeLessThanOrEqual(0.01);
        });

        yield* loadCertificate(panel, pfx);
        choose(panel.querySelector<HTMLInputElement>("#signer-documents"), [
          new File([new Uint8Array(signed)], "contrato-assinado.pdf", {
            type: "application/pdf",
          }),
        ]);
        yield* waitReady(panel);
        const legend = required(
          panel.querySelector('section[aria-label="Posição e carimbo"] h3'),
          "placement legend",
        );
        yield* dragMarker(panel, page, { x: 4, y: 4 }, legend);
        yield* waitReady(panel);
        const resigned = yield* signedField(yield* signedDownload(panel));
        expect(resigned.verification.signatures).toHaveLength(2);
        expect(
          resigned.verification.signatures.every((signature) => signature.integrity === "valid"),
        ).toBe(true);
        expect(
          resigned.fields
            .filter((field) => field.signed)
            .map((field) => field.name)
            .toSorted(),
        ).toEqual(["SignatureKit-2", "SignatureKit-3"]);
      }),
    ).pipe(Effect.timeout("240 seconds")),
  );
}, 245000);

const ruleLines = (context: PlacementContext) =>
  context.rules
    .filter((rule) => rule.rect[2] - rule.rect[0] >= 150 && rule.rect[3] - rule.rect[1] <= 3)
    .toSorted((left, right) => right.rect[1] - left.rect[1]);

const markerOf = (panel: HTMLElement) => panel.querySelector<HTMLElement>("[data-signer-marker]");

const boxOf = (value: string | undefined, name: string): PlacementBox => {
  const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = required(value, name).split(" ").map(Number);
  return [x0, y0, x1, y1];
};

const expectOnLine = (stamp: PlacementBox, line: PlacementBox) => {
  expect((stamp[0] + stamp[2]) / 2).toBeCloseTo((line[0] + line[2]) / 2, 1);
  expect(Math.abs(stamp[1] - line[3])).toBeLessThanOrEqual(4);
  expect(stamp[1]).toBeGreaterThanOrEqual(line[1]);
};

it("places the certificate holder on the line captioned with their name and signs there", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const [pfx, composed] = yield* Effect.all([
          Effect.promise(() => load(ecpfUrl)),
          composeSignatories,
        ]);
        const [other, holder] = ruleLines(composed.context);
        const otherLine = required(other, "first signature line").rect;
        const holderLine = required(holder, "holder signature line").rect;
        const host = yield* mount("/assine-documentos-gratis");
        yield* waitFor(() => host.querySelector("[data-signer]"), 30000);
        const panel = required(host.querySelector<HTMLElement>("[data-signer]"), "signer");
        const complete = required(
          Array.from(panel.querySelectorAll<HTMLElement>('[role="tab"]')).find((tab) =>
            tab.textContent?.includes("Completa"),
          ),
          "Completa tab",
        );
        yield* Effect.promise(() =>
          expect
            .poll(async () => {
              if (complete.getAttribute("aria-selected") !== "true")
                await userEvent.click(complete);
              return panel.querySelector('section[aria-label="Posição e carimbo"]') !== null;
            })
            .toBe(true),
        );
        choose(panel.querySelector<HTMLInputElement>("#signer-documents"), [
          new File([new Uint8Array(composed.bytes)], "partes.pdf", { type: "application/pdf" }),
        ]);
        yield* waitFor(() => markerOf(panel)?.querySelector("[data-signer-auto]"));
        expect(
          markerOf(panel)?.querySelector("[data-signer-auto]")?.getAttribute("data-signer-auto"),
        ).toBe("documentOrder");
        expectOnLine(rectOf(panel), otherLine);

        yield* loadCertificate(panel, pfx);
        const automatic = required(
          Array.from(panel.querySelectorAll<HTMLButtonElement>("button")).find(
            (button) => button.textContent?.trim() === "Posicionar automaticamente",
          ),
          "automatic placement button",
        );
        yield* Effect.promise(() => userEvent.click(automatic));
        yield* Effect.promise(() =>
          expect
            .poll(() =>
              markerOf(panel)
                ?.querySelector("[data-signer-auto]")
                ?.getAttribute("data-signer-auto"),
            )
            .toBe("nameMatch"),
        );
        const stamp = rectOf(panel);
        expectOnLine(stamp, holderLine);
        const badge = required(
          markerOf(panel)?.querySelector<HTMLElement>("[data-signer-auto]"),
          "confidence badge",
        );
        expect(badge.textContent).toMatch(/^\d{1,3}% · pelo nome$/u);
        expect(badge.getBoundingClientRect().width).toBeGreaterThan(0);
        expect(statusOf(panel)).toContain("Posicionado automaticamente");
        expect(statusOf(panel)).not.toContain("Sobrepõe texto do documento");
        const ghost = required(
          panel.querySelector<HTMLElement>('[data-signer-ghost="1"]'),
          "ghost of the second signer",
        );
        expect(ghost.textContent).toMatch(/^Signatário 2 · \d{1,3}%$/u);
        expectOnLine(boxOf(ghost.dataset.signerRect, "ghost rect"), otherLine);
        yield* waitReady(panel);

        const signed = yield* signedDownload(panel);
        const result = yield* signedField(signed);
        expect(result.verification.signatures).toHaveLength(1);
        expect(result.verification.signatures[0]?.integrity).toBe("valid");
        const widget = required(
          result.fields.find((field) => field.name === "SignatureKit" && field.signed),
          "signed widget",
        );
        expect(widget.page).toBe(0);
        widget.rect.forEach((value, index) => {
          expect(Math.abs(value - (stamp[index] ?? Number.NaN))).toBeLessThanOrEqual(0.01);
        });
      }),
    ).pipe(Effect.timeout("240 seconds")),
  );
}, 245000);
