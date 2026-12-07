import { Mount } from "@effect/ui";
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { localClientLayer } from "@signature-kit/browser/client";
import type { LocalError } from "@signature-kit/engine/rpc";
import { Effect, Redacted, Schema, Stream } from "effect";
import { Extraction, extractFirstPage } from "./pdf-core-extraction";
import { shell } from "./styles/shell";
import { tools } from "./styles/tools";
import type {
  CompiledStyles,
  InlineStyles,
  StyleXArray,
  Theme,
  VarGroup,
} from "@stylexjs/stylex/lib/types/StyleXTypes";
import { cx } from "./styles";

type StyleArg = StyleXArray<
  | null
  | undefined
  | boolean
  | CompiledStyles
  | Theme<VarGroup<{}>>
  | Readonly<[CompiledStyles, InlineStyles]>
>;
import { icon, signing } from "./tool-pages";
import {
  CertificateReport,
  describeError,
  readCertificateFile,
  unexpectedMessage,
  verifyPdfFile,
} from "./tool-client";

export const ToolWidgetId = Schema.Literals(["verify", "certificate", "pdfcore"]);
export type ToolWidgetId = typeof ToolWidgetId.Type;

const Idle = Schema.TaggedStruct("Idle", {});
const Working = Schema.TaggedStruct("Working", {});
const Failed = Schema.TaggedStruct("Failed", { message: Schema.String });
const Verified = Schema.TaggedStruct("Verified", {
  reports: Schema.Array(
    Schema.Struct({
      index: Schema.Int,
      intact: Schema.Boolean,
      coverage: Schema.Boolean,
      coversFileEnd: Schema.Boolean,
      signer: Schema.NullOr(Schema.String),
      cpf: Schema.NullOr(Schema.String),
      cnpj: Schema.NullOr(Schema.String),
      issuer: Schema.NullOr(Schema.String),
      validFrom: Schema.NullOr(Schema.Finite),
      validTo: Schema.NullOr(Schema.Finite),
      declaredAt: Schema.NullOr(Schema.Finite),
      format: Schema.NullOr(Schema.String),
    }),
  ),
});
const Read = Schema.TaggedStruct("Read", { report: CertificateReport });

export const ToolWidgetState = Schema.Struct({
  fileName: Schema.NullOr(Schema.String),
  phase: Schema.Union([Idle, Working, Failed, Verified, Read, Extraction]),
});
export type ToolWidgetState = typeof ToolWidgetState.Type;

export const initialToolWidget: ToolWidgetState = {
  fileName: null,
  phase: Idle.make({}),
};

const working = Working.make({});
const failedState = (fileName: string | null, message: string): ToolWidgetState => ({
  fileName,
  phase: Failed.make({ message }),
});

const bridgeDrop = (input: HTMLInputElement, over = cx(signing.dropOver)) => {
  const zone = input.closest("label");
  if (zone === null) return () => undefined;
  const overClasses = over.split(" ").filter((token) => token !== "");
  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    for (const token of overClasses) zone.classList.remove(token);
    const dropped = event.dataTransfer?.files;
    if (dropped === undefined || dropped.length === 0) return;
    const transfer = new DataTransfer();
    for (const file of Array.from(dropped)) transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const onOver = (event: DragEvent) => {
    event.preventDefault();
    for (const token of overClasses) zone.classList.add(token);
  };
  const onLeave = () => {
    for (const token of overClasses) zone.classList.remove(token);
  };
  zone.addEventListener("drop", onDrop);
  zone.addEventListener("dragover", onOver);
  zone.addEventListener("dragleave", onLeave);
  return () => {
    zone.removeEventListener("drop", onDrop);
    zone.removeEventListener("dragover", onOver);
    zone.removeEventListener("dragleave", onLeave);
  };
};

export const ToolsMount = Mount.makeStream(
  "ToolsMount",
  { args: { tool: ToolWidgetId } },
  (element: HTMLElement, { tool }) => {
    const root = element.parentElement;
    if (root === null) return Stream.empty;

    if (tool === "pdfcore") {
      return Stream.unwrap(
        Effect.gen(function* () {
          const input = root.querySelector<HTMLInputElement>("#tool-pdfcore-pdf");
          if (input === null) return Stream.empty;
          yield* Effect.acquireRelease(
            Effect.sync(() => bridgeDrop(input, cx(tools.benchDropOver))),
            (unbridge) => Effect.sync(unbridge),
          );
          return Stream.fromEventListener(input, "change").pipe(
            Stream.map(() => input.files?.[0]),
            Stream.filter((file): file is File => file !== undefined),
            Stream.switchMap((file) =>
              Stream.concat(
                Stream.succeed<ToolWidgetState>({ fileName: file.name, phase: working }),
                Stream.fromEffect(
                  extractFirstPage(file).pipe(
                    Effect.map((phase): ToolWidgetState =>
                      phase._tag === "Extracted"
                        ? { fileName: file.name, phase }
                        : failedState(file.name, "Não foi possível extrair texto deste PDF."),
                    ),
                    Effect.catchCause(() =>
                      Effect.succeed(failedState(file.name, unexpectedMessage)),
                    ),
                  ),
                ),
              ),
            ),
          );
        }),
      );
    }

    return Stream.unwrap(
      Effect.gen(function* () {
        if (tool === "verify") {
          const input = root.querySelector<HTMLInputElement>("#tool-verify-pdf");
          if (input === null) return Stream.empty;
          yield* Effect.acquireRelease(
            Effect.sync(() => bridgeDrop(input)),
            (unbridge) => Effect.sync(unbridge),
          );
          return Stream.fromEventListener<Event>(input, "change").pipe(
            Stream.map(() => input.files?.[0]),
            Stream.filter((file): file is File => file !== undefined),
            Stream.switchMap((file) =>
              Stream.concat(
                Stream.succeed<ToolWidgetState>({ fileName: file.name, phase: working }),
                Stream.unwrap(
                  verifyPdfFile(file).pipe(
                    Effect.map((reports) =>
                      Stream.succeed<ToolWidgetState>({
                        fileName: file.name,
                        phase: Verified.make({ reports }),
                      }),
                    ),
                    Effect.catch((error: LocalError) =>
                      Effect.succeed(Stream.succeed(failedState(file.name, describeError(error)))),
                    ),
                    Effect.catchDefect(() =>
                      Effect.succeed(Stream.succeed(failedState(file.name, unexpectedMessage))),
                    ),
                  ),
                ),
              ),
            ),
          );
        }
        const input = root.querySelector<HTMLInputElement>("#tool-certificate-pfx");
        const password = root.querySelector<HTMLInputElement>("#tool-certificate-password");
        const form = root.querySelector("form");
        if (input === null || form === null) return Stream.empty;
        yield* Effect.acquireRelease(
          Effect.sync(() => bridgeDrop(input)),
          (unbridge) => Effect.sync(unbridge),
        );
        let current: File | undefined;
        const readStream = Stream.fromEventListener<Event>(form, "submit").pipe(
          Stream.mapEffect((event) =>
            Effect.sync(() => {
              event.preventDefault();
            }),
          ),
          Stream.switchMap(() =>
            Stream.unwrap(
              Effect.sync(() => {
                const file = current;
                if (file === undefined)
                  return Stream.succeed(failedState(null, "Escolha o arquivo do certificado."));
                const secret = password?.value ?? "";
                if (secret === "")
                  return Stream.succeed(failedState(file.name, "Digite a senha do certificado."));
                return Stream.concat(
                  Stream.succeed<ToolWidgetState>({ fileName: file.name, phase: working }),
                  Stream.unwrap(
                    readCertificateFile(file, Redacted.make(secret)).pipe(
                      Effect.map((report) =>
                        Stream.succeed<ToolWidgetState>({
                          fileName: file.name,
                          phase: Read.make({ report }),
                        }),
                      ),
                      Effect.catch((error: LocalError) =>
                        Effect.succeed(
                          Stream.succeed(failedState(file.name, describeError(error))),
                        ),
                      ),
                      Effect.catchDefect(() =>
                        Effect.succeed(Stream.succeed(failedState(file.name, unexpectedMessage))),
                      ),
                    ),
                  ),
                );
              }),
            ),
          ),
        );
        const selectionStream = Stream.fromEventListener<Event>(input, "change").pipe(
          Stream.map(() => input.files?.[0]),
          Stream.filter((file): file is File => file !== undefined),
          Stream.mapEffect((file) =>
            Effect.sync(() => {
              current = file;
            }).pipe(Effect.as<ToolWidgetState>({ fileName: file.name, phase: Idle.make({}) })),
          ),
        );
        return Stream.merge(selectionStream, readStream);
      }),
    ).pipe(
      Stream.provide(
        localClientLayer(
          () => new Worker(new URL("./compose-worker.ts", import.meta.url), { type: "module" }),
        ),
      ),
      Stream.catch((error: LocalError) => Stream.succeed(failedState(null, describeError(error)))),
    );
  },
);

const formatCpf = (value: string) => value.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4");
const formatCnpj = (value: string) =>
  value.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5");
const formatDay = (time: number) => new Date(time).toLocaleDateString("pt-BR");
const formatMoment = (time: number) =>
  new Date(time).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export const itiValidarUrl = "https://validar.iti.gov.br";

export const toolView = <Msg>(
  h: Html.H<Msg>,
  state: ToolWidgetState,
  tool: ToolWidgetId,
  mount: View.Input<Msg>,
): View.Input<Msg> => {
  const fileInput = (id: string, accept: string) =>
    h.input
      .attr("id", id)
      .attr("type", "file")
      .attr("accept", accept)
      .attr("class", cx(signing.fileInput));
  const privacy = (text: string) =>
    h.p.attr("class", cx(tools.privacy)).children(icon(h, "lock"), text);
  const problem = (text: string) =>
    h.p
      .attr("class", cx(tools.problem))
      .attr("role", "alert")
      .attr("data-tool-problem", "")
      .children(h.span.attr("class", cx(tools.problemIcon)).children(icon(h, "warn")), text);
  const drawnCheck = h
    .el("svg")
    .attr("viewBox", "0 0 24 24")
    .attr("aria-hidden", "true")
    .attr("class", cx(tools.check))
    .children(h.el("path").attr("d", "M5 12l5 5 9-10").attr("class", cx(tools.draw)));
  const pairs = (rows: ReadonlyArray<readonly [string, string | null, boolean?]>, dark = false) =>
    rows.flatMap(([term, value, mono]) =>
      value === null || value === ""
        ? []
        : [
            h.dt
              .key(`${term}-term`)
              .attr("class", cx(dark ? tools.versoTerm : tools.term))
              .children(term),
            h.dd
              .key(`${term}-value`)
              .attr("class", cx(tools.value, dark && tools.valueDark, mono === true && tools.mono))
              .children(value),
          ],
    );
  const root = (
    children: ReadonlyArray<View.Input<Msg>>,
    ...styles: ReadonlyArray<StyleArg | string>
  ) =>
    h.section
      .attr("class", cx("ph-no-capture", ...styles))
      .attr("data-analytics-sensitive", "true")
      .attr("data-tool", tool)
      .children(mount, ...children);

  if (tool === "verify") {
    const phase = state.phase;
    const fileName = state.fileName ?? "";
    const reports = phase._tag === "Verified" ? phase.reports : [];
    const sound = reports.filter((report) => report.intact && report.coverage).length;
    return root(
      [
        h.div
          .attr("class", cx(tools.sheetBand))
          .children(
            h.h2.attr("class", cx(tools.sheetTitle)).children("Laudo de verificação"),
            h.p
              .attr("class", cx(tools.sheetMeta))
              .children(icon(h, "lock"), "Lido no seu navegador. Nada é enviado."),
          ),
        h.div.attr("class", cx(tools.sheetBody)).children(
          h.div
            .attr("class", cx(tools.column))
            .children(
              h.p.attr("class", cx(tools.label)).children("Documento"),
              h.label
                .attr("class", cx(tools.paper, fileName !== "" && tools.paperFilled))
                .children(
                  h.span.attr("class", cx(tools.paperGlyph)).children(icon(h, "file")),
                  h.strong
                    .attr("class", cx(tools.paperName))
                    .children(fileName === "" ? "Solte o PDF assinado aqui" : fileName),
                  h.span
                    .attr("class", cx(tools.paperHint))
                    .children(
                      phase._tag === "Working"
                        ? "Verificando as assinaturas…"
                        : phase._tag === "Verified"
                          ? `${plural(reports.length, "assinatura", "assinaturas")}, ${sound === reports.length ? (sound === 1 ? "íntegra" : "todas íntegras") : `${reports.length - sound} com problema`}. Clique para trocar o arquivo.`
                          : fileName === ""
                            ? "ou clique para escolher um arquivo .pdf"
                            : "Clique para trocar o arquivo.",
                    ),
                  fileInput("tool-verify-pdf", "application/pdf,.pdf"),
                ),
            ),
          h.div
            .attr("class", cx(tools.column))
            .attr("role", "status")
            .attr("aria-live", "polite")
            .children(
              h.p.attr("class", cx(tools.label)).children("Assinaturas"),
              phase._tag === "Failed"
                ? h.div.key("failed").children(problem(phase.message))
                : phase._tag === "Verified"
                  ? h.ol
                      .key("trail")
                      .attr("class", cx(tools.trail))
                      .attr("data-stagger", "")
                      .children(
                        reports.map((report, index) => {
                          const ok = report.intact && report.coverage;
                          return h.li
                            .key(String(report.index))
                            .attr("class", cx(tools.trailItem))
                            .attr("data-signature-intact", String(ok))
                            .children(
                              h.span
                                .attr("class", cx(tools.seal, !ok && tools.sealWarn))
                                .children(ok ? drawnCheck : icon(h, "warn")),
                              index < reports.length - 1
                                ? h.span
                                    .attr("class", cx(tools.trailLine))
                                    .attr("aria-hidden", "true")
                                : null,
                              h.div.attr("class", cx(tools.trailBody)).children(
                                h.div
                                  .attr("class", cx(tools.trailHead))
                                  .children(
                                    h.p
                                      .attr("class", cx(tools.name))
                                      .children(report.signer ?? `Assinatura ${report.index + 1}`),
                                    h.span
                                      .attr("class", cx(tools.badge, !ok && tools.badgeWarn))
                                      .children(
                                        !report.intact
                                          ? "Inválida"
                                          : !report.coverage
                                            ? "Cobertura parcial"
                                            : "Íntegra",
                                      ),
                                  ),
                                h.p
                                  .attr("class", cx(tools.verdict))
                                  .children(
                                    !report.intact
                                      ? "O conteúdo assinado foi alterado ou a assinatura não confere."
                                      : !report.coverage
                                        ? "A assinatura confere, mas não cobre o arquivo inteiro. Pode haver conteúdo incluído depois dela."
                                        : report.coversFileEnd
                                          ? "O conteúdo não foi alterado depois desta assinatura."
                                          : "O conteúdo coberto por esta assinatura não foi alterado. Há assinaturas ou revisões posteriores.",
                                  ),
                                h.dl.attr("class", cx(tools.trailFacts)).children(
                                  pairs([
                                    ["CPF", report.cpf === null ? null : formatCpf(report.cpf)],
                                    ["CNPJ", report.cnpj === null ? null : formatCnpj(report.cnpj)],
                                    ["Emissor", report.issuer],
                                    [
                                      "Certificado",
                                      report.validFrom === null || report.validTo === null
                                        ? null
                                        : `${formatDay(report.validFrom)} a ${formatDay(report.validTo)}`,
                                    ],
                                    [
                                      "Data informada",
                                      report.declaredAt === null
                                        ? null
                                        : formatMoment(report.declaredAt),
                                    ],
                                    ["Formato", report.format],
                                  ]),
                                ),
                              ),
                            );
                        }),
                      )
                  : h.ul
                      .key("ghost")
                      .attr("class", cx(tools.ghost))
                      .attr("aria-hidden", "true")
                      .children(
                        ["a", "b", "c"].map((key) =>
                          h.li
                            .key(key)
                            .attr("class", cx(tools.ghostRow))
                            .children(
                              h.span.attr("class", cx(tools.ghostSeal)),
                              h.span
                                .attr("class", cx(tools.ghostBars))
                                .children(
                                  h.span.attr("class", cx(tools.ghostBar, tools.ghostBarShort)),
                                  h.span.attr("class", cx(tools.ghostBar)),
                                ),
                            ),
                        ),
                      ),
              phase._tag === "Idle" || phase._tag === "Working"
                ? h.p
                    .attr("class", cx(tools.verdict))
                    .children(
                      phase._tag === "Working"
                        ? "Lendo o arquivo e conferindo cada assinatura…"
                        : "As assinaturas aparecem aqui, na ordem em que foram aplicadas.",
                    )
                : null,
            ),
        ),
        h.div
          .attr("class", cx(tools.sheetFoot))
          .children(
            h.p
              .attr("class", cx(tools.footText))
              .children(
                "Este laudo confere a integridade de cada assinatura e lê o certificado do signatário. Ele não valida a cadeia da ICP-Brasil nem a revogação do certificado. A data informada vem do relógio de quem assinou.",
              ),
            h.a
              .attr("class", cx(tools.noteLink))
              .attr("href", itiValidarUrl)
              .attr("target", "_blank")
              .attr("rel", "noopener")
              .children("Validar no ITI ↗"),
          ),
      ],
      tools.sheet,
    );
  }

  if (tool === "certificate") {
    const phase = state.phase;
    const fileName = state.fileName ?? "";
    const report = phase._tag === "Read" ? phase.report : undefined;
    const valid = report?.status === "valid";
    const elapsed = report?.elapsed ?? 0;
    return root(
      [
        h.div.attr("class", cx(tools.panel)).children(
          h.h2.attr("class", cx(tools.heading)).children("Ler um certificado A1"),
          privacy("O certificado e a senha ficam no seu navegador."),
          h.form.attr("class", cx(tools.root)).children(
            h.label
              .attr("class", cx(signing.drop, fileName !== "" && tools.dropFilled))
              .children(
                h.span.attr("class", cx(signing.dropGlyph)).children(icon(h, "key")),
                h.span
                  .attr("class", cx(signing.dropText))
                  .children(
                    h.strong
                      .attr("class", cx(signing.dropTitle))
                      .children(fileName === "" ? "Certificado A1" : fileName),
                    h.span
                      .attr("class", cx(signing.dropHint))
                      .children(
                        fileName === ""
                          ? "Arraste ou escolha um arquivo .pfx ou .p12"
                          : "Certificado A1",
                      ),
                  ),
                h.span
                  .attr("class", cx(signing.dropAction))
                  .children(fileName === "" ? "Escolher" : "Trocar"),
                fileInput("tool-certificate-pfx", ".pfx,.p12,application/x-pkcs12"),
              ),
            h.div
              .attr("class", cx(signing.group))
              .children(
                h.span.attr("class", cx(signing.groupGlyph)).children(icon(h, "lock")),
                h.input
                  .attr("id", "tool-certificate-password")
                  .attr("name", "password")
                  .attr("type", "password")
                  .attr("class", cx(signing.groupInput))
                  .attr("aria-label", "Senha do certificado")
                  .attr("placeholder", "Senha do certificado")
                  .attr("autocomplete", "off"),
              ),
            h.button
              .attr("type", "submit")
              .attr("class", cx(shell.primary, tools.submit))
              .attr("disabled", phase._tag === "Working" ? "" : undefined)
              .children(icon(h, "search"), phase._tag === "Working" ? "Lendo…" : "Ler certificado"),
          ),
          h.div
            .attr("role", "status")
            .attr("aria-live", "polite")
            .children(
              phase._tag === "Failed" ? h.div.key("failed").children(problem(phase.message)) : null,
            ),
        ),
        h.div.attr("class", cx(tools.cardStage)).children(
          h.div
            .attr("class", cx(tools.card, report !== undefined && tools.cardFlipped))
            .attr("data-certificate-card", report === undefined ? "front" : "back")
            .children(
              h.div
                .attr("class", cx(tools.face, tools.front))
                .attr("aria-hidden", report !== undefined ? "true" : "false")
                .children(
                  h.div
                    .attr("class", cx(tools.cardRow))
                    .children(
                      h.p.attr("class", cx(tools.cardKind)).children("Certificado A1"),
                      h.span.attr("class", cx(tools.chip)).children(icon(h, "key")),
                    ),
                  h.div
                    .attr("class", cx(tools.masked))
                    .children(
                      h.span.attr("class", cx(tools.maskedBar)).attr("style", "width: 62%"),
                      h.span.attr("class", cx(tools.maskedBar)).attr("style", "width: 38%"),
                    ),
                  h.p
                    .attr("class", cx(tools.cardHint))
                    .children(
                      phase._tag === "Working"
                        ? "Abrindo o arquivo…"
                        : "Titular, CPF ou CNPJ, emissor e validade aparecem aqui.",
                    ),
                ),
              h.div
                .attr("class", cx(tools.face, tools.back))
                .attr("aria-hidden", report === undefined ? "true" : "false")
                .children(
                  report === undefined
                    ? null
                    : [
                        h.div
                          .key("head")
                          .attr("class", cx(tools.cardRow))
                          .children(
                            h.p.attr("class", cx(tools.cardKind)).children("Certificado A1"),
                            h.span
                              .attr("class", cx(tools.badge, !valid && tools.badgeWarn))
                              .children(
                                report.status === "expired"
                                  ? "Expirado"
                                  : report.status === "notYetValid"
                                    ? "Ainda não vigente"
                                    : "Vigente",
                              ),
                          ),
                        h.div
                          .key("holder")
                          .children(
                            h.p.attr("class", cx(tools.holder)).children(report.holder),
                            h.p
                              .attr("class", cx(tools.holderDoc))
                              .children(
                                report.cnpj !== null
                                  ? `CNPJ ${formatCnpj(report.cnpj)}`
                                  : report.cpf !== null
                                    ? `CPF ${formatCpf(report.cpf)}`
                                    : report.holderKind === "e-cnpj"
                                      ? "Titular e-CNPJ"
                                      : report.holderKind === "e-cpf"
                                        ? "Titular e-CPF"
                                        : "Sem CPF ou CNPJ no certificado",
                              ),
                          ),
                        h.div
                          .key("validity")
                          .attr("class", cx(tools.validity))
                          .children(
                            h.p
                              .attr("class", cx(tools.verdict))
                              .children(
                                report.status === "expired"
                                  ? "Expirou e não serve mais para assinar."
                                  : report.status === "notYetValid"
                                    ? "Ainda não começou a valer."
                                    : report.daysUntilExpiry === 0
                                      ? "Expira hoje."
                                      : `Expira em ${plural(report.daysUntilExpiry, "dia", "dias")}.`,
                              ),
                            h.div
                              .attr("class", cx(tools.track))
                              .attr("aria-hidden", "true")
                              .children(
                                h.span
                                  .attr("class", cx(tools.fillSize))
                                  .attr("style", `width: ${(elapsed * 100).toFixed(2)}%`)
                                  .attr("data-validity-fill", elapsed.toFixed(4))
                                  .children(
                                    h.span.attr("class", cx(tools.fill, !valid && tools.fillWarn)),
                                  ),
                              ),
                            h.p
                              .attr("class", cx(tools.validityDates))
                              .children(
                                h.span.children(formatDay(report.validFrom)),
                                h.span.children(formatDay(report.validTo)),
                              ),
                          ),
                      ],
                ),
            ),
          report === undefined
            ? null
            : h.dl
                .key("verso")
                .attr("class", cx(tools.verso))
                .attr("data-stagger", "")
                .children(
                  pairs(
                    [
                      ["Organização", report.organization],
                      ["Emissor", report.issuer],
                      ["Tipo", "A1, em arquivo PKCS#12 (.pfx ou .p12)"],
                      [
                        "Cadeia no arquivo",
                        report.chainLength === 0
                          ? "Nenhum certificado intermediário"
                          : plural(
                              report.chainLength,
                              "certificado intermediário",
                              "certificados intermediários",
                            ),
                      ],
                      ["Número de série", report.serialNumber, true],
                      ["SHA-256", report.fingerprint, true],
                    ],
                    true,
                  ),
                ),
        ),
      ],
      tools.stage,
    );
  }

  const phase = state.phase;
  return root(
    [
      h.label
        .attr("class", cx(tools.benchDrop))
        .children(
          h.span.attr("class", cx(tools.benchGlyph)).children(icon(h, "file")),
          h.div.children(
            h.strong
              .attr("class", cx(tools.benchTitle))
              .children(state.fileName ?? "Escolha um PDF"),
            h.p
              .attr("class", cx(tools.benchHint))
              .children("Extração em Markdown da primeira página"),
          ),
          fileInput("tool-pdfcore-pdf", "application/pdf,.pdf"),
        ),
      h.div
        .attr("role", "status")
        .children(
          phase._tag === "Failed"
            ? problem(phase.message)
            : phase._tag === "Working"
              ? h.p.attr("class", cx(tools.benchStat)).children("Extraindo texto…")
              : phase._tag === "Extracted"
                ? h.p
                    .attr("class", cx(tools.benchStat))
                    .children(
                      `${phase.elapsed.toLocaleString("pt-BR", { maximumFractionDigits: 2 })} ms · primeira página`,
                    )
                : null,
        ),
      phase._tag === "Extracted"
        ? h.pre
            .attr("class", cx(tools.benchText, tools.extractionText))
            .attr("data-pdf-core-markdown", "")
            .children(
              phase.markdown.trim() === ""
                ? "A primeira página não contém texto selecionável."
                : phase.markdown,
            )
        : null,
    ],
    tools.bench,
  );
};
