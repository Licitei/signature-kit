import { docsClientLayer } from "../docs-client";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { LocalClient } from "@signature-kit/browser/client";
import {
  Document,
  Heading,
  Image,
  Link,
  Page,
  Paragraph,
  Row,
  Stack,
  Text,
} from "@signature-kit/engine/compose";
import type { ComposeNode } from "@signature-kit/engine/compose";
import type { LocalError } from "@signature-kit/engine/rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { Field, FieldLabel } from "../fluid/components/field";
import { Input } from "../fluid/components/input";
import { Select } from "../fluid/components/select";
import { cx } from "../styles";
import { kit } from "../styles/tools";
import { describeError, fileBytes, unexpectedMessage } from "../tool-client";
import { downloadLink, fileDrop, privacyNote, problemBanner } from "./parts";
import {
  bitmapBlob,
  ChosenFiles,
  EngineState,
  ObjectUrls,
  pdfBlob,
  takeRevision,
  ToolState,
} from "./runtime";

const BadgeVariant = Schema.Literals(["full", "compact"]);
type BadgeVariant = typeof BadgeVariant.Type;

const BadgeForm = Schema.Struct({
  signer: Schema.String,
  document: Schema.String,
  organization: Schema.String,
  issuer: Schema.String,
  date: Schema.String,
  accent: Schema.String,
  ink: Schema.String,
});
type BadgeForm = typeof BadgeForm.Type;
const BadgeField = Schema.Literals([
  "signer",
  "document",
  "organization",
  "issuer",
  "date",
  "accent",
  "ink",
]);
type BadgeField = typeof BadgeField.Type;

const Message = UiSchema.TaggedEnum({
  Warmed: { ok: Schema.Boolean },
  EngineFailed: {},
  ChangedField: { field: BadgeField, value: Schema.String },
  ChangedVariant: { value: Schema.String },
  ChoseLogo: { files: Schema.Array(Schema.instanceOf(File)) },
  ChangedDrag: { over: Schema.Boolean },
  Rendered: { preview: Schema.String, pdf: Schema.String },
  Failed: { message: Schema.String },
});

const Model = Schema.Struct({
  engine: EngineState,
  state: ToolState,
  form: BadgeForm,
  variant: BadgeVariant,
  logo: Schema.NullOr(Schema.String),
  over: Schema.Boolean,
  preview: Schema.NullOr(Schema.String),
  pdf: Schema.NullOr(Schema.String),
  problem: Schema.NullOr(Schema.String),
});

const variants: ReadonlyArray<{ readonly value: BadgeVariant; readonly label: string }> = [
  { value: "full", label: "Completo (220 × 70 pt)" },
  { value: "compact", label: "Compacto (155 × 48 pt)" },
];

const logoSlot = "logo";
const hex = /^#[0-9a-fA-F]{6}$/;
const legalBasis = "Assinatura digital qualificada ICP-Brasil (MP 2.200-2/2001; Lei 14.063/2020)";
const verificationLabel = "Verifique em validar.iti.gov.br";
const verificationUrl = "https://validar.iti.gov.br";

const maskedDocument = (value: string) => {
  const digits = value.replaceAll(/\D/g, "");
  if (digits.length === 11) return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
  if (digits.length === 14)
    return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
  return "";
};

const signingDate = (value: string) => {
  const [year, month, day] = value.split("-");
  return year === undefined || month === undefined || day === undefined
    ? value
    : `${day}/${month}/${year}`;
};

const line = (
  value: string,
  fontSize: number,
  color: "ink" | "muted" | "accent" = "ink",
  link = false,
): ComposeNode =>
  Text(value, {
    color,
    fontSize,
    lineHeight: 1.26,
    fitSingleLine: true,
    ...(link ? { textDecoration: "underline" } : {}),
  });

const badgeNode = (form: BadgeForm, variant: BadgeVariant, logo: Uint8Array | undefined) => {
  const full = variant === "full";
  const width = full ? 220 : 155;
  const height = full ? 70 : 48;
  const detail = full ? 6.5 : 5.4;
  const identity = [maskedDocument(form.document), form.organization.trim()]
    .filter((value) => value !== "")
    .join(" · ");
  const details = Stack(
    [
      line(`Signatário · ${form.signer.trim() || "Nome do signatário"}`, full ? 9.4 : 7, "accent"),
      ...(identity === "" ? [] : [line(identity, detail)]),
      line(`Assinado em ${signingDate(form.date)}`, detail),
      line(`Certificado emitido por ${form.issuer.trim() || "AC de exemplo"}`, detail, "muted"),
      line(legalBasis, full ? 5.2 : 4.5, "muted"),
      Link(verificationUrl, [line(verificationLabel, detail, "accent", true)]),
    ],
    { gap: full ? 1.6 : 0.35, grow: 1 },
  );
  return Stack(
    [
      logo === undefined
        ? details
        : Row([Image(logo, { width: 20, height: 20 }, "contain"), details], {
            gap: 4,
            align: "start",
          }),
    ],
    {
      width,
      height,
      padding: full ? 6 : 2,
      background: "paper",
      borderColor: "line",
      borderWidth: 0.7,
      borderRadius: 4,
    },
  );
};

const sampleDocument = (form: BadgeForm, variant: BadgeVariant, logo: Uint8Array | undefined) =>
  Document(
    Page([
      Heading("Prévia do selo de assinatura"),
      Paragraph(
        "Prévia visual, sem assinatura. Este PDF não contém assinatura digital nem usa certificado. Ele mostra como o selo aparece na página quando o SignatureKit assina com um certificado A1.",
        { textAlign: "justify", margin: [0, 0, 24, 0] },
      ),
      badgeNode(form, variant, logo),
    ]),
  );

class Warm extends Command.Service<Warm>()("docs/badge/Warm", { success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      return () =>
        client.prewarm().pipe(
          Effect.as(Message.Warmed({ ok: true })),
          Effect.orElseSucceed(() => Message.Warmed({ ok: false })),
        );
    }),
  );
}

class KeepLogo extends Command.Service<KeepLogo>()("docs/badge/KeepLogo", {
  args: { file: Schema.instanceOf(File) },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* ChosenFiles;
      return ({ file }) => files.put(logoSlot, file);
    }),
  );
}

class RenderBadge extends Command.Service<RenderBadge>()("docs/badge/Render", {
  args: { form: BadgeForm, variant: BadgeVariant, previous: Schema.Array(Schema.String) },
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      const files = yield* ChosenFiles;
      const urls = yield* ObjectUrls;
      return ({ form, variant, previous }) =>
        Effect.gen(function* () {
          yield* Effect.sleep("200 millis");
          if (!hex.test(form.accent) || !hex.test(form.ink))
            return Message.Failed({ message: "Escolha cores no formato #RRGGBB." });
          const logoFile = yield* files.get(logoSlot);
          const logo = Option.isSome(logoFile) ? yield* fileBytes(logoFile.value) : undefined;
          const revision = yield* client.composeDocument({
            document: sampleDocument(form, variant, logo),
            options: { theme: { accent: form.accent, ink: form.ink } },
          });
          const preview = yield* client
            .renderPage({ handle: revision.handle, pageIndex: 0, scale: 1.4 })
            .pipe(
              Effect.flatMap((page) => bitmapBlob(page, "image/png")),
              Effect.onError(() => client.releaseDocument(revision.handle).pipe(Effect.ignore)),
            );
          const bytes = yield* takeRevision(client, revision);
          yield* urls.revoke(previous);
          return Message.Rendered({
            preview: yield* urls.make(preview),
            pdf: yield* urls.make(pdfBlob(bytes)),
          });
        }).pipe(
          Effect.catch((error: LocalError) =>
            Effect.succeed(Message.Failed({ message: describeError(error) })),
          ),
          Effect.catchDefect(() => Effect.succeed(Message.Failed({ message: unexpectedMessage }))),
        );
    }),
  );
}

const initialForm: BadgeForm = {
  signer: "Maria da Silva",
  document: "123.456.789-09",
  organization: "",
  issuer: "AC Exemplo v5",
  date: "2026-12-07",
  accent: "#1f2937",
  ink: "#111827",
};

const fields: ReadonlyArray<{
  readonly field: BadgeField;
  readonly label: string;
  readonly type: string;
}> = [
  { field: "signer", label: "Nome do signatário", type: "text" },
  { field: "document", label: "CPF ou CNPJ", type: "text" },
  { field: "organization", label: "Organização (opcional)", type: "text" },
  { field: "issuer", label: "Autoridade certificadora", type: "text" },
  { field: "date", label: "Data da assinatura", type: "date" },
];

const previousOf = (model: { readonly preview: string | null; readonly pdf: string | null }) =>
  [model.preview, model.pdf].flatMap((url) => (url === null ? [] : [url]));

const BadgeDef = Html.component({
  name: "BadgeTool",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
});

const BadgeView = BadgeDef.make({
  init: ($) =>
    $.set({
      engine: "starting",
      state: "working",
      form: initialForm,
      variant: "full",
      logo: null,
      over: false,
      preview: null,
      pdf: null,
      problem: null,
    }).run(Warm.make(), RenderBadge.make({ form: initialForm, variant: "full", previous: [] })),
  update: {
    Warmed: ($, { ok }) => $.evolve({ engine: ok ? "ready" : "failed" }),
    EngineFailed: ($) =>
      $.evolve({
        engine: "failed",
        state: "failed",
        problem: "Não foi possível iniciar a ferramenta. Recarregue a página e tente novamente.",
      }),
    ChangedDrag: ($, { over }) => $.evolve({ over }),
    ChangedField: ($, { field, value }) => {
      const form = { ...$.model.form, [field]: value };
      return $.evolve({ form, state: "working" }).run(
        RenderBadge.make({ form, variant: $.model.variant, previous: previousOf($.model) }),
      );
    },
    ChangedVariant: ($, { value }) => {
      const variant = variants.find((entry) => entry.value === value)?.value ?? $.model.variant;
      return $.evolve({ variant, state: "working" }).run(
        RenderBadge.make({ form: $.model.form, variant, previous: previousOf($.model) }),
      );
    },
    ChoseLogo: ($, { files }) => {
      const [file] = files;
      if (file === undefined) return $.evolve({ over: false });
      if (file.type !== "image/png" && file.type !== "image/jpeg")
        return $.evolve({ over: false, state: "failed", problem: "Use um logo em PNG ou JPEG." });
      if (file.size > 256 * 1024)
        return $.evolve({
          over: false,
          state: "failed",
          problem: "O logo do selo pode ter até 256 KB.",
        });
      return $.evolve({ over: false, logo: file.name, state: "working" }).run(
        KeepLogo.make({ file }),
        RenderBadge.make({
          form: $.model.form,
          variant: $.model.variant,
          previous: previousOf($.model),
        }),
      );
    },
    Rendered: ($, { preview, pdf }) => $.evolve({ state: "done", preview, pdf, problem: null }),
    Failed: ($, { message }) => $.evolve({ state: "failed", problem: message }),
  },
  view: (h, model) =>
    h.section
      .attr("class", cx("ph-no-capture", kit.panel))
      .attr("data-analytics-sensitive", "true")
      .attr("data-tool", "badge")
      .attr("data-state", model.state)
      .attr("data-engine", model.engine)
      .children(
        h.h2.attr("class", cx(kit.heading)).children("Prévia do selo de assinatura"),
        privacyNote(h, "Prévia visual, sem assinatura. Nada é enviado."),
        h.div.attr("class", cx(kit.split)).children(
          h.div.attr("class", cx(kit.controls)).children(
            Select(h, {
              key: "variant",
              props: {
                id: "tool-badge-variant",
                label: "Formato do selo",
                value: model.variant,
                items: variants,
              },
              onPick: (value) => Message.ChangedVariant({ value }),
            }),
            ...fields.map(({ field, label, type }) =>
              Field(h, {
                children: [
                  FieldLabel(h, { htmlFor: `tool-badge-${field}`, children: [label] }),
                  Input(h, {
                    id: `tool-badge-${field}`,
                    type,
                    value: model.form[field],
                    onInput: (value) => Message.ChangedField({ field, value }),
                  }),
                ],
              }).key(field),
            ),
            ...(
              [
                ["accent", "Cor de destaque"],
                ["ink", "Cor do texto"],
              ] satisfies ReadonlyArray<readonly [BadgeField, string]>
            ).map(([field, label]) =>
              h.label
                .key(field)
                .attr("class", cx(kit.colorRow))
                .children(
                  h.input
                    .attr("type", "color")
                    .attr("id", `tool-badge-${field}`)
                    .attr("class", cx(kit.color))
                    .value(model.form[field])
                    .on("input", ({ value }) => Message.ChangedField({ field, value })),
                  label,
                ),
            ),
            fileDrop(h, {
              id: "tool-badge-logo",
              accept: "image/png,image/jpeg",
              glyph: "image",
              title: model.logo ?? "Logo (opcional)",
              hint: "PNG ou JPEG, até 256 KB",
              action: model.logo === null ? "Escolher" : "Trocar",
              over: model.over,
              onFiles: (files) => Message.ChoseLogo({ files }),
              onOver: (over) => Message.ChangedDrag({ over }),
            }),
          ),
          h.div
            .attr("class", cx(kit.column))
            .attr("role", "status")
            .attr("aria-live", "polite")
            .children(
              problemBanner(h, "tool-badge-problem", model.problem),
              model.preview === null
                ? h.div.attr("class", cx(kit.previewGhost)).attr("aria-hidden", "true")
                : h.img
                    .attr("class", cx(kit.preview))
                    .attr("src", model.preview)
                    .attr("data-badge-preview", "")
                    .attr("alt", "Prévia do selo de assinatura em uma página de exemplo"),
              model.pdf === null
                ? null
                : h.div.attr("class", cx(kit.actions)).children(
                    downloadLink(h, {
                      href: model.pdf,
                      name: "previa-selo-de-assinatura.pdf",
                      label: "Baixar prévia em PDF",
                      variant: "secondary",
                    }),
                  ),
            ),
        ),
      ),
});

export const BadgeTool = Component.provide(
  BadgeView,
  Layer.mergeAll(Warm.layer, KeepLogo.layer, RenderBadge.layer).pipe(
    // [allow-provide: docs tool component assembly]
    Layer.provide([docsClientLayer, ChosenFiles.layer, ObjectUrls.layer]),
  ),
  { onFailure: () => Message.EngineFailed(), server: false },
);
