import { Command, Component, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Effect, Exit, Schema } from "effect";
import { captureDocsEvent } from "./analytics";
import { landing } from "./styles/landing";
import { shell } from "./styles/shell";
import { cx } from "./styles";

const names = ["Contrato de serviços", "Aditivo contratual", "Procuração", "Termo de adesão"];
const demoIndexes = [0, 1, 2, 3];

export const DemoMount = Mount.make("DemoMount", { args: {} }, (element: HTMLElement) =>
  Effect.sync(() => {
    const variants = ["line", "field", "witnessed", "initials"] satisfies (
      | "line"
      | "field"
      | "witnessed"
      | "initials"
    )[];
    const preview = element.querySelector<HTMLImageElement>("[data-demo-preview]");
    const status = element.querySelector<HTMLElement>("[data-demo-status]");
    const download = element.querySelector<HTMLAnchorElement>("[data-demo-download]");
    const run = element.querySelector<HTMLButtonElement>("[data-demo-run]");
    const reset = element.querySelector<HTMLButtonElement>("[data-demo-reset]");
    let active = Number(element.getAttribute("data-active") ?? "0");
    let generation = 0;
    let closed = false;
    let urls: string[] = [];
    let images: string[] = [];
    let controller: AbortController | undefined;
    const revoke = (items: string[]) => items.forEach((url) => URL.revokeObjectURL(url));
    const show = () => {
      const url = urls[active];
      const image = images[active];
      if (preview !== null && image !== undefined) {
        preview.src = image;
        preview.alt = `Prévia: ${names[active] ?? "exemplo"}`;
      }
      if (download !== null) {
        if (url === undefined) download.removeAttribute("href");
        else {
          download.href = url;
          download.download = `${names[active] ?? "example"}.pdf`;
        }
      }
    };
    const generate = (marked: boolean) => {
      const current = ++generation;
      controller?.abort();
      controller = new AbortController();
      const signal = controller.signal;
      if (status !== null) status.textContent = "Preparando exemplos…";
      if (run !== null) run.disabled = true;
      if (reset !== null) reset.disabled = true;
      const program = Effect.promise(() =>
        Promise.all([
          import("@signature-kit/browser/client"),
          import("@signature-kit/engine/compose"),
          import("@signature-kit/engine/rpc"),
        ]),
      ).pipe(
        Effect.flatMap(([{ LocalClient, localClientLayer }, composeDsl, { LocalError }]) => {
          const {
            Badge,
            Document,
            Heading,
            Page,
            Paragraph,
            Row,
            Rule,
            SignatureField,
            Stack,
            Text,
          } = composeDsl;
          const label = (text: string) =>
            Text(text, {
              color: "accent",
              fontSize: "caption",
              fontWeight: 700,
              letterSpacing: 1.1,
            });
          const small = (text: string) => Text(text, { fontSize: "small", color: "muted" });
          const signatureLine = (caption: string, name: string) =>
            Stack([Rule({ background: "accent" }), label(caption), small(name)], {
              gap: 5,
              grow: 1,
            });
          const signatureArea = (variant: (typeof variants)[number]) => {
            const nodes =
              variant === "line"
                ? [signatureLine("Assinatura do contratante", "Nome completo")]
                : variant === "field"
                  ? [
                      SignatureField("assinatura-contratante", {
                        height: 52,
                        background: "paper",
                        borderRadius: 4,
                      }),
                      label("Assinatura do contratante"),
                      small("Nome completo"),
                    ]
                  : variant === "witnessed"
                    ? [
                        Row(
                          [
                            signatureLine("Contratante", "Nome completo"),
                            signatureLine("Testemunha", "Nome completo"),
                          ],
                          { gap: 24 },
                        ),
                      ]
                    : [
                        Row(
                          [
                            signatureLine("Rubrica", "Iniciais"),
                            signatureLine("Rubrica", "Iniciais"),
                            signatureLine("Rubrica", "Iniciais"),
                          ],
                          { gap: 24 },
                        ),
                      ];
            return Stack([...(marked ? [Badge("MARCA ILUSTRATIVA")] : []), ...nodes], {
              gap: 8,
              margin: [32, 0, 0, 0],
            });
          };
          const demonstrativeDocument = (variant: (typeof variants)[number], title: string) =>
            Document(
              Page([
                Heading(title),
                Paragraph(
                  "Documento demonstrativo. Este conteúdo é apenas um exemplo visual. Nenhuma assinatura digital é aplicada e nenhum certificado é usado.",
                  { textAlign: "justify" },
                ),
                Paragraph(
                  "As partes acordam os termos deste documento de exemplo, que serve apenas para mostrar onde a assinatura seria posicionada em contratos comuns.",
                  { textAlign: "justify" },
                ),
                signatureArea(variant),
              ]),
            );
          const pageBlob = (page: {
            readonly width: number;
            readonly height: number;
            readonly bitmap: ImageBitmap;
          }) =>
            Effect.acquireUseRelease(
              Effect.succeed(page.bitmap),
              (bitmap) =>
                Effect.tryPromise({
                  try: async () => {
                    const canvas = document.createElement("canvas");
                    canvas.width = page.width;
                    canvas.height = page.height;
                    const context = canvas.getContext("2d");
                    if (context === null)
                      return await Promise.reject(new LocalError({ code: "canvasUnavailable" }));
                    context.drawImage(bitmap, 0, 0);
                    return await new Promise<Blob>((resolve, reject) => {
                      canvas.toBlob((blob) => {
                        if (blob === null) reject(new LocalError({ code: "canvasUnavailable" }));
                        else resolve(blob);
                      }, "image/png");
                    });
                  },
                  catch: () => new LocalError({ code: "canvasUnavailable" }),
                }),
              (bitmap) => Effect.sync(() => bitmap.close()),
            );
          return Effect.gen(function* () {
            const client = yield* LocalClient;
            return yield* Effect.forEach(variants, (variant, index) =>
              Effect.acquireUseRelease(
                client.composeDocument({
                  document: demonstrativeDocument(variant, names[index] ?? "Example"),
                }),
                (revision) =>
                  Effect.gen(function* () {
                    const bytes = yield* client.exportDocument(revision.handle);
                    const pixels = yield* client.renderPage({
                      handle: revision.handle,
                      pageIndex: 0,
                      scale: 1.5,
                    });
                    const image = yield* pageBlob(pixels);
                    return { bytes, image };
                  }),
                (revision) => client.releaseDocument(revision.handle).pipe(Effect.ignore),
              ),
            );
          }).pipe(
            // [allow-provide: demo mounts its own browser client worker]
            Effect.provide(
              localClientLayer(
                () =>
                  new Worker(new URL("./compose-worker.ts", import.meta.url), { type: "module" }),
              ),
            ),
          );
        }),
      );
      // [allow-run: DOM mount launches the demo outside Effect evaluation]
      Effect.runPromiseExit(program, { signal }).then(
        (result) => {
          if (closed || current !== generation) return;
          if (Exit.isFailure(result)) {
            if (status !== null) status.textContent = "Não foi possível gerar os exemplos.";
          } else {
            const old = [...urls, ...images];
            urls = result.value.map(({ bytes }) =>
              URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "application/pdf" })),
            );
            images = result.value.map(({ image }) => URL.createObjectURL(image));
            show();
            revoke(old);
            if (status !== null)
              status.textContent = marked
                ? "Marcas ilustrativas aplicadas. Não são assinaturas digitais."
                : "Exemplos prontos, sem assinatura digital.";
          }
          if (run !== null) run.disabled = false;
          if (reset !== null) reset.disabled = false;
        },
        () => {
          if (closed || current !== generation) return;
          if (status !== null) status.textContent = "Não foi possível gerar os exemplos.";
          if (run !== null) run.disabled = false;
          if (reset !== null) reset.disabled = false;
        },
      );
    };
    let request = element.getAttribute("data-request");
    const observer = new MutationObserver(() => {
      active = Number(element.getAttribute("data-active") ?? "0");
      const nextRequest = element.getAttribute("data-request");
      if (nextRequest !== request) {
        request = nextRequest;
        generate(element.getAttribute("data-marked") === "true");
      }
      show();
    });
    observer.observe(element, {
      attributes: true,
      attributeFilter: ["data-active", "data-request", "data-marked"],
    });
    generate(element.getAttribute("data-marked") === "true");
    return () => {
      closed = true;
      generation++;
      controller?.abort();
      observer.disconnect();
      revoke([...urls, ...images]);
    };
  }).pipe(Effect.flatMap((dispose) => Effect.never.pipe(Effect.ensuring(Effect.sync(dispose))))),
);

export const HomeDemoMessage = UiSchema.TaggedEnum({
  PreviousRequested: {},
  NextRequested: {},
  MarkRequested: {},
  ResetRequested: {},
  DownloadRequested: {},
  TabSelected: { index: Schema.Int },
  TabKeyPressed: { key: Schema.String, index: Schema.Int },
});
export type HomeDemoMessage = typeof HomeDemoMessage.Type;

const RecordDemoEvent = Command.make(
  "RecordDemoEvent",
  { args: { action: Schema.Literals(["run", "reset", "download"]), index: Schema.Int } },
  ({ action, index }) =>
    Effect.sync(() => {
      if (action === "run") captureDocsEvent("auto_sign_demo_started", { document_count: 4 });
      if (action === "reset") captureDocsEvent("auto_sign_demo_reset", { document_count: 4 });
      if (action === "download")
        captureDocsEvent("auto_sign_demo_downloaded", {
          document_id: ["doc-contrato", "doc-aditivo", "doc-procuracao", "doc-adesao"][index],
          signed: false,
        });
      return Component.noop;
    }),
);

const HomeDemoDef = Html.component({
  name: "HomeDemo",
  props: Schema.Struct({}),
  model: Schema.Struct({
    active: Schema.Int,
    request: Schema.Int,
    marked: Schema.Boolean,
  }),
  message: HomeDemoMessage,
});

export const HomeDemo = HomeDemoDef.make({
  init: () => ({ active: 0, request: 0, marked: false }),
  update: {
    PreviousRequested: ($) => $.evolve({ active: (active) => (active + 3) % 4 }),
    NextRequested: ($) => $.evolve({ active: (active) => (active + 1) % 4 }),
    TabSelected: ($, { index }) => $.evolve({ active: index }),
    TabKeyPressed: ($, { key, index }) => {
      const next =
        key === "ArrowRight"
          ? (index + 1) % 4
          : key === "ArrowLeft"
            ? (index + 3) % 4
            : key === "Home"
              ? 0
              : key === "End"
                ? 3
                : index;
      return next === index ? $ : $.evolve({ active: next });
    },
    MarkRequested: ($) =>
      $.evolve({ request: (request) => request + 1, marked: true }).run(
        RecordDemoEvent.make({ action: "run", index: $.model.active }),
      ),
    ResetRequested: ($) =>
      $.evolve({ request: (request) => request + 1, marked: false }).run(
        RecordDemoEvent.make({ action: "reset", index: $.model.active }),
      ),
    DownloadRequested: ($) =>
      $.run(RecordDemoEvent.make({ action: "download", index: $.model.active })),
  },
  view: (h, model) =>
    h.div
      .attr("class", cx("home-demo", landing.demo))
      .attr("data-active", String(model.active))
      .attr("data-request", String(model.request))
      .attr("data-marked", String(model.marked))
      .onMount(DemoMount({}))
      .children(
        h.p
          .attr("class", cx(landing.demoNote))
          .children("Exemplo visual: não é uma assinatura digital e não usa certificado."),
        h.div
          .attr("class", cx("home-demo-controls", landing.tabs, landing.toolbar))
          .attr("role", "tablist")
          .attr("aria-label", "Documentos de exemplo")
          .children(
            ...demoIndexes.map((index) =>
              h.button
                .attr("class", cx(landing.tab, model.active === index && landing.tabOn))
                .attr("type", "button")
                .attr("role", "tab")
                .attr("id", `home-demo-documents-tab-${String(index)}`)
                .attr("aria-selected", model.active === index ? "true" : "false")
                .attr("aria-controls", `home-demo-documents-panel-${String(index)}`)
                .attr("tabindex", model.active === index ? "0" : "-1")
                .attr("data-demo-index", String(index))
                .on("click", HomeDemoMessage.TabSelected({ index }))
                .on("keydown", ({ key }) => HomeDemoMessage.TabKeyPressed({ key, index }))
                .children(names[index] ?? ""),
            ),
          ),
        h.div
          .attr("class", cx(landing.stage))
          .attr("id", `home-demo-documents-panel-${String(model.active)}`)
          .attr("role", "tabpanel")
          .attr("aria-labelledby", `home-demo-documents-tab-${String(model.active)}`)
          .children(
            h.img.attr("data-demo-preview", "").attr("class", cx(landing.preview)).attr("alt", ""),
          ),
        h.div.attr("class", cx("home-demo-controls", landing.toolbar)).children(
          h.button
            .attr("class", cx(shell.primary))
            .attr("type", "button")
            .attr("data-demo-run", "")
            .on("click", HomeDemoMessage.MarkRequested())
            .children("Aplicar marcas ilustrativas"),
          h.button
            .attr("class", cx(shell.ghost))
            .attr("type", "button")
            .attr("data-demo-reset", "")
            .on("click", HomeDemoMessage.ResetRequested())
            .children("Reiniciar"),
          h.button
            .attr("class", cx(shell.ghost))
            .attr("type", "button")
            .attr("data-demo-previous", "")
            .attr("aria-label", "Documento anterior")
            .on("click", HomeDemoMessage.PreviousRequested())
            .children("←"),
          h.button
            .attr("class", cx(shell.ghost))
            .attr("type", "button")
            .attr("data-demo-next", "")
            .attr("aria-label", "Próximo documento")
            .on("click", HomeDemoMessage.NextRequested())
            .children("→"),
          h.a
            .attr("class", cx(landing.link))
            .attr("data-demo-download", "")
            .on("click", HomeDemoMessage.DownloadRequested())
            .children("Baixar exemplo"),
          h.p
            .attr("class", cx(landing.status))
            .attr("data-demo-label", "")
            .children(`${names[model.active] ?? ""} · ${model.active + 1} / 4`),
        ),
        h.p
          .attr("data-demo-status", "")
          .attr("role", "status")
          .attr("class", cx(landing.status))
          .children("Preparando exemplos…"),
      ),
});
