import { Schema } from "effect";
import type { Style } from "./compose.js";
import { DocumentHeader, DocumentMeta, ProposalItems, ProposalItemsProps } from "./pdf-blocks.js";
import { Letterhead } from "./pdf-letterheads.js";
import type { LetterheadProps } from "./pdf-letterheads.js";
import { SignaturePanel } from "./pdf-stamps.js";
import type { H } from "./pdf-ui.js";
import { Signatories } from "./signatories.js";
import { maskDocument } from "./stamp-facts.js";

const Line = Schema.NonEmptyString;

export const Party = Schema.Struct({
  role: Line,
  name: Line,
  document: Schema.optional(Schema.String),
  address: Schema.optional(Schema.String),
  representative: Schema.optional(Schema.String),
});
export type Party = typeof Party.Type;

export const Clause = Schema.Struct({
  title: Line,
  paragraphs: Schema.Array(Line),
});
export type Clause = typeof Clause.Type;

export const Section = Schema.Struct({
  title: Schema.optional(Line),
  paragraphs: Schema.Array(Line),
});
export type Section = typeof Section.Type;

export const RosterEntry = Schema.Struct({
  name: Line,
  role: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
});
export type RosterEntry = typeof RosterEntry.Type;

export const Outcome = Schema.Struct({
  label: Line,
  detail: Schema.optional(Schema.String),
  value: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
});
export type Outcome = typeof Outcome.Type;

const Heading = Schema.Struct({
  title: Line,
  reference: Schema.optional(Line),
  summary: Schema.optional(Line),
  meta: Schema.optional(Schema.Array(DocumentMeta)),
});

const Closing = Schema.Struct({
  signatories: Signatories,
  place: Schema.optional(Line),
});

export const ProposalProps = Schema.Struct({
  ...Heading.fields,
  ...Closing.fields,
  addressee: Schema.optional(Line),
  opening: Schema.optional(Schema.Array(Line)),
  items: ProposalItemsProps,
  conditions: Schema.optional(Schema.Array(DocumentMeta)),
  closing: Schema.optional(Schema.Array(Line)),
});
export type ProposalProps = typeof ProposalProps.Type;

export const DeclarationProps = Schema.Struct({
  ...Heading.fields,
  ...Closing.fields,
  declarant: Schema.optional(Party),
  paragraphs: Schema.Array(Line).check(Schema.isMinLength(1)),
});
export type DeclarationProps = typeof DeclarationProps.Type;

export const ContractProps = Schema.Struct({
  ...Heading.fields,
  ...Closing.fields,
  parties: Schema.Array(Party).check(Schema.isMinLength(1)),
  preamble: Schema.optional(Schema.Array(Line)),
  clauses: Schema.Array(Clause).check(Schema.isMinLength(1)),
});
export type ContractProps = typeof ContractProps.Type;

export const MinutesProps = Schema.Struct({
  ...Heading.fields,
  ...Closing.fields,
  attendees: Schema.optional(Schema.Array(RosterEntry)),
  sections: Schema.Array(Section).check(Schema.isMinLength(1)),
  outcomes: Schema.optional(Schema.Array(Outcome)),
  closing: Schema.optional(Schema.Array(Line)),
});
export type MinutesProps = typeof MinutesProps.Type;

export type Lettered = { readonly letterhead: Omit<LetterheadProps, "signatories"> };

const label = {
  fontSize: 7.5,
  fontWeight: 600,
  letterSpacing: 0.6,
  color: "muted",
} satisfies Style;

const body = {
  fontSize: 10.5,
  lineHeight: 1.42,
  lang: "pt-BR",
  hyphens: "auto",
  textWrap: "pretty",
  widowsOrphans: true,
  color: "ink",
  textAlign: "justify",
} satisfies Style;

const upper = (value: string) => value.toLocaleUpperCase("pt-BR");

const ordinal = (index: number) => String(index + 1).padStart(2, "0");

const identity = (value: string | undefined) => {
  if (value === undefined || value === "") return undefined;
  const masked = maskDocument(value);
  return masked === undefined
    ? `Documento ${value}`
    : `${masked.includes("/") ? "CNPJ" : "CPF"} ${masked}`;
};

export const Prose = <M>(h: H<M>, paragraphs: ReadonlyArray<string>, style: Style = {}) =>
  h.view
    .style({ gap: 8, ...style })
    .children(...paragraphs.map((text) => h.text.style(body).children(text)));

export const SectionTitle = <M>(h: H<M>, title: string, index?: number) =>
  h.row
    .style({
      gap: 10,
      align: "baseline",
      keepWithNext: true,
      margin: [14, 0, 6, 0],
      padding: [0, 0, 5, 0],
      borderBottomWidth: 0.6,
      borderColor: "line",
    })
    .children(
      index === undefined
        ? undefined
        : h.text
            .style({
              fontSize: 9,
              fontWeight: 700,
              color: "accent",
              fontVariantNumeric: ["tabular-nums"],
              width: 18,
              shrink: 0,
            })
            .children(ordinal(index)),
      h.text
        .style({
          fontSize: 11.5,
          fontWeight: 700,
          color: "ink",
          lineHeight: 1.25,
          basis: 1,
          grow: 1,
          textAlign: "left",
        })
        .children(title),
    );

export const Parties = <M>(h: H<M>, parties: ReadonlyArray<Party>) =>
  h.view.style({ margin: [0, 0, 14, 0], keepTogether: parties.length <= 3 }).children(
    h.shape.style({ background: "ink", height: 0.8 }),
    ...parties.map((party) =>
      h.row
        .style({
          gap: 14,
          padding: [8, 0, 8, 0],
          borderBottomWidth: 0.5,
          borderColor: "line",
          keepTogether: true,
        })
        .children(
          h.text
            .style({ ...label, color: "accent", width: 92, shrink: 0, padding: [2, 0, 0, 0] })
            .children(upper(party.role)),
          h.view
            .style({ basis: 1, grow: 1, gap: 2 })
            .children(
              h.text
                .style({ fontSize: 10.5, fontWeight: 700, color: "ink", lineHeight: 1.3 })
                .children(party.name),
              ...[
                identity(party.document),
                party.address,
                party.representative === undefined
                  ? undefined
                  : `Representada por ${party.representative}`,
              ].flatMap((line) =>
                line === undefined || line === ""
                  ? []
                  : [
                      h.text
                        .style({ fontSize: 8.8, color: "muted", lineHeight: 1.4 })
                        .children(line),
                    ],
              ),
            ),
        ),
    ),
  );

export const Clauses = <M>(h: H<M>, clauses: ReadonlyArray<Clause>) =>
  h.view.children(
    ...clauses.map((clause, index) =>
      h.view
        .style({ margin: [0, 0, 6, 0] })
        .children(
          h.view
            .style({ keepTogether: true })
            .children(
              SectionTitle(h, clause.title, index),
              ...clause.paragraphs.slice(0, 1).map((text) => h.text.style(body).children(text)),
            ),
          clause.paragraphs.length < 2
            ? undefined
            : Prose(h, clause.paragraphs.slice(1), { margin: [8, 0, 0, 0] }),
        ),
    ),
  );

export const Facts = <M>(h: H<M>, facts: ReadonlyArray<DocumentMeta>, columns = 2) => {
  const rows = Array.from({ length: Math.ceil(facts.length / columns) }, (_, index) =>
    facts.slice(index * columns, index * columns + columns),
  );
  return h.view
    .style({ borderTopWidth: 0.6, borderColor: "line", margin: [4, 0, 14, 0], keepTogether: true })
    .children(
      ...rows.map((row) =>
        h.row.style({ borderBottomWidth: 0.6, borderColor: "line" }).children(
          ...Array.from({ length: columns }, (_, index) => {
            const fact = row[index];
            return h.view
              .style({
                basis: 1,
                grow: 1,
                padding: [6, 8, 6, index === 0 ? 0 : 8],
                ...(index === 0 ? {} : { borderLeftWidth: 0.6, borderColor: "line" }),
              })
              .children(
                fact === undefined ? undefined : h.text.style(label).children(upper(fact.label)),
                fact === undefined
                  ? undefined
                  : h.text.style({ fontSize: 9.5, color: "ink" }).children(fact.value),
              );
          }),
        ),
      ),
    );
};

const cell = (width: number | undefined, right = false): Style => ({
  ...(width === undefined ? { basis: 1, grow: 1 } : { width, shrink: 0 }),
  textAlign: right ? "right" : "left",
});

export const Roster = <M>(h: H<M>, entries: ReadonlyArray<RosterEntry>) =>
  h.table.style({ margin: [0, 0, 14, 0] }).children(
    h.thead(
      h.row
        .style({ gap: 10, padding: [0, 0, 5, 0], borderBottomWidth: 0.8, borderColor: "ink" })
        .children(
          h.text.style({ ...label, ...cell(undefined) }).children("PARTICIPANTE"),
          h.text.style({ ...label, ...cell(150) }).children("FUNÇÃO"),
          h.text.style({ ...label, ...cell(130) }).children("REPRESENTA"),
        ),
    ),
    ...entries.map((entry) =>
      h.row
        .style({
          gap: 10,
          padding: [5, 0, 5, 0],
          borderBottomWidth: 0.5,
          borderColor: "line",
          keepTogether: true,
        })
        .children(
          h.text
            .style({ fontSize: 9.3, fontWeight: 600, color: "ink", ...cell(undefined) })
            .children(entry.name),
          h.text.style({ fontSize: 9, color: "ink", ...cell(150) }).children(entry.role ?? ""),
          h.text.style({ fontSize: 9, color: "muted", ...cell(130) }).children(entry.detail ?? ""),
        ),
    ),
  );

export const Outcomes = <M>(h: H<M>, outcomes: ReadonlyArray<Outcome>) => {
  const value = outcomes.some((row) => row.value?.trim());
  const status = outcomes.some((row) => row.status?.trim());
  return h.table.style({ margin: [0, 0, 14, 0] }).children(
    h.thead(
      h.row
        .style({ gap: 10, padding: [0, 0, 5, 0], borderBottomWidth: 0.8, borderColor: "ink" })
        .children(
          h.text.style({ ...label, ...cell(26) }).children("Nº"),
          h.text.style({ ...label, ...cell(undefined) }).children("ITEM"),
          value ? h.text.style({ ...label, ...cell(92, true) }).children("VALOR") : undefined,
          status ? h.text.style({ ...label, ...cell(96, true) }).children("RESULTADO") : undefined,
        ),
    ),
    ...outcomes.map((outcome, index) =>
      h.row
        .style({
          gap: 10,
          padding: [5, 0, 5, 0],
          borderBottomWidth: 0.5,
          borderColor: "line",
          keepTogether: true,
        })
        .children(
          h.text
            .style({
              fontSize: 9,
              color: "muted",
              fontVariantNumeric: ["tabular-nums"],
              ...cell(26),
            })
            .children(ordinal(index)),
          h.view
            .style(cell(undefined))
            .children(
              h.text
                .style({ fontSize: 9.3, color: "ink", fontWeight: 600 })
                .children(outcome.label),
              outcome.detail === undefined || outcome.detail === ""
                ? undefined
                : h.text
                    .style({ fontSize: 8.3, color: "muted", lineHeight: 1.38 })
                    .children(outcome.detail),
            ),
          value
            ? h.text
                .style({
                  fontSize: 9,
                  color: "ink",
                  fontVariantNumeric: ["tabular-nums"],
                  ...cell(92, true),
                })
                .children(outcome.value ?? "")
            : undefined,
          status
            ? h.text
                .style({ fontSize: 8.6, fontWeight: 700, color: "accent", ...cell(96, true) })
                .children(outcome.status ?? "")
            : undefined,
        ),
    ),
  );
};

const head = <M>(h: H<M>, props: typeof Heading.Type) =>
  DocumentHeader(h, {
    title: props.title,
    ...(props.reference === undefined ? {} : { reference: props.reference }),
    ...(props.summary === undefined ? {} : { summary: props.summary }),
    ...(props.meta === undefined ? {} : { meta: props.meta }),
  });

const close = <M>(h: H<M>, props: Lettered & typeof Closing.Type) =>
  SignaturePanel(h, {
    signatories: props.signatories,
    preview: props.letterhead.preview,
    ...(props.place === undefined ? {} : { place: props.place }),
  });

const frame = <M>(h: H<M>, props: Lettered & typeof Closing.Type) =>
  Letterhead(h, { ...props.letterhead, signatories: props.signatories });

export const Proposal = <M>(h: H<M>, props: ProposalProps & Lettered) =>
  frame(h, props).children(
    head(h, props),
    props.addressee === undefined
      ? undefined
      : h.text
          .style({ fontSize: 10.2, fontWeight: 700, color: "ink", margin: [0, 0, 8, 0] })
          .children(props.addressee),
    props.opening === undefined ? undefined : Prose(h, props.opening, { margin: [0, 0, 16, 0] }),
    ProposalItems(h, props.items),
    props.conditions === undefined || props.conditions.length === 0
      ? undefined
      : h.view.children(SectionTitle(h, "Condições comerciais"), Facts(h, props.conditions)),
    props.closing === undefined ? undefined : Prose(h, props.closing),
    close(h, props),
  );

export const Declaration = <M>(h: H<M>, props: DeclarationProps & Lettered) =>
  frame(h, props).children(
    head(h, props),
    props.declarant === undefined ? undefined : Parties(h, [props.declarant]),
    Prose(h, props.paragraphs, { gap: 10 }),
    close(h, props),
  );

export const Contract = <M>(h: H<M>, props: ContractProps & Lettered) =>
  frame(h, props).children(
    head(h, props),
    Parties(h, props.parties),
    props.preamble === undefined ? undefined : Prose(h, props.preamble),
    Clauses(h, props.clauses),
    h.text
      .style({ ...body, margin: [14, 0, 0, 0], keepWithNext: true })
      .children(
        "E, por estarem justas e contratadas, as partes assinam digitalmente o presente instrumento, rubricando as demais páginas.",
      ),
    close(h, props),
  );

export const Minutes = <M>(h: H<M>, props: MinutesProps & Lettered) =>
  frame(h, props).children(
    head(h, props),
    props.attendees === undefined || props.attendees.length === 0
      ? undefined
      : h.view.children(SectionTitle(h, "Participantes"), Roster(h, props.attendees)),
    ...props.sections.map((section, index) =>
      h.view.children(
        h.view
          .style({ keepTogether: true })
          .children(
            section.title === undefined ? undefined : SectionTitle(h, section.title, index),
            ...section.paragraphs.slice(0, 1).map((text) => h.text.style(body).children(text)),
          ),
        section.paragraphs.length < 2
          ? undefined
          : Prose(h, section.paragraphs.slice(1), { margin: [8, 0, 0, 0] }),
      ),
    ),
    props.outcomes === undefined || props.outcomes.length === 0
      ? undefined
      : h.view.children(SectionTitle(h, "Resultado por item"), Outcomes(h, props.outcomes)),
    props.closing === undefined ? undefined : Prose(h, props.closing, { margin: [6, 0, 0, 0] }),
    close(h, props),
  );
