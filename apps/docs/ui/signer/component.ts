import { Command, Component, Mount, Subscription } from "effect/ui";
import { Html } from "effect/ui/html";
import type { Lifecycle, LocalClient } from "@signature-kit/browser/client";
import { LocalError } from "@signature-kit/engine/rpc";
import { Effect, Layer, Match, Redacted, Stream } from "effect";
import { Accordion, toggleExpanded } from "../fluid/components/accordion";
import { Badge } from "../fluid/components/badge";
import { Banner } from "../fluid/components/banner";
import { Button } from "../fluid/components/button";
import { FieldLabel } from "../fluid/components/field";
import { Input } from "../fluid/components/input";
import { Select } from "../fluid/components/select";
import { Tabs } from "../fluid/components/tabs";
import { icon } from "../icons";
import type { IconName } from "../icons";
import { cx } from "../styles";
import { signing } from "../styles/signing";
import { describeError } from "../tool-client";
import {
  CancelBatch,
  DownloadSigned,
  LoadPageText,
  OpenCertificate,
  OpenDocuments,
  PrepareBatch,
  PreparePreview,
  ReleaseAttempt,
  ReleaseSession,
  ReleaseDocuments,
  RetryBatch,
  RevokeUrls,
  SignDocuments,
  StageCertificate,
  StageLogo,
  TrackSigner,
  WatchBatch,
  signerCommandsLayer,
} from "./commands";
import { SignerEngine, SignerOwnership, signerClientLayer, signerCrashes } from "./engine";
import {
  SignerMessage,
  SignerModel,
  SignerProps,
  autoBadgeText,
  defaultAccent,
  dragPlacement,
  gripAt,
  hintLabel,
  isPdf,
  needsPageText,
  placeDocument,
  uniqueFieldName,
  withPageText,
  markerStyle,
  maxDocuments,
  nudgePlacement,
  pageCount,
  placeAt,
  placeAtCenter,
  currentFiles,
  describeResult,
  retrySelection,
  planDocument,
  signedGroup,
  signerFromSubject,
  snapToContext,
} from "./state";
import type {
  DropTarget,
  PagePointer,
  Placement,
  ResultState,
  SignerDocument,
  SignerMode,
  SignerPreset,
  SignerResult,
  Status,
} from "./state";

const pagePoint = (node: HTMLElement, event: PointerEvent) => {
  const bounds = node.getBoundingClientRect();
  return { x: event.clientX - bounds.left, y: event.clientY - bounds.top, width: bounds.width };
};

const PlacementPointer = Mount.makeStream(
  "SignerPlacementPointer",
  { args: {} },
  (node: HTMLElement) =>
    Stream.mergeAll(
      [
        Stream.fromEventListener<PointerEvent>(node, "pointerdown").pipe(
          Stream.filter((event) => event.button === 0),
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.isTrusted) node.setPointerCapture(event.pointerId);
            }),
          ),
          Stream.map((event): PagePointer => ({ _tag: "pressed", ...pagePoint(node, event) })),
        ),
        Stream.fromEventListener<PointerEvent>(node, "pointermove").pipe(
          Stream.map((event): PagePointer => ({
            _tag: "moved",
            buttons: event.buttons,
            ...pagePoint(node, event),
          })),
        ),
        Stream.fromEventListener<PointerEvent>(node, "pointerup").pipe(
          Stream.map((event): PagePointer => ({ _tag: "released", ...pagePoint(node, event) })),
        ),
        Stream.fromEventListener<PointerEvent>(node, "pointercancel").pipe(
          Stream.map((): PagePointer => ({ _tag: "cancelled" })),
        ),
      ],
      { concurrency: "unbounded" },
    ),
);

const pointerMessage = (pointer: PagePointer): SignerMessage =>
  Match.valueTags(pointer, {
    pressed: ({ x, y, width }) => SignerMessage.PressedPage({ x, y, width }),
    moved: ({ x, y, width, buttons }) => SignerMessage.MovedPagePointer({ x, y, width, buttons }),
    released: ({ x, y, width }) => SignerMessage.ReleasedPage({ x, y, width }),
    cancelled: () => SignerMessage.CancelledPagePointer(),
  });

type SignerCommand =
  | ReturnType<typeof TrackSigner.make>
  | ReturnType<typeof OpenDocuments.make>
  | ReturnType<typeof ReleaseDocuments.make>
  | ReturnType<typeof ReleaseAttempt.make>
  | ReturnType<typeof ReleaseSession.make>
  | ReturnType<typeof RevokeUrls.make>
  | ReturnType<typeof PreparePreview.make>
  | ReturnType<typeof LoadPageText.make>
  | Command.Interrupt;

type Plan = { readonly model: SignerModel; readonly commands: ReadonlyArray<SignerCommand> };

const track = (event: string, properties: Record<string, number | string> = {}) =>
  TrackSigner.make({ event, properties });

const info = (text: string): Status => ({ tone: "info", text });
const failure = (text: string): Status => ({ tone: "error", text });

const locked = (model: SignerModel) => model.phase === "signing" || model.phase === "cancelling";

const previewHandles = (documents: ReadonlyArray<SignerDocument>) =>
  documents.flatMap((document) =>
    document.preview === null ? [] : [document.preview.previewHandle],
  );

const isCurrent = (model: SignerModel, attempt: number) =>
  locked(model) && model.attempt?.id === attempt;

const releaseAttempt = ({ model, commands }: Plan): Plan => {
  const attempt = model.attempt;
  if (attempt === null || (attempt.session === null && attempt.batchId === null))
    return { model, commands };
  return {
    model: {
      ...model,
      attempt: { ...attempt, session: null, batchId: null },
      results: model.results.map((result) => ({
        ...result,
        state: result.state === "exportFailed" ? "failed" : result.state,
        retryable: false,
      })),
    },
    commands: [...commands, ReleaseAttempt.make({ attempt: attempt.id, session: attempt.session })],
  };
};

const revokeSigned = ({ attempt, results }: SignerModel) => {
  const attempts = new Set([
    ...(attempt === null ? [] : [attempt.id]),
    ...results.flatMap(({ file }) => (file === null ? [] : [file.attempt])),
  ]);
  return attempts.size === 0
    ? []
    : [RevokeUrls.make({ groups: [...attempts].map(signedGroup), urls: [] })];
};

const withFile = (result: SignerResult, url: string | null, attempt: number): SignerResult =>
  url === null ? result : { ...result, file: { url, attempt } };

const fileUrls = (results: ReadonlyArray<SignerResult>) =>
  results.flatMap(({ file }) => (file === null ? [] : [file.url]));

const revokeReplaced = (
  before: ReadonlyArray<SignerResult>,
  after: ReadonlyArray<SignerResult>,
) => {
  const kept = fileUrls(after);
  const urls = fileUrls(before).filter((url) => !kept.includes(url));
  return urls.length === 0 ? [] : [RevokeUrls.make({ groups: [], urls })];
};

const clearResults = (current: SignerModel): Plan => {
  if (current.results.length === 0 && current.attempt === null)
    return { model: current, commands: [] };
  const { model, commands } = releaseAttempt({ model: current, commands: [] });
  return {
    model: { ...model, attempt: null, results: [], phase: "editing", status: null },
    commands: [...commands, ...revokeSigned(model)],
  };
};

const releaseSession = (model: SignerModel) =>
  model.session === null ? [] : [ReleaseSession.make({ session: model.session })];

const keepExports = (plan: Plan): Plan => {
  const { model, commands } = plan;
  const { attempt, results } = model;
  if (attempt === null || !results.some((result) => result.state === "exportFailed"))
    return releaseAttempt(plan);
  return {
    model: {
      ...model,
      attempt: { ...attempt, session: null },
      results: results.map((result) => ({ ...result, retryable: false })),
    },
    commands: [
      ...commands,
      ...(attempt.session === null ? [] : [ReleaseSession.make({ session: attempt.session })]),
    ],
  };
};

const chooseCertificate = (model: SignerModel, file: File): Plan => {
  const plan = keepExports(
    dropPreviews({
      ...model,
      certificateName: file.name,
      certificateLoading: false,
      session: null,
      fingerprint: null,
      signerName: null,
      status: null,
    }),
  );
  return { model: plan.model, commands: [...plan.commands, ...releaseSession(model)] };
};

const failBatch = (model: SignerModel, reason: string): Plan => {
  const unfinished = model.phase === "cancelling" ? "cancelled" : "failed";
  const signed = currentFiles(model).length;
  return releaseAttempt({
    model: {
      ...model,
      phase: "editing",
      status: failure(reason),
      results: model.results.map((result): SignerResult =>
        settled(result) ? result : { ...result, state: unfinished, error: reason },
      ),
    },
    commands: [
      track("pdf_signer_sign_completed", {
        attempted_count: model.results.length,
        failed_count: model.results.length - signed,
        signed_count: signed,
      }),
    ],
  });
};

const clearPreviews = (
  model: SignerModel,
  matches: (document: SignerDocument) => boolean,
): Plan => {
  const cleared = model.documents.filter(
    (document) => document.preview !== null && matches(document),
  );
  return {
    model: {
      ...model,
      documents: model.documents.map((document) =>
        matches(document) ? { ...document, preview: null } : document,
      ),
    },
    commands:
      cleared.length === 0
        ? []
        : [
            ReleaseDocuments.make({ documents: [], previews: previewHandles(cleared) }),
            RevokeUrls.make({
              groups: [],
              urls: cleared.flatMap((document) =>
                document.preview === null ? [] : [document.preview.image],
              ),
            }),
          ],
  };
};

const interruptPreview = (model: SignerModel) =>
  model.previewing ? [Command.interrupt(PreparePreview)] : [];

const stopPreview = ({ model, commands }: Plan): Plan => ({
  model: { ...model, generation: model.generation + 1, previewing: false },
  commands: [...interruptPreview(model), ...commands],
});

const dropPreviews = (model: SignerModel) => stopPreview(clearPreviews(model, everyDocument));

const preview = (plan: Plan, preset: SignerPreset): Plan => {
  const { model } = plan;
  const generation = model.generation + 1;
  const pending = model.documents.flatMap((document) =>
    document.preview === null && document.placement !== null
      ? [
          {
            id: document.id,
            revision: document.revision,
            placement: document.placement,
            fieldName: uniqueFieldName(document.fieldNames),
          },
        ]
      : [],
  );
  if (preset === "lote" || model.session === null || pending.length === 0) return stopPreview(plan);
  const group = `preview-${generation}`;
  return {
    model: { ...model, generation, previewing: true },
    commands: [
      ...plan.commands,
      PreparePreview.make({
        generation,
        group,
        session: model.session,
        accent: model.accent,
        documents: pending,
      }),
    ],
  };
};

const refresh = (
  model: SignerModel,
  preset: SignerPreset,
  matches: (document: SignerDocument) => boolean,
) => preview(clearPreviews(model, matches), preset);

const everyDocument = () => true;

const withPlacement = (
  model: SignerModel,
  index: number,
  placement: SignerDocument["placement"],
): SignerModel => ({
  ...model,
  documents: model.documents.map((document, position) =>
    position === index ? placeDocument(document, placement) : document,
  ),
});

const selectedDocument = (model: SignerModel) => model.documents[model.selected];

const requestPageText = (model: SignerModel): Plan => {
  const document = selectedDocument(model);
  if (document === undefined || !needsPageText(document, model.page))
    return { model, commands: [] };
  return {
    model: {
      ...model,
      documents: model.documents.map((item) =>
        item.id === document.id ? { ...item, scanned: [...item.scanned, model.page] } : item,
      ),
    },
    commands: [
      LoadPageText.make({ id: document.id, revision: document.revision, page: model.page }),
    ],
  };
};

const placed = (
  model: SignerModel,
  preset: SignerPreset,
  document: SignerDocument,
  placement: Placement,
): Plan => {
  const { model: next, commands } = clearResults(withPlacement(model, model.selected, placement));
  const plan = refresh(next, preset, (item) => item.id === document.id);
  return {
    model: plan.model,
    commands: [
      ...commands,
      ...plan.commands,
      track("pdf_signer_signature_placed", {
        document_count: next.documents.length,
        placed_count: next.documents.filter((item) => item.placement !== null).length,
        snap: placement.snap ?? "none",
      }),
    ],
  };
};

const settledDrag = (model: SignerModel, preset: SignerPreset): Plan => {
  const document = selectedDocument(model);
  if (document === undefined || document.placement === null || locked(model))
    return { model, commands: [] };
  return placed(model, preset, document, snapToContext(document.context, document.placement));
};

const resultsOf = ({ documents, results }: SignerModel): ReadonlyArray<SignerResult> =>
  documents.map((document) => ({
    id: document.id,
    name: document.name,
    state: "pending",
    file: results.find((result) => result.id === document.id)?.file ?? null,
    error: null,
    retryable: false,
  }));

const settled = (result: SignerResult) =>
  result.state === "signed" ||
  result.state === "failed" ||
  result.state === "exportFailed" ||
  result.state === "needsAttention" ||
  result.state === "cancelled";

const retryable = (result: SignerResult) => result.retryable || result.state === "exportFailed";

const previewImages = (documents: ReadonlyArray<SignerDocument>) =>
  documents.flatMap((document) => (document.preview === null ? [] : [document.preview.image]));

const resultLabel: Record<ResultState, string> = {
  pending: "Na fila",
  ready: "Pronto",
  needsAttention: "Não preparado",
  queued: "Na fila",
  signing: "Assinando…",
  signed: "Assinado",
  failed: "Falhou",
  exportFailed: "Falha ao exportar",
  cancelled: "Cancelado",
};

const initialModel = (preset: SignerPreset): SignerModel => ({
  mode: preset === "rubrica" ? "completa" : "rapida",
  certificateName: null,
  certificateLoading: false,
  session: null,
  fingerprint: null,
  signerName: null,
  passwordVisible: false,
  passwordField: 0,
  documents: [],
  documentsLoading: false,
  pagesGroup: null,
  selected: 0,
  page: 0,
  accent: defaultAccent,
  logoName: null,
  expanded: preset === "rubrica" ? ["appearance"] : [],
  generation: 0,
  previewing: false,
  phase: "editing",
  results: [],
  attempt: null,
  dragTarget: null,
  press: null,
  status: null,
  engine: "ready",
  engineAttempt: 0,
});

const chooseDocuments = (
  model: SignerModel,
  preset: SignerPreset,
  chosen: ReadonlyArray<File>,
): Plan => {
  const files = chosen.filter(isPdf);
  if (files.length === 0)
    return { model: { ...model, status: failure("Escolha arquivos PDF.") }, commands: [] };
  if (files.length > maxDocuments)
    return {
      model: { ...model, status: failure(`Escolha no máximo ${maxDocuments} PDFs por vez.`) },
      commands: [],
    };
  const generation = model.generation + 1;
  const group = `pages-${generation}`;
  const cleared = clearResults(model);
  return {
    model: {
      ...cleared.model,
      generation,
      documents: [],
      documentsLoading: true,
      pagesGroup: group,
      selected: 0,
      page: 0,
      previewing: false,
      phase: "editing",
      status: info(files.length === 1 ? "Carregando o PDF…" : `Carregando ${files.length} PDFs…`),
    },
    commands: [
      ...cleared.commands,
      ...interruptPreview(model),
      ReleaseDocuments.make({
        documents: model.documents.map((document) => document.revision.handle),
        previews: previewHandles(model.documents),
      }),
      RevokeUrls.make({
        groups: model.pagesGroup === null ? [] : [model.pagesGroup],
        urls: model.documents.flatMap((document) =>
          document.preview === null ? [] : [document.preview.image],
        ),
      }),
      OpenDocuments.make({
        files,
        render: preset !== "lote",
        group,
        holder: signerFromSubject(model.signerName),
      }),
    ],
  };
};

const SignerDef = Html.component({
  name: "Signer",
  props: SignerProps,
  model: SignerModel,
  message: SignerMessage,
});

const modeItems = (h: Html.H<SignerMessage>) => [
  { value: "rapida", label: "Rápida", icon: h.span.children(icon(h, "zap")) },
  { value: "completa", label: "Completa", icon: h.span.children(icon(h, "sliders")) },
];

const modeOf = (value: string): SignerMode => (value === "completa" ? "completa" : "rapida");

const dropZone = (
  h: Html.H<SignerMessage>,
  model: SignerModel,
  options: {
    readonly id: string;
    readonly target: DropTarget;
    readonly title: string;
    readonly label: string;
    readonly hint: string;
    readonly accept: string;
    readonly multiple: boolean;
    readonly glyph: IconName;
    readonly onFiles: (files: ReadonlyArray<File>) => SignerMessage;
  },
) =>
  h.label
    .attr("class", cx(signing.drop, model.dragTarget === options.target && signing.dropOver))
    .dropTarget({ accepts: ["Files"] })
    .on("dragenter", SignerMessage.ChangedDrag({ target: options.target }))
    .on("dragleave", SignerMessage.ChangedDrag({ target: null }))
    .on("drop", ({ files }) => SignerMessage.DroppedFiles({ target: options.target, files }))
    .children(
      h.span.attr("class", cx(signing.dropGlyph)).children(icon(h, options.glyph)),
      h.span
        .attr("class", cx(signing.dropText))
        .children(
          h.strong.attr("class", cx(signing.dropTitle)).children(options.title),
          h.span.attr("class", cx(signing.dropHint)).children(options.hint),
        ),
      h.span.attr("class", cx(signing.dropAction)).attr("aria-hidden", "true").children("Escolher"),
      h.input
        .attrs({
          id: options.id,
          type: "file",
          accept: options.accept,
          multiple: options.multiple ? "" : undefined,
          "aria-label": options.label,
        })
        .attr("class", cx(signing.fileInput))
        .disabled(locked(model))
        .value("")
        .on("change", ({ files }) => options.onFiles(files)),
    );

const placementKeys = new Set(["Enter", " ", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);

const placementKey = ({
  key,
  shift,
  alt,
}: {
  readonly key: string;
  readonly shift: boolean;
  readonly alt: boolean;
}) => (placementKeys.has(key) ? SignerMessage.PressedPlacementKey({ key, shift, alt }) : undefined);

const certificateView = SignerDef.fragment((h, model: SignerModel) =>
  h.form
    .attr("class", cx(signing.card, signing.areaCertificate))
    .attr("aria-label", "Certificado")
    .on("submit", ({ fields }) =>
      SignerMessage.SubmittedCertificate({ password: Redacted.make(fields.password ?? "") }),
    )
    .children(
      h.h3.attr("class", cx(signing.legend)).children("Certificado"),
      dropZone(h, model, {
        id: "signer-certificate",
        target: "certificate",
        title: model.certificateName ?? "Certificado A1",
        label: "Certificado A1 (.pfx ou .p12)",
        hint: ".pfx ou .p12",
        accept: ".pfx,.p12,application/x-pkcs12",
        multiple: false,
        glyph: "key",
        onFiles: (files) => SignerMessage.ChoseCertificate({ files }),
      }),
      FieldLabel(h, { htmlFor: "signer-password", children: ["Senha do certificado"] }),
      h.div.attr("class", cx(signing.passwordRow)).children(
        h.div
          .key(`password-${model.passwordField}`)
          .attr("class", cx(signing.grow))
          .children(
            Input(h, {
              id: "signer-password",
              name: "password",
              type: model.passwordVisible ? "text" : "password",
              placeholder: "Senha do certificado",
              autoComplete: "off",
              disabled: locked(model),
            }),
          ),
        Button(h, {
          variant: "secondary",
          children: model.passwordVisible ? "Ocultar" : "Mostrar",
          active: model.passwordVisible,
          onPress: SignerMessage.ToggledPassword(),
        })
          .attr("aria-label", model.passwordVisible ? "Ocultar senha" : "Mostrar senha")
          .attr("aria-pressed", model.passwordVisible ? "true" : "false")
          .attr("aria-controls", "signer-password"),
        Button(h, {
          type: "submit",
          variant: "secondary",
          children: "Carregar",
          loading: model.certificateLoading,
          disabled: locked(model),
        }),
      ),
      model.signerName === null
        ? null
        : h.p
            .attr("class", cx(signing.hint))
            .attr("data-signer-identity", "")
            .children(`Certificado de ${model.signerName}`),
    ),
);

const documentsView = SignerDef.fragment((h, model: SignerModel) =>
  h.section
    .attr("class", cx(signing.card, signing.areaDocument))
    .attr("aria-label", "Documentos")
    .children(
      h.h3.attr("class", cx(signing.legend)).children("Documentos"),
      dropZone(h, model, {
        id: "signer-documents",
        target: "documents",
        title:
          model.documents.length === 0
            ? "PDFs para assinar"
            : model.documents.length === 1
              ? (model.documents[0]?.name ?? "1 PDF")
              : `${model.documents.length} PDFs`,
        label: "PDFs para assinar",
        hint: `Arraste ou escolha até ${maxDocuments} PDFs`,
        accept: "application/pdf,.pdf",
        multiple: true,
        glyph: "upload",
        onFiles: (files) => SignerMessage.ChoseDocuments({ files }),
      }),
      h.props.preset === "lote" && model.documents.length > 0
        ? h.p
            .attr("class", cx(signing.hint))
            .children(
              "A assinatura vai no campo de assinatura vazio, na linha de assinatura ou no primeiro espaço livre da última página de cada PDF.",
            )
        : null,
    ),
);

const appearanceView = SignerDef.fragment((h, model: SignerModel) =>
  h.div.attr("class", cx(signing.card)).children(
    h.label.attr("class", cx(signing.colorRow)).children(
      h.input
        .attrs({ type: "color", "aria-label": "Cor do carimbo" })
        .attr("class", cx(signing.color))
        .disabled(locked(model))
        .value(model.accent)
        .on("change", ({ value }) => SignerMessage.ChangedAccent({ value })),
      "Cor do carimbo",
    ),
    dropZone(h, model, {
      id: "signer-logo",
      target: "logo",
      title: model.logoName ?? "Logo PNG",
      label: "Logo PNG do carimbo",
      hint: "Opcional, PNG de até 256 KB",
      accept: "image/png,.png",
      multiple: false,
      glyph: "upload",
      onFiles: (files) => SignerMessage.ChoseLogo({ files }),
    }),
    model.logoName === null
      ? null
      : h.div.attr("class", cx(signing.actions)).children(
          Button(h, {
            variant: "ghost",
            size: "sm",
            children: "Remover logo",
            disabled: locked(model),
            onPress: SignerMessage.RemovedLogo(),
          }),
        ),
    h.p
      .attr("class", cx(signing.hint))
      .children(
        "O carimbo mostra o signatário, a data, quem emitiu o certificado e o link de validação do ITI.",
      ),
  ),
);

const placementOnPage = (document: SignerDocument, page: number) =>
  document.placement !== null && document.placement.page === page ? document.placement : null;

const idleStatus = "Clique na página ou pressione Enter para posicionar a assinatura aqui.";

const placementStatus = (document: SignerDocument, page: number) =>
  placementOnPage(document, page) === null ? null : document.summary;

const pageView = SignerDef.fragment((h, model: SignerModel, document: SignerDocument) => {
  const page = model.page;
  const view = document.pages[page];
  if (view === undefined) return null;
  const image =
    document.preview !== null && document.preview.page === page
      ? document.preview.image
      : view.image;
  const placement = placementOnPage(document, page);
  const style = placement === null ? null : markerStyle(document, placement);
  const status = placementStatus(document, page);
  const label = `Página ${page + 1} de ${pageCount(document)}`;
  const described = status === null ? idleStatus : `${status.position}. ${status.text}`;
  return h.div
    .attr("class", cx(signing.documentPage, locked(model) && signing.documentLocked))
    .attrs({
      role: "button",
      tabindex: "0",
      "aria-label": `Posicionar assinatura, ${label}. ${described} Arraste o carimbo para mover e o canto para redimensionar. Setas movem, Shift com setas redimensiona e Enter encaixa.`,
      "aria-disabled": locked(model) ? "true" : "false",
      "data-signer-page": String(page),
    })
    .onMount(PlacementPointer({}).pipe(Mount.map(pointerMessage)))
    .on("keydown", placementKey, { preventDefault: true })
    .children(
      h.img
        .attrs({ src: image, alt: `${document.name}, ${label}`, draggable: "false" })
        .attr("class", cx(signing.pageImage)),
      document.suggestions
        .filter((hint) => hint.page === page)
        .map((hint) => {
          const ghost = markerStyle(document, {
            existing: null,
            snap: null,
            page: hint.page,
            rect: hint.rect,
          });
          return ghost === null
            ? null
            : h.div
                .key(`ghost-${hint.signer}`)
                .attrs({
                  "data-signer-ghost": String(hint.signer),
                  "data-signer-rect": hint.rect.join(" "),
                  "aria-hidden": "true",
                })
                .attr("class", cx(signing.ghost))
                .style(ghost)
                .children(
                  Badge(h, {
                    children: [hintLabel(hint)],
                    variant: "dot",
                    size: "compact",
                    className: "bg-background",
                  }),
                );
        }),
      placement === null || style === null
        ? null
        : h.div
            .attrs({
              "data-signer-marker": "",
              "data-signer-rect": placement.rect.join(" "),
              "data-signer-snap": placement.snap ?? "",
              "aria-hidden": "true",
            })
            .attr("class", cx(signing.rectangle, locked(model) && signing.rectangleLocked))
            .style(style)
            .children(
              document.auto === null
                ? null
                : h.span
                    .attrs({ "data-signer-auto": document.auto.reason })
                    .attr("class", cx(signing.autoBadge))
                    .children(
                      Badge(h, {
                        children: [autoBadgeText(document.auto)],
                        color: document.auto.notes.length > 0 ? "amber" : "accent",
                        size: "compact",
                      }),
                    ),
              h.span
                .attrs({ "data-signer-handle": "bottomRight" })
                .attr("class", cx(signing.handle)),
            ),
    );
});

const placementStatusView = SignerDef.fragment(
  (h, model: SignerModel, document: SignerDocument) => {
    const status = placementStatus(document, model.page);
    return Banner(h, {
      key: "signer-placement-status",
      props: {
        id: "signer-placement-status",
        title: status?.text ?? idleStatus,
        status: status?.tone ?? "info",
        role: "status",
        actions: false,
        size: "compact",
      },
    });
  },
);

const placeView = SignerDef.fragment((h, model: SignerModel) => {
  const document = selectedDocument(model);
  const ready =
    model.documents.length > 0 &&
    model.documents.every((item) => item.preview !== null) &&
    !model.previewing;
  return h.section
    .attr("class", cx(signing.card, signing.areaPlace))
    .attr("aria-label", "Posição e carimbo")
    .children(
      h.h3.attr("class", cx(signing.legend)).children("Posição e carimbo"),
      h.div
        .attr("class", cx(signing.stage))
        .attr("data-signer-preview", ready ? "ready" : "pending")
        .children(
          document === undefined
            ? h.p
                .attr("class", cx(signing.hint))
                .children(
                  model.documentsLoading
                    ? "Carregando as páginas…"
                    : "Envie um PDF e clique na página para posicionar a assinatura.",
                )
            : [
                h.div.attr("class", cx(signing.previewBar)).children(
                  model.documents.length > 1
                    ? Select(h, {
                        key: "signer-document",
                        props: {
                          id: "signer-document",
                          label: "Documento",
                          items: model.documents.map((item) => ({
                            value: item.id,
                            label: item.name,
                          })),
                          value: document.id,
                          disabled: locked(model),
                          size: "compact",
                        },
                        onPick: (value) => SignerMessage.SelectedDocument({ value }),
                      })
                    : h.p.attr("class", cx(signing.previewLabel)).children(document.name),
                  h.p
                    .attr("class", cx(signing.previewLabel))
                    .children(`Página ${model.page + 1} / ${pageCount(document)}`),
                  Button(h, {
                    variant: "ghost",
                    size: "sm",
                    children: "Remover documento",
                    disabled: locked(model),
                    onPress: SignerMessage.RemovedDocument(),
                  }),
                ),
                (document.preview?.page === model.page
                  ? document.preview.incomplete
                  : document.pages[model.page]?.incomplete) === true
                  ? h.p
                      .attr("role", "alert")
                      .children(
                        "A prévia desta página está incompleta. Confira o PDF original antes de assinar.",
                      )
                  : null,
                pageView(h, model, document),
                placementStatusView(h, model, document),
              ],
        ),
      h.div.attr("class", cx(signing.actions)).children(
        Button(h, {
          variant: "secondary",
          size: "sm",
          children: "Página anterior",
          disabled: locked(model) || document === undefined || model.page === 0,
          onPress: SignerMessage.ShowedPreviousPage(),
        }),
        Button(h, {
          variant: "secondary",
          size: "sm",
          children: "Próxima página",
          disabled:
            locked(model) || document === undefined || model.page >= pageCount(document) - 1,
          onPress: SignerMessage.ShowedNextPage(),
        }),
        Button(h, {
          variant: "secondary",
          size: "sm",
          children: "Posicionar automaticamente",
          disabled: locked(model) || document === undefined,
          onPress: SignerMessage.PlacedAutomatically(),
        }),
      ),
      Accordion(h, {
        id: "signer-appearance",
        items: [{ value: "appearance", label: "Aparência do carimbo" }],
        type: "single",
        collapsible: true,
        expanded: model.expanded,
        onPress: (value) => SignerMessage.ToggledAppearance({ value }),
        renderContent: () => h.div.children(appearanceView(h, model)),
      }),
    );
});

const earlierSignature = "(assinatura anterior)";

const resultView = SignerDef.fragment((h, model: SignerModel, result: SignerResult) => {
  const { current, file } = describeResult(model, result);
  const label = current
    ? resultLabel[result.state]
    : `${resultLabel[result.state]} ${earlierSignature}`;
  return h.li
    .key(result.id)
    .attr("class", cx(signing.result))
    .attr("data-signer-result", result.state)
    .children(
      file === null
        ? h.span.attr("class", cx(signing.resultName)).children(result.name)
        : h.a
            .attrs({ href: file.url, download: file.name })
            .attr("class", cx(signing.download, signing.resultName))
            .on("click", SignerMessage.ClickedDownload())
            .children(file.current ? file.name : `${result.name} ${earlierSignature}`),
      h.span
        .attr("class", cx(signing.resultState))
        .children(result.error === null ? label : `${label}: ${result.error}`),
    );
});

const signView = SignerDef.fragment((h, model: SignerModel) => {
  const lote = h.props.preset === "lote";
  const current = model.results.filter((result) => describeResult(model, result).current);
  const total = current.length;
  const done = current.filter(settled).length;
  const failed = current.filter(retryable).length;
  const files = currentFiles(model).length;
  return h.section
    .attr("class", cx(signing.card, signing.areaSign))
    .attr("aria-label", "Assinar")
    .children(
      h.div.attr("class", cx(signing.actions)).children(
        Button(h, {
          variant: "primary",
          children: lote ? "Assinar lote" : "Assinar",
          leadingIcon: h.span.children(icon(h, "pen")),
          loading: model.phase === "signing",
          disabled: locked(model) || model.documentsLoading || model.certificateLoading,
          onPress: SignerMessage.RequestedSign(),
        }),
        locked(model)
          ? Button(h, {
              variant: "ghost",
              children: "Cancelar",
              disabled: model.phase === "cancelling",
              onPress: SignerMessage.RequestedCancel(),
            })
          : null,
      ),
      total === 0
        ? null
        : h.div
            .attrs({
              role: "progressbar",
              "aria-label": "Progresso da assinatura",
              "aria-valuemin": "0",
              "aria-valuemax": String(total),
              "aria-valuenow": String(done),
              "aria-valuetext": `${done} de ${total}`,
            })
            .attr("class", cx(signing.progress))
            .children(
              h.div
                .attr("class", cx(signing.progressBar))
                .style({ width: `${(done / total) * 100}%` }),
            ),
      Banner(h, {
        key: "signer-status",
        props: {
          id: "signer-status",
          open: model.status !== null,
          title: model.status?.text ?? "",
          status:
            model.status?.tone === "error"
              ? "error"
              : model.status?.tone === "success"
                ? "success"
                : "info",
          role: model.status?.tone === "error" ? "alert" : "status",
          actions: false,
          size: "compact",
        },
      }),
      model.results.length === 0
        ? null
        : h.ul
            .attr("class", cx(signing.results))
            .attr("aria-label", "Documentos assinados")
            .children(model.results.map((result) => resultView(h, model, result))),
      h.div.attr("class", cx(signing.actions)).children(
        lote && model.phase === "finished" && failed > 0 && model.attempt?.batchId != null
          ? Button(h, {
              variant: "secondary",
              size: "sm",
              children: "Tentar de novo os que falharam",
              onPress: SignerMessage.RequestedRetry(),
            })
          : null,
        files > 1
          ? Button(h, {
              variant: "secondary",
              size: "sm",
              children: "Baixar todos",
              disabled: locked(model),
              onPress: SignerMessage.RequestedDownloadAll(),
            })
          : null,
      ),
    );
});

const signerView = SignerDef.view((h, model) => {
  if (model.engine === "unavailable")
    return h.section
      .attr("class", cx("docs-content", signing.page))
      .attr("data-signer", h.props.preset)
      .attr("data-signer-unavailable", "")
      .children(
        h.p
          .attr("role", "alert")
          .children(describeError(new LocalError({ code: "workerUnavailable" }))),
        Button(h, {
          variant: "primary",
          children: "Tentar novamente",
          onPress: SignerMessage.RetriedStartSigner(),
        }),
      );
  const single = h.props.preset === "lote" || model.mode === "rapida";
  return h.section
    .attr("class", cx("docs-content", signing.page))
    .attrs({
      "data-ph-no-capture": "",
      "data-analytics-sensitive": "",
      "data-signer": h.props.preset,
      "data-signer-ready":
        model.documents.length > 0 &&
        !model.previewing &&
        model.documents.every((document) => document.preview !== null)
          ? "true"
          : "false",
    })
    .children(
      h.div.attr("class", cx(signing.header)).children(
        h.props.preset === "lote"
          ? null
          : Tabs(h, {
              key: "signer-mode",
              label: "Modo de assinatura",
              value: model.mode,
              items: modeItems(h),
              size: "compact",
              onSelect: (value) => SignerMessage.SelectedMode({ mode: modeOf(value) }),
            }),
        h.p
          .attr("class", cx(signing.privacy))
          .children(
            icon(h, "lock"),
            "PDF, certificado e senha ficam no seu navegador. Nada é enviado.",
          ),
      ),
      h.div
        .attr("class", cx(signing.form, single && signing.formSingle))
        .children(
          certificateView(h, model),
          documentsView(h, model),
          single ? null : placeView(h, model),
          signView(h, model),
        ),
    );
});

const SignerNoDeps = SignerDef.make({
  init: ($) => {
    const model = initialModel($.props.preset);
    if ($.props.files.length === 0) return $.set(model);
    const plan = chooseDocuments(model, $.props.preset, $.props.files);
    return $.set(plan.model).run(...plan.commands);
  },
  update: {
    SelectedMode: ($, { mode }) => (locked($.model) ? $ : $.evolve({ mode })),
    ChoseCertificate: ($, { files: [file] }) => {
      if (file === undefined || locked($.model)) return $;
      const plan = chooseCertificate($.model, file);
      return $.set(plan.model).run(
        Command.interrupt(OpenCertificate),
        ...plan.commands,
        StageCertificate.make({ file }),
      );
    },
    SubmittedCertificate: ($, { password }) => {
      if (locked($.model)) return $;
      if ($.model.certificateName === null)
        return $.evolve({
          status: failure("Escolha o arquivo do certificado A1 (.pfx ou .p12)."),
        });
      if (Redacted.value(password).length === 0)
        return $.evolve({ status: failure("Digite a senha do certificado.") });
      const plan = dropPreviews({
        ...$.model,
        certificateLoading: true,
        session: null,
        signerName: null,
        attempt: $.model.attempt === null ? null : { ...$.model.attempt, session: null },
        results: $.model.results.map((result) => ({ ...result, retryable: false })),
        status: info("Carregando o certificado…"),
      });
      return $.set(plan.model).run(
        ...plan.commands,
        ...releaseSession($.model),
        OpenCertificate.make({ password }),
      );
    },
    ToggledPassword: ($) => $.evolve({ passwordVisible: (visible) => !visible }),
    LoadedCertificate: ($, { session, fingerprint, signerName }) => {
      if (!$.model.certificateLoading) return $.run(ReleaseSession.make({ session }));
      const plan = refresh(
        {
          ...$.model,
          session,
          fingerprint,
          signerName,
          certificateLoading: false,
          passwordVisible: false,
          passwordField: $.model.passwordField + 1,
          status: { tone: "success", text: "Certificado carregado." },
        },
        $.props.preset,
        everyDocument,
      );
      const { model, commands } =
        plan.model.attempt?.fingerprint === fingerprint ? plan : releaseAttempt(plan);
      return $.set(model).run(...commands);
    },
    FailedCertificate: ($, { reason }) =>
      $.evolve({ certificateLoading: false, status: failure(reason) }),
    ChoseDocuments: ($, { files }) => {
      if (locked($.model)) return $;
      const plan = chooseDocuments($.model, $.props.preset, files);
      return $.set(plan.model).run(...plan.commands);
    },
    LoadedDocuments: ($, { group, documents }) => {
      if (group !== $.model.pagesGroup)
        return $.run(
          RevokeUrls.make({ groups: [group], urls: [] }),
          ReleaseDocuments.make({
            documents: documents.map((document) => document.revision.handle),
            previews: [],
          }),
        );
      const plan = preview(
        {
          model: {
            ...$.model,
            documents,
            documentsLoading: false,
            selected: 0,
            page: documents[0]?.placement?.page ?? 0,
            status: null,
          },
          commands: [],
        },
        $.props.preset,
      );
      return $.set(plan.model).run(...plan.commands);
    },
    FailedDocuments: ($, { group, reason }) =>
      group === $.model.pagesGroup
        ? $.evolve({ documentsLoading: false, pagesGroup: null, status: failure(reason) })
        : $,
    SelectedDocument: ($, { value }) => {
      const selected = $.model.documents.findIndex((document) => document.id === value);
      if (selected < 0) return $;
      const plan = requestPageText({
        ...$.model,
        selected,
        page: $.model.documents[selected]?.placement?.page ?? 0,
      });
      return $.set(plan.model).run(...plan.commands);
    },
    RemovedDocument: ($) => {
      const document = selectedDocument($.model);
      if (document === undefined || locked($.model)) return $;
      const documents = $.model.documents.filter((item) => item.id !== document.id);
      const selected = Math.min($.model.selected, Math.max(0, documents.length - 1));
      const cleared = clearResults($.model);
      const plan = preview(
        {
          model: {
            ...cleared.model,
            documents,
            selected,
            page: documents[selected]?.placement?.page ?? 0,
          },
          commands: [
            ...cleared.commands,
            ReleaseDocuments.make({
              documents: [document.revision.handle],
              previews: previewHandles([document]),
            }),
            RevokeUrls.make({
              groups: [],
              urls: [...previewImages([document]), ...document.pages.map((page) => page.image)],
            }),
          ],
        },
        $.props.preset,
      );
      return $.set(plan.model).run(
        ...plan.commands,
        track("pdf_signer_document_removed", { remaining_count: documents.length }),
      );
    },
    ShowedPreviousPage: ($) => {
      const plan = requestPageText({ ...$.model, page: Math.max(0, $.model.page - 1) });
      return $.set(plan.model).run(...plan.commands);
    },
    ShowedNextPage: ($) => {
      const document = selectedDocument($.model);
      if (document === undefined) return $;
      const plan = requestPageText({
        ...$.model,
        page: Math.min(pageCount(document) - 1, $.model.page + 1),
      });
      return $.set(plan.model).run(...plan.commands);
    },
    LoadedPageText: ($, { id, pages, context }) =>
      $.evolve({
        documents: (documents) =>
          documents.map((document) =>
            document.id === id ? withPageText(document, context, pages) : document,
          ),
      }),
    FailedPageText: ($) => $,
    PressedPage: ($, point) => {
      const document = selectedDocument($.model);
      if (document === undefined || locked($.model)) return $;
      return $.evolve({
        press: { grip: gripAt(document, $.model.page, point), x: point.x, y: point.y },
      });
    },
    MovedPagePointer: ($, point) => {
      const press = $.model.press;
      if (press === null || press.grip === "page") return $;
      if (point.buttons === 0) {
        const plan = settledDrag({ ...$.model, press: null }, $.props.preset);
        return $.set(plan.model).run(...plan.commands);
      }
      const document = selectedDocument($.model);
      if (document === undefined || document.placement === null || locked($.model)) return $;
      const placement = dragPlacement(document, document.placement, {
        handle: press.grip,
        dx: point.x - press.x,
        dy: point.y - press.y,
        width: point.width,
      });
      const cleared = clearResults(withPlacement($.model, $.model.selected, placement));
      const plan = stopPreview(clearPreviews(cleared.model, (item) => item.id === document.id));
      return $.set({
        ...plan.model,
        press: { grip: press.grip, x: point.x, y: point.y },
      }).run(...cleared.commands, ...plan.commands);
    },
    ReleasedPage: ($, point) => {
      const press = $.model.press;
      if (press === null) return $;
      const released: SignerModel = { ...$.model, press: null };
      const document = selectedDocument(released);
      const placement =
        press.grip !== "page" || document === undefined || locked(released)
          ? null
          : placeAt(document, released.page, point);
      const plan =
        press.grip !== "page"
          ? settledDrag(released, $.props.preset)
          : document === undefined || placement === null
            ? { model: released, commands: [] }
            : placed(released, $.props.preset, document, placement);
      return $.set(plan.model).run(...plan.commands);
    },
    CancelledPagePointer: ($) => {
      const press = $.model.press;
      if (press === null) return $;
      const released: SignerModel = { ...$.model, press: null };
      const plan =
        press.grip === "page"
          ? { model: released, commands: [] }
          : settledDrag(released, $.props.preset);
      return $.set(plan.model).run(...plan.commands);
    },
    PressedPlacementKey: ($, press) => {
      const document = selectedDocument($.model);
      if (document === undefined || locked($.model)) return $;
      const current = document.placement;
      const placement =
        current === null || current.page !== $.model.page
          ? placeAtCenter(document, $.model.page)
          : press.key === "Enter" || press.key === " "
            ? snapToContext(document.context, current)
            : nudgePlacement(document, current, press);
      if (placement === null) return $;
      const plan = placed($.model, $.props.preset, document, placement);
      return $.set(plan.model).run(...plan.commands);
    },
    PlacedAutomatically: ($) => {
      if (locked($.model) || $.model.documents.length === 0) return $;
      const holder = signerFromSubject($.model.signerName);
      const documents = $.model.documents.map((document) => planDocument(document, holder));
      const missing = documents.filter((document) => document.auto === null).length;
      const cleared = clearResults($.model);
      const next: SignerModel = {
        ...cleared.model,
        documents,
        status:
          missing === 0
            ? null
            : info(
                "Não encontramos um espaço livre para a assinatura. A posição atual foi mantida.",
              ),
      };
      const plan = refresh(next, $.props.preset, everyDocument);
      return $.set({
        ...plan.model,
        page: selectedDocument(next)?.placement?.page ?? $.model.page,
      }).run(
        ...cleared.commands,
        ...plan.commands,
        track("pdf_signer_auto_place_started", { document_count: next.documents.length }),
        track("pdf_signer_auto_place_completed", {
          placed_count: next.documents.length - missing,
          total_count: next.documents.length,
        }),
      );
    },
    ChangedAccent: ($, { value }) => {
      if (locked($.model) || !/^#[0-9a-fA-F]{6}$/.test(value) || value === $.model.accent) return $;
      const plan = refresh({ ...$.model, accent: value }, $.props.preset, everyDocument);
      return $.set(plan.model).run(...plan.commands);
    },
    ChoseLogo: ($, { files: [file] }) =>
      file === undefined || locked($.model) ? $ : $.run(StageLogo.make({ file })),
    StagedLogo: ($, { name }) => {
      const plan = refresh(
        { ...$.model, logoName: name, status: null },
        $.props.preset,
        everyDocument,
      );
      return $.set(plan.model).run(...plan.commands);
    },
    FailedLogo: ($, { reason }) => $.evolve({ status: failure(reason) }),
    RemovedLogo: ($) => (locked($.model) ? $ : $.run(StageLogo.make({ file: null }))),
    ClearedLogo: ($) => {
      const plan = refresh({ ...$.model, logoName: null }, $.props.preset, everyDocument);
      return $.set(plan.model).run(...plan.commands);
    },
    ToggledAppearance: ($, { value }) =>
      $.evolve({
        expanded: (expanded) =>
          toggleExpanded(expanded, value, {
            items: [{ value: "appearance", label: "Aparência do carimbo" }],
            type: "single",
            collapsible: true,
          }),
      }),
    PreparedPreview: ($, { generation, group, previews }) => {
      if (generation !== $.model.generation)
        return $.run(
          RevokeUrls.make({ groups: [group], urls: [] }),
          ReleaseDocuments.make({
            documents: [],
            previews: previews.map((item) => item.previewHandle),
          }),
        );
      return $.evolve({
        previewing: false,
        documents: (documents) =>
          documents.map((document) => ({
            ...document,
            preview: previews.find((item) => item.id === document.id) ?? document.preview,
          })),
        status: info(
          $.model.documents.length === 1
            ? "Prévia pronta. Confira o carimbo e clique em Assinar."
            : "Prévias prontas. Confira o carimbo e clique em Assinar.",
        ),
      });
    },
    FailedPreview: ($, { generation, reason }) =>
      generation === $.model.generation
        ? $.evolve({ previewing: false, status: failure(reason) })
        : $,
    RequestedSign: ($) => {
      const model = $.model;
      if (locked(model)) return $;
      const session = model.session ?? model.attempt?.session ?? null;
      if (session === null)
        return $.evolve({
          status: failure(
            "Carregue o certificado antes de assinar: escolha o arquivo, digite a senha e clique em Carregar.",
          ),
        }).run(track("pdf_signer_sign_blocked", { reason: "missing_certificate" }));
      if (model.documents.length === 0)
        return $.evolve({
          status: failure(`Adicione de 1 a ${maxDocuments} PDFs.`),
        }).run(track("pdf_signer_sign_blocked", { reason: "no_documents" }));
      const fieldName = uniqueFieldName(model.documents.flatMap((document) => document.fieldNames));
      const placed = model.documents.flatMap((document) =>
        document.placement === null
          ? []
          : [
              {
                id: document.id,
                revision: document.revision,
                placement: document.placement,
                fieldName,
              },
            ],
      );
      if (placed.length !== model.documents.length)
        return $.evolve({
          status: failure("Posicione a assinatura em cada documento."),
        }).run(track("pdf_signer_sign_blocked", { reason: "no_signature_placement" }));
      const started = track("pdf_signer_sign_started", { document_count: placed.length });
      const phase: SignerModel["phase"] = "signing";
      const attempt = model.generation + 1;
      const signing = {
        generation: attempt,
        session: null,
        attempt: { id: attempt, fingerprint: model.fingerprint, session, batchId: null },
        phase,
        results: resultsOf(model),
        status: info(placed.length === 1 ? "Assinando o documento…" : "Assinando os documentos…"),
      };
      if ($.props.preset === "lote")
        return $.evolve(signing).run(
          started,
          PrepareBatch.make({ attempt, session, accent: model.accent, documents: placed }),
        );
      const prepared = model.documents.flatMap((document) =>
        document.preview === null
          ? []
          : [
              {
                id: document.id,
                preparationId: document.preview.preparationId,
                previewHandle: document.preview.previewHandle,
              },
            ],
      );
      if (prepared.length !== model.documents.length)
        return $.evolve({ status: info("Aguarde a prévia da assinatura.") }).run(
          track("pdf_signer_sign_blocked", { reason: "preview_pending" }),
        );
      return $.evolve(signing).run(
        started,
        SignDocuments.make({ attempt, session, documents: prepared }),
      );
    },
    ChangedResult: ($, { attempt, update, url }) => {
      if (!isCurrent($.model, attempt))
        return $.run(...(url === null ? [] : [RevokeUrls.make({ groups: [], urls: [url] })]));
      const results = $.model.results.map((result) =>
        result.id === update.id
          ? withFile({ ...result, state: update.state, error: update.error }, url, attempt)
          : result,
      );
      return $.evolve({ results }).run(...revokeReplaced($.model.results, results));
    },
    FinishedSigning: ($, { attempt }) => {
      const current = $.model.attempt;
      if (current === null || !isCurrent($.model, attempt)) return $;
      const failed = $.model.results.filter((result) => result.state !== "signed").length;
      const signed = $.model.results.length - failed;
      return $.evolve({
        phase: "finished",
        attempt: { ...current, session: null, batchId: null },
        documents: (documents) => documents.map((document) => ({ ...document, preview: null })),
        status:
          failed === 0
            ? { tone: "success", text: "Assinatura concluída. Baixe os PDFs assinados abaixo." }
            : failure("Alguns PDFs não puderam ser assinados. Veja o motivo de cada um na lista."),
      }).run(
        RevokeUrls.make({ groups: [], urls: previewImages($.model.documents) }),
        track("pdf_signer_sign_completed", {
          attempted_count: $.model.results.length,
          failed_count: failed,
          signed_count: signed,
        }),
      );
    },
    RequestedCancel: ($) => {
      if ($.model.phase !== "signing") return $;
      const batchId = $.model.attempt?.batchId ?? null;
      if (batchId !== null)
        return $.evolve({ phase: "cancelling", status: info("Cancelando o lote…") }).run(
          CancelBatch.make({ batchId }),
        );
      const plan = releaseAttempt({
        model: {
          ...$.model,
          phase: "editing",
          documents: $.model.documents.map((document) => ({ ...document, preview: null })),
          results: $.model.results.map((result): SignerResult =>
            settled(result) ? result : { ...result, state: "cancelled" },
          ),
          status: info("Assinatura cancelada. Carregue o certificado de novo para assinar."),
        },
        commands: [RevokeUrls.make({ groups: [], urls: previewImages($.model.documents) })],
      });
      return $.set(plan.model).run(
        $.props.preset === "lote"
          ? Command.interrupt(PrepareBatch)
          : Command.interrupt(SignDocuments),
        ...plan.commands,
      );
    },
    AdoptedBatch: ($, { attempt, batchId, items }) => {
      const current = $.model.attempt;
      if (current === null || !isCurrent($.model, attempt)) return $;
      const exported = currentFiles($.model).map(({ id }) => id);
      return $.evolve({
        attempt: { ...current, batchId },
        results: (results) =>
          results.map((result) => {
            const item = items.find((entry) => entry.id === result.id);
            return item === undefined || exported.includes(result.id)
              ? result
              : {
                  ...result,
                  state: item.state === "signed" ? "signing" : item.state,
                  error: item.error,
                };
          }),
      }).run(
        WatchBatch.make({
          attempt,
          batchId,
          exported,
        }),
        ...($.model.phase === "cancelling" ? [CancelBatch.make({ batchId })] : []),
      );
    },
    LostSigner: ($) => {
      const { attempt, session, previewing } = $.model;
      if (locked($.model))
        return $.evolve({
          session: null,
          signerName: null,
          attempt: attempt === null ? null : { ...attempt, session: null },
        }).run(...releaseSession($.model));
      if (
        session === null &&
        !previewing &&
        (attempt === null || (attempt.session === null && attempt.batchId === null))
      )
        return $;
      const plan = releaseAttempt(
        dropPreviews({
          ...$.model,
          session: null,
          signerName: null,
          status: failure(
            "O assinador foi reiniciado. Carregue o certificado de novo para assinar.",
          ),
        }),
      );
      return $.set(plan.model).run(...plan.commands, ...releaseSession($.model));
    },
    FailedStartSigner: ($) =>
      $.evolve({
        engine: "unavailable",
        status: failure(describeError(new LocalError({ code: "workerUnavailable" }))),
      }),
    RetriedStartSigner: ($) => {
      if ($.model.engine !== "unavailable") return $;
      const model = {
        ...initialModel($.props.preset),
        engineAttempt: $.model.engineAttempt + 1,
      };
      if ($.props.files.length === 0) return $.set(model);
      const plan = chooseDocuments(model, $.props.preset, $.props.files);
      return $.set(plan.model).run(...plan.commands);
    },
    FailedBatch: ($, { attempt, reason }) => {
      if (!isCurrent($.model, attempt)) return $;
      const plan = failBatch($.model, reason);
      return $.set(plan.model).run(...plan.commands);
    },
    FailedConfirmation: ($, { attempt, reason }) => {
      if ($.model.phase !== "signing" || !isCurrent($.model, attempt)) return $;
      const plan = failBatch($.model, reason);
      return $.set(plan.model).run(Command.interrupt(WatchBatch), ...plan.commands);
    },
    FinishedBatch: ($, { attempt, outcomes }) => {
      const current = $.model.attempt;
      if (current === null || !isCurrent($.model, attempt)) return $;
      const released = current.batchId === null;
      const cancelling = $.model.phase === "cancelling";
      const results = $.model.results.map((result): SignerResult => {
        const outcome = outcomes.find((item) => item.id === result.id);
        return outcome === undefined
          ? result
          : withFile(
              {
                ...result,
                state: outcome.state,
                error: outcome.error,
                retryable: outcome.retryable && current.session !== null,
              },
              outcome.url,
              attempt,
            );
      });
      const signed = currentFiles({ ...$.model, results }).length;
      const retry = results.filter(retryable).length;
      return $.evolve({
        phase: "finished",
        results,
        attempt: released ? { ...current, session: null } : current,
        status:
          signed === results.length
            ? { tone: "success", text: "Lote assinado. Baixe os PDFs assinados abaixo." }
            : cancelling
              ? info(
                  signed === 0
                    ? "Lote cancelado. Nenhum PDF foi assinado."
                    : "Lote cancelado. Baixe abaixo os PDFs que já tinham sido assinados.",
                )
              : retry > 0
                ? failure("Alguns PDFs não puderam ser assinados. Tente de novo os que falharam.")
                : failure(
                    released
                      ? "Nenhum PDF pôde ser preparado. Veja o motivo de cada um na lista e carregue o certificado de novo para assinar."
                      : "Alguns PDFs não puderam ser preparados. Veja o motivo de cada um na lista.",
                  ),
      }).run(
        ...revokeReplaced($.model.results, results),
        track("pdf_signer_sign_completed", {
          attempted_count: results.length,
          failed_count: results.length - signed,
          signed_count: signed,
        }),
      );
    },
    RequestedRetry: ($) => {
      const attempt = $.model.attempt;
      if (
        attempt === null ||
        attempt.batchId === null ||
        attempt.fingerprint !== $.model.fingerprint ||
        locked($.model)
      )
        return $;
      const { id, batchId } = attempt;
      const failed = attempt.session === null ? [] : retrySelection($.model.results);
      const unexported = $.model.results.filter((result) => result.state === "exportFailed");
      if (failed.length === 0 && unexported.length === 0) return $;
      const retrying = $.evolve({
        phase: "signing",
        status: info("Tentando de novo os PDFs que falharam…"),
        results: (results) =>
          results.map((result): SignerResult =>
            retryable(result)
              ? { ...result, state: "queued", error: null, retryable: false }
              : result,
          ),
      });
      return failed.length > 0
        ? retrying.run(RetryBatch.make({ attempt: id, batchId, itemIds: failed }))
        : retrying.run(
            WatchBatch.make({
              attempt: id,
              batchId,
              exported: currentFiles($.model).map((file) => file.id),
            }),
          );
    },
    RequestedDownloadAll: ($) =>
      $.run(
        DownloadSigned.make({
          files: currentFiles($.model).map(({ url, name }) => ({ url, name })),
        }),
      ),
    ClickedDownload: ($) => $.run(track("pdf_signer_signed_pdf_downloaded", { document_count: 1 })),
    ChangedDrag: ($, { target }) => $.evolve({ dragTarget: target }),
    DroppedFiles: ($, { target, files }) => {
      const cleared = { ...$.model, dragTarget: null };
      if (locked(cleared)) return $.set(cleared);
      if (target === "documents") {
        const plan = chooseDocuments(cleared, $.props.preset, files);
        return $.set(plan.model).run(...plan.commands);
      }
      const [file] = files;
      if (file === undefined) return $.set(cleared);
      if (target === "logo") return $.set(cleared).run(StageLogo.make({ file }));
      const plan = chooseCertificate(cleared, file);
      return $.set(plan.model).run(
        Command.interrupt(OpenCertificate),
        ...plan.commands,
        StageCertificate.make({ file }),
      );
    },
  },
  subscriptions: () => [
    Subscription.make("signer-crashes", signerCrashes.pipe(Stream.as(SignerMessage.LostSigner()))),
  ],
  view: signerView,
});

export const withSignerClient = (
  client: Layer.Layer<LocalClient | Lifecycle, LocalError>,
  ownership: Layer.Layer<SignerOwnership> = SignerOwnership.layer,
) =>
  Component.provide(
    SignerNoDeps,
    {
      key: (_, model) => model.engineAttempt,
      layer: () => {
        const services = Layer.merge(client, ownership);
        // [allow-provide: each signer instance owns its signing workers and object URLs]
        const engine = Layer.provideMerge(SignerEngine.layer, services);
        // [allow-provide: each signer instance owns its signing workers and object URLs]
        return Layer.provideMerge(signerCommandsLayer, engine);
      },
    },
    { onFailure: () => SignerMessage.FailedStartSigner(), server: false },
  );

export const Signer = withSignerClient(signerClientLayer);
