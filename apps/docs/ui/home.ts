import { Command } from "effect/ui";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Effect, Schema } from "effect";
import type { Scope } from "effect";
import { captureDocsEvent } from "./analytics";
import { Tooltip } from "./fluid/components/tooltip";
import { codeBlock } from "./highlight";
import { icon } from "./icons";
import { pagePath } from "./routes";
import { landing } from "./styles/landing";
import { shell } from "./styles/shell";
import { cx } from "./styles";

export const installCommand = "bun install --frozen-lockfile";
export const HomeCopyRequest = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const HomeCopyFinished = Schema.TaggedStruct("HomeCopyFinished", {
  request: HomeCopyRequest,
  ok: Schema.Boolean,
});
export const HomeCopyExpired = Schema.TaggedStruct("HomeCopyExpired", {
  request: HomeCopyRequest,
});
export const ExpireHomeCopy = Command.make(
  "ExpireHomeCopy",
  { args: { request: HomeCopyRequest } },
  ({ request }) => Effect.sleep("1800 millis").pipe(Effect.as(HomeCopyExpired.make({ request }))),
);
export const CopyHome = Command.make(
  "CopyHome",
  { args: { request: HomeCopyRequest } },
  ({ request }) =>
    Effect.tryPromise({
      try: () => navigator.clipboard.writeText(installCommand),
      catch: () => "clipboardDenied" as const,
    }).pipe(
      Effect.match({
        onFailure: () => {
          captureDocsEvent("install_command_copy_failed", { analytics_location: "footer" });
          return HomeCopyFinished.make({ request, ok: false });
        },
        onSuccess: () => {
          captureDocsEvent("install_command_copied", { analytics_location: "footer" });
          return HomeCopyFinished.make({ request, ok: true });
        },
      }),
    ),
);

export const signFreeCta = <Msg>(h: Html.H<Msg>): View.Input<Msg> =>
  h.section
    .attr("class", cx(landing.section))
    .children(
      h.div
        .attr("class", cx(landing.devCta, "reveal-scroll"))
        .children(
          h.div
            .attr("class", cx(landing.devCopy))
            .children(
              h.h2.attr("class", cx(landing.devTitle)).children("Precisa assinar no seu sistema?"),
              h.p
                .attr("class", cx(landing.devLead))
                .children(
                  "Esta página usa o SignatureKit 2.0, uma biblioteca de código aberto para assinar PDFs com certificado A1.",
                ),
            ),
          h.a
            .attr("class", cx(shell.primary))
            .attr("href", pagePath("docs"))
            .children("Ver a documentação"),
        ),
    );

export const autoSignSection = <Msg>(h: Html.H<Msg>, demo: View.Input<Msg>): View.Input<Msg> =>
  h.section
    .attr("class", cx(landing.section))
    .attr("id", "auto-sign")
    .children(
      h.div
        .attr("class", cx(landing.head, "reveal-scroll"))
        .children(
          h.h2
            .attr("class", cx(landing.sectionTitle))
            .attr("id", "auto-sign-heading")
            .children("Posicionamento automático"),
          h.p
            .attr("class", cx(landing.lead))
            .children(
              "Veja onde o posicionamento automático coloca a assinatura em contratos comuns. São só exemplos visuais: para assinar, use o formulário acima.",
            ),
        ),
      demo,
    );

export const brandMark = <Msg>(h: Html.H<Msg>): View.Input<Msg> =>
  h
    .el("svg")
    .attr("viewBox", "0 0 34 22")
    .attr("aria-hidden", "true")
    .attr("class", cx(landing.brandMark))
    .children(
      h
        .el("path")
        .attr("d", "M2 15c3 0 4-10 7-10s-2 12 2 12 3-8 6-8-1 6 2 6 3-4 6-4 2 2 4 2")
        .attr("class", cx(landing.brandStroke)),
      h
        .el("circle")
        .attr("cx", "31.5")
        .attr("cy", "13")
        .attr("r", "2")
        .attr("class", cx(landing.brandDot)),
    );

const githubIcon = <Msg>(h: Html.H<Msg>): View.Input<Msg> =>
  h
    .el("svg")
    .attr("viewBox", "0 0 16 16")
    .attr("aria-hidden", "true")
    .attr("class", cx(landing.icon))
    .children(
      h
        .el("path")
        .attr(
          "d",
          "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z",
        )
        .attr("class", cx(landing.iconFill)),
    );

export const githubLink = <Msg>(h: Html.H<Msg>, tone: "light" | "dark"): View.Input<Msg> =>
  h.a
    .attr("class", cx(shell.iconLink, tone === "light" && shell.iconLinkLight))
    .attr("href", "https://github.com/Licitei/signature-kit")
    .attr("aria-label", "GitHub")
    .children(githubIcon(h));

const uploadIcon = <Msg>(h: Html.H<Msg>): View.Input<Msg> =>
  h
    .el("svg")
    .attr("viewBox", "0 0 24 24")
    .attr("aria-hidden", "true")
    .attr("class", cx(landing.uploadIcon))
    .children(
      h.el("path").attr("d", "M12 16V5M7 10l5-5 5 5M5 19h14").attr("class", cx(landing.iconStroke)),
    );

const copyIcon = <Msg>(h: Html.H<Msg>): View.Input<Msg> =>
  h
    .el("svg")
    .attr("viewBox", "0 0 16 16")
    .attr("aria-hidden", "true")
    .attr("class", cx(landing.icon))
    .children(
      h
        .el("path")
        .attr("d", "M5.5 5.5V3a1 1 0 0 1 1-1H13a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-2.5")
        .attr("class", cx(landing.iconStroke)),
      h
        .el("path")
        .attr("d", "M3 5.5h6.5a1 1 0 0 1 1 1V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6.5a1 1 0 0 1 1-1z")
        .attr("class", cx(landing.iconStroke)),
    );

export const signFreePath = pagePath("assine-documentos-gratis");

export interface HomeMessages<Msg> {
  readonly openSigner: Msg;
  readonly dragOver: boolean;
  readonly drag: (over: boolean) => Msg;
  readonly drop: (files: ReadonlyArray<File>) => Msg;
}

export const homeSnippet = `import Worker from "@signature-kit/browser/worker?worker"
import { LocalClient, localClientLayer } from "@signature-kit/browser/client"
import { paintPage } from "@signature-kit/browser/viewer"
import { Effect, Redacted } from "effect"

export const sign = (
  pdf: Uint8Array,
  pfx: Uint8Array<ArrayBuffer>,
  password: string,
  canvas: HTMLCanvasElement,
  waitForApproval: () => Promise<boolean>,
) =>
  Effect.gen(function* () {
    const client = yield* LocalClient
    const revision = yield* client.openDocument(pdf)
    const { sessionId, generation } = yield* client.openA1({
      pfx: Redacted.make(pfx),
      password: Redacted.make(password),
    })
    const prepared = yield* client.preparePdf(revision, {
      session: { sessionId, generation },
      field: { kind: "create", name: "A1", page: 0, rect: [36, 36, 236, 96] },
      appearance: { kind: "visible" },
      policy: "icpBrasilAdRbV11",
    })
    yield* paintPage(canvas, {
      handle: prepared.previewRevision.handle,
      pageIndex: 0,
      scale: 1.5,
    })
    const approved = yield* Effect.promise(waitForApproval)
    if (!approved) return
    const receipt = yield* client.confirmPdf(prepared.preparationId)
    return yield* client.exportDocument(receipt.signedRevision.handle)
  }).pipe(Effect.provide(localClientLayer(() => new Worker())))`;

const homeFacts: ReadonlyArray<{ term: string; body: string }> = [
  {
    term: "PAdES",
    body: "Assinatura PDF com política ICP-Brasil AD-RB e aparência visível.",
  },
  {
    term: "Revisão antes de assinar",
    body: "Prepare o campo de assinatura, visualize a revisão e confirme quando estiver pronta.",
  },
  {
    term: "Processamento local",
    body: "O worker processa o documento e mantém a chave privada no navegador.",
  },
];

export const homeView = <Msg>(
  h: Html.H<Msg>,
  messages: HomeMessages<Msg>,
): ReadonlyArray<View.Input<Msg, Scope.Scope>> => [
  h.section.attr("class", cx(landing.hero)).children(
    h.div
      .attr("class", cx(landing.heroCopy))
      .attr("data-enter", "")
      .children(
        h.p.attr("class", cx(landing.backed)).children(
          "Apoiado pela",
          h.a
            .attr("class", cx(landing.backedLink))
            .attr("href", "https://licitei.com.br")
            .attr("aria-label", "Licitei")
            .children(
              h.img
                .attr("src", "/landing/licitei.webp")
                .attr("alt", "Licitei")
                .attr("height", "15")
                .attr("width", "68")
                .attr("class", cx(landing.backedLogo)),
            ),
        ),
        h.h1.attr("class", cx(landing.title)).children("Assinatura digital com certificado A1."),
        h.p
          .attr("class", cx(landing.subtitle))
          .children(
            "Assine PDFs com certificado ICP-Brasil no navegador. O SignatureKit 2.0 é de código aberto e roda localmente.",
          ),
        h.div
          .attr("class", cx(landing.heroActions))
          .children(
            h.a
              .attr("class", cx(shell.primary))
              .attr("href", pagePath("docs"))
              .children("Começar agora"),
            h.a
              .attr("class", cx(shell.outlineLight))
              .attr("href", "#assinar")
              .children("Assinar um PDF"),
          ),
      ),
  ),
  h.section.attr("class", cx(landing.block, landing.api)).children(
    h.div
      .attr("class", cx(landing.apiCode, "reveal-scroll"))
      .children(codeBlock(h, { label: "assinar.ts", source: homeSnippet, language: "ts" })),
    h.div.attr("class", cx(landing.apiCopy, "reveal-scroll")).children(
      h.h2.attr("class", cx(landing.blockTitle)).children("Prepare, confirme e exporte o PDF."),
      h.p
        .attr("class", cx(landing.blockLead))
        .children(
          "Abra o PDF e o certificado A1 em um worker dedicado. Mostre a prévia ao signatário. Depois da aprovação, confirme a assinatura e exporte o documento.",
        ),
      h.dl.attr("class", cx(landing.apiFacts)).children(
        ...homeFacts.map((fact) =>
          h.div
            .key(fact.term)
            .attr("class", cx(landing.apiFact))
            .children(
              h.dt.attr("class", cx(landing.apiTerm)).children(fact.term),
              h.dd.attr("class", cx(landing.apiBody)).children(fact.body),
            ),
        ),
      ),
      h.a
        .attr("class", cx(landing.textLink))
        .attr("href", pagePath("docs"))
        .children("Ler a documentação →"),
    ),
  ),
  h.section.attr("class", cx(landing.block, landing.blockTight)).children(
    h.a
      .attr("class", cx(landing.engine, "reveal-scroll"))
      .attr("href", pagePath("pdf-core"))
      .children(
        h.span
          .attr("class", cx(landing.engineCopy))
          .children(
            h.span.attr("class", cx(landing.engineKicker)).children("pdf-core"),
            h.strong
              .attr("class", cx(landing.engineTitle))
              .children("Por baixo, um motor de PDF próprio em Rust e WebAssembly."),
            h.span
              .attr("class", cx(landing.engineBody))
              .children(
                "Texto em ordem de leitura, renderização e escrita incremental sem biblioteca de PDF de terceiros. Veja os benchmarks e teste com um arquivo seu.",
              ),
          ),
        h.span
          .attr("class", cx(landing.engineFigure))
          .children(
            h.span.attr("class", cx(landing.engineNumber)).children("2,42 ms"),
            h.span
              .attr("class", cx(landing.engineUnit))
              .children("por página para converter editais inteiros em Markdown"),
            h.span.attr("class", cx(landing.engineLink)).children("Conhecer o pdf-core →"),
          ),
      ),
  ),
  h.section
    .attr("class", cx(landing.block, landing.blockTight))
    .attr("id", "assinar")
    .children(
      h.div
        .attr("class", cx(landing.blockHead, "reveal-scroll"))
        .children(
          h.h2.attr("class", cx(landing.blockTitle)).children("Assine um PDF agora, com o seu A1."),
          h.p
            .attr("class", cx(landing.blockLead))
            .children("Grátis, sem cadastro. PDF, certificado e senha não saem do seu navegador."),
        ),
      h.a
        .attr("class", cx(landing.drop, messages.dragOver && landing.dropOver, "reveal-scroll"))
        .attr("href", signFreePath)
        .attr("data-overlay", "signer")
        .on("click", messages.openSigner, { preventDefault: "always" })
        .dropTarget({ accepts: ["Files"] })
        .on("dragenter", messages.drag(true))
        .on("dragleave", messages.drag(false))
        .on("drop", ({ files }) => messages.drop(files))
        .children(
          h.span
            .attr("class", cx(landing.dropInner, messages.dragOver && landing.dropInnerOver))
            .children(
              h.span
                .attr("class", cx(landing.dropIcon, messages.dragOver && landing.dropIconOver))
                .children(uploadIcon(h)),
              h.strong
                .attr("class", cx(landing.dropTitle))
                .children(
                  messages.dragOver ? "Solte para abrir o assinador" : "Solte seus PDFs aqui",
                ),
              h.span
                .attr("class", cx(landing.dropHint))
                .children(
                  messages.dragOver
                    ? "Os arquivos ficam no seu navegador"
                    : "ou escolha no computador (até 100 PDFs)",
                ),
            ),
        ),
    ),
];

export const installPill = <Msg>(
  h: Html.H<Msg>,
  input: { copied: boolean; onCopy: Msg },
): View.Input<Msg, Scope.Scope> =>
  h.div
    .attr("class", cx(landing.install))
    .attr("aria-label", "Dependências no checkout da v2")
    .children(
      h.span.attr("class", cx(landing.installMark)).attr("aria-hidden", "true").children("$"),
      h.code.attr("class", cx(landing.installText)).attr("tabindex", "0").children(installCommand),
      Tooltip(h, {
        key: "install-copy",
        props: { content: input.copied ? "Copiado" : "Copiar comando", side: "top" },
        trigger: (element) =>
          element
            .attr("type", "button")
            .attr("class", cx("home-install", landing.installCopy))
            .attr("aria-label", input.copied ? "Copiado" : `Copiar ${installCommand}`)
            .on("click", input.onCopy)
            .children(
              h.span
                .attr("class", cx(landing.installGlyph, input.copied && landing.installGlyphOff))
                .children(copyIcon(h)),
              h.span
                .attr("class", cx(landing.installGlyph, !input.copied && landing.installGlyphOff))
                .children(icon(h, "check")),
            ),
      }),
    );
