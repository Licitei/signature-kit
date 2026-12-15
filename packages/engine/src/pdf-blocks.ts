import { BigDecimal, Schema } from "effect";
import { SignatureBlock as SignatureBlockNode } from "./compose-dsl.js";
import type { SignatureBlockProps } from "./compose-dsl.js";
import type { Style } from "./compose.js";
import { BrandLogo, fitLogo } from "./letterheads.js";
import type { H } from "./pdf-ui.js";

export const DocumentMeta = Schema.Struct({
  label: Schema.NonEmptyString,
  value: Schema.String,
});
export type DocumentMeta = typeof DocumentMeta.Type;

export const DocumentHeaderProps = Schema.Struct({
  title: Schema.NonEmptyString,
  reference: Schema.optional(Schema.NonEmptyString),
  summary: Schema.optional(Schema.NonEmptyString),
  issuer: Schema.optional(
    Schema.Struct({
      name: Schema.NonEmptyString,
      logo: Schema.optional(BrandLogo),
      details: Schema.optional(Schema.Array(Schema.NonEmptyString)),
    }),
  ),
  meta: Schema.optional(Schema.Array(DocumentMeta)),
});
export type DocumentHeaderProps = typeof DocumentHeaderProps.Type;

export { SignatureBlockProps } from "./compose-dsl.js";

export const ProposalItem = Schema.Struct({
  code: Schema.optional(Schema.String),
  description: Schema.NonEmptyString,
  detail: Schema.optional(Schema.String),
  unit: Schema.optional(Schema.String),
  quantity: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  unitPrice: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type ProposalItem = typeof ProposalItem.Type;

export const ProposalItemsProps = Schema.Struct({
  items: Schema.Array(ProposalItem),
  unitPriceDigits: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 }))),
  locale: Schema.optional(Schema.NonEmptyString),
  currency: Schema.optional(Schema.NonEmptyString),
  discount: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  totalNote: Schema.optional(Schema.NonEmptyString),
  labels: Schema.optional(
    Schema.Struct({
      code: Schema.optional(Schema.String),
      description: Schema.optional(Schema.String),
      unit: Schema.optional(Schema.String),
      quantity: Schema.optional(Schema.String),
      unitPrice: Schema.optional(Schema.String),
      total: Schema.optional(Schema.String),
      subtotal: Schema.optional(Schema.String),
      discount: Schema.optional(Schema.String),
      grandTotal: Schema.optional(Schema.String),
    }),
  ),
});
export type ProposalItemsProps = typeof ProposalItemsProps.Type;

export const CatalogEntry = Schema.Struct({
  title: Schema.NonEmptyString,
  description: Schema.optional(Schema.String),
  caption: Schema.optional(Schema.String),
  image: Schema.optional(Schema.Uint8Array),
});
export type CatalogEntry = typeof CatalogEntry.Type;

export const CatalogGridProps = Schema.Struct({
  entries: Schema.Array(CatalogEntry),
  columns: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 }))),
  imageHeight: Schema.optional(
    Schema.Finite.check(Schema.isBetween({ minimum: 24, maximum: 400 })),
  ),
});
export type CatalogGridProps = typeof CatalogGridProps.Type;

const QUANTITY_DIGITS = 6;

const roundTo = (amount: BigDecimal.BigDecimal, scale: number) =>
  BigDecimal.scale(BigDecimal.round(amount, { scale, mode: "half-from-zero" }), scale);

const currencyDigits = (locale: string, currency: string) =>
  new Intl.NumberFormat(locale, { style: "currency", currency }).resolvedOptions()
    .maximumFractionDigits ?? 2;

const proposalQuantity = (quantity: number) =>
  BigDecimal.toNumberUnsafe(roundTo(BigDecimal.fromNumberUnsafe(quantity), QUANTITY_DIGITS));

const lineAmounts = (
  { quantity, unitPrice }: ProposalItem,
  digits: number,
  unitPriceDigits = digits,
) => {
  const unit = roundTo(BigDecimal.fromNumberUnsafe(unitPrice), unitPriceDigits);
  const total = roundTo(
    BigDecimal.multiply(unit, roundTo(BigDecimal.fromNumberUnsafe(quantity), QUANTITY_DIGITS)),
    digits,
  ).value;
  return { unit: BigDecimal.toNumberUnsafe(unit), total };
};

export const proposalTotals = ({
  items,
  discount = 0,
  unitPriceDigits,
  locale = "pt-BR",
  currency = "BRL",
}: Pick<ProposalItemsProps, "items" | "unitPriceDigits" | "discount" | "locale" | "currency">) => {
  const digits = currencyDigits(locale, currency);
  const scale = 10 ** digits;
  const subtotal = items.reduce(
    (sum, item) => sum + lineAmounts(item, digits, unitPriceDigits).total,
    0n,
  );
  const requested = roundTo(BigDecimal.fromNumberUnsafe(discount), digits).value;
  const off = requested > subtotal ? subtotal : requested;
  return {
    subtotal: Number(subtotal) / scale,
    discount: Number(off) / scale,
    total: Number(subtotal - off) / scale,
  };
};

const caption = {
  fontSize: 7.5,
  fontWeight: 600,
  letterSpacing: 0.5,
  color: "muted",
} satisfies Style;

export const DocumentHeader = <M>(h: H<M>, props: DocumentHeaderProps) => {
  const { issuer, meta = [] } = props;
  const pairs = Array.from({ length: Math.ceil(meta.length / 2) }, (_, index) =>
    meta.slice(index * 2, index * 2 + 2),
  );
  return h.view.style({ gap: 10, margin: [0, 0, 22, 0] }).children(
    issuer === undefined
      ? undefined
      : h.row
          .style({ gap: 14, align: "center", margin: [0, 0, 6, 0] })
          .children(
            issuer.logo === undefined
              ? undefined
              : h.image
                  .src(issuer.logo.bytes)
                  .style({ ...fitLogo(issuer.logo, 120, 40), shrink: 0 }),
            h.view
              .style({ basis: 1, grow: 1, gap: 1 })
              .children(
                h.text.style({ fontSize: 11, fontWeight: 700, color: "ink" }).children(issuer.name),
                ...(issuer.details ?? []).map((line) =>
                  h.text.style({ fontSize: 8, color: "muted" }).children(line),
                ),
              ),
          ),
    props.reference === undefined
      ? undefined
      : h.text.style({ ...caption, color: "accent" }).children(props.reference),
    h.text
      .style({ fontSize: 20, fontWeight: 700, lineHeight: 1.15, color: "ink", keepWithNext: true })
      .children(props.title),
    props.summary === undefined
      ? undefined
      : h.text.style({ color: "muted", lineHeight: 1.5 }).children(props.summary),
    pairs.length === 0
      ? undefined
      : h.view.style({ borderTopWidth: 0.6, borderColor: "line", margin: [4, 0, 0, 0] }).children(
          ...pairs.map((pair) =>
            h.row
              .style({ borderBottomWidth: 0.6, borderColor: "line", keepTogether: true })
              .children(
                ...pair.map(({ label, value }, index) =>
                  h.view
                    .style({
                      basis: 1,
                      grow: 1,
                      padding: [6, 8, 6, index === 0 ? 0 : 8],
                      ...(index === 0 ? {} : { borderLeftWidth: 0.6, borderColor: "line" }),
                    })
                    .children(
                      h.text.style(caption).children(label),
                      h.text.style({ fontSize: 9.5, color: "ink" }).children(value),
                    ),
                ),
                pair.length === 1 ? h.view.style({ basis: 1, grow: 1 }) : undefined,
              ),
          ),
        ),
  );
};

export const SignatureBlock = <M>(h: H<M>, props: SignatureBlockProps) =>
  h.fragment.nodes([SignatureBlockNode(props)]);

const FRAGMENT_LENGTH = 480;

export const descriptionFragments = (text: string): ReadonlyArray<string> =>
  text
    .split(/(\s+)/u)
    .flatMap((token) =>
      Array.from({ length: Math.max(1, Math.ceil(token.length / FRAGMENT_LENGTH)) }, (_, index) =>
        token.slice(index * FRAGMENT_LENGTH, (index + 1) * FRAGMENT_LENGTH),
      ),
    )
    .reduce<Array<string>>((parts, token) => {
      const current = parts.at(-1);
      if (current === undefined || current.length + token.length > FRAGMENT_LENGTH)
        parts.push(token.trimStart());
      else parts[parts.length - 1] = current + token;
      return parts;
    }, [])
    .map((part) => part.trimEnd())
    .filter((part, index, parts) => part !== "" || parts.length === 1);

export const ProposalItems = <M>(h: H<M>, props: ProposalItemsProps) => {
  const money = new Intl.NumberFormat(props.locale ?? "pt-BR", {
    style: "currency",
    currency: props.currency ?? "BRL",
  });
  const unitMoney =
    props.unitPriceDigits === undefined
      ? money
      : new Intl.NumberFormat(props.locale ?? "pt-BR", {
          style: "currency",
          currency: props.currency ?? "BRL",
          minimumFractionDigits: props.unitPriceDigits,
          maximumFractionDigits: props.unitPriceDigits,
        });
  const amount = new Intl.NumberFormat(props.locale ?? "pt-BR", {
    maximumFractionDigits: QUANTITY_DIGITS,
  });
  const digits = currencyDigits(props.locale ?? "pt-BR", props.currency ?? "BRL");
  const scale = 10 ** digits;
  const labels = props.labels ?? {};
  const totals = proposalTotals(props);
  const cell = (width: number | undefined, right: boolean): Style => ({
    ...(width === undefined ? { basis: 1, grow: 1 } : { width, shrink: 0 }),
    ...(right ? { fontVariantNumeric: ["tabular-nums"] } : {}),
    textAlign: right ? "right" : "left",
  });
  const columns = [
    { width: 34, right: false },
    { width: undefined, right: false },
    { width: 34, right: false },
    { width: 44, right: true },
    { width: 74, right: true },
    { width: 80, right: true },
  ];
  const head = [
    labels.code ?? "Item",
    labels.description ?? "Descrição",
    labels.unit ?? "Un.",
    labels.quantity ?? "Qtd.",
    labels.unitPrice ?? "Unitário",
    labels.total ?? "Total",
  ];
  const sum = (label: string, value: number, strong: boolean) =>
    h.row.style({ gap: 8, padding: [4, 0, 4, 0] }).children(
      h.text
        .style({
          basis: 1,
          grow: 1,
          textAlign: "right",
          fontSize: 9,
          color: strong ? "ink" : "muted",
          fontWeight: strong ? 700 : 400,
        })
        .children(label),
      h.text
        .style({
          width: 100,
          fontVariantNumeric: ["tabular-nums"],
          shrink: 0,
          textAlign: "right",
          fontSize: strong ? 10.5 : 9,
          fontWeight: strong ? 700 : 400,
          color: "ink",
        })
        .children(money.format(value)),
    );
  const summary = h.view
    .style({ keepTogether: true, margin: [6, 0, 0, 0] })
    .children(
      totals.discount > 0 ? sum(labels.subtotal ?? "Subtotal", totals.subtotal, false) : undefined,
      totals.discount > 0 ? sum(labels.discount ?? "Desconto", -totals.discount, false) : undefined,
      h.view
        .style({ borderTopWidth: 0.8, borderColor: "ink", margin: [2, 0, 0, 0] })
        .children(sum(labels.grandTotal ?? "Valor global", totals.total, true)),
      props.totalNote === undefined
        ? undefined
        : h.text
            .style({ fontSize: 8.5, color: "muted", textAlign: "right", fontStyle: "italic" })
            .children(props.totalNote),
    );
  return h.view.style({ margin: [0, 0, 16, 0] }).children(
    h.table.children(
      h.thead(
        h.row
          .style({ gap: 8, padding: [0, 0, 5, 0], borderBottomWidth: 0.8, borderColor: "ink" })
          .children(
            ...head.map((label, index) =>
              h.text
                .style({
                  ...caption,
                  ...cell(columns[index]?.width, columns[index]?.right ?? false),
                })
                .children(label),
            ),
          ),
      ),
      ...props.items.flatMap((item, row) => {
        const { unit, total } = lineAmounts(item, digits, props.unitPriceDigits);
        const parts = descriptionFragments(item.description);
        return parts.map((part, index) => {
          const last = index === parts.length - 1;
          const entry = h.row
            .style({
              gap: 8,
              padding: [index === 0 ? 5 : 0, 0, last ? 5 : 0, 0],
              ...(last ? { borderBottomWidth: 0.5, borderColor: "line" } : {}),
              keepTogether: true,
            })
            .children(
              h.text
                .style({ fontSize: 9, ...cell(34, false) })
                .children(index === 0 ? (item.code ?? String(row + 1)) : ""),
              h.view
                .style(cell(undefined, false))
                .children(
                  h.text.style({ fontSize: 9, color: "ink" }).children(part),
                  !last || item.detail === undefined || item.detail.length === 0
                    ? undefined
                    : h.text
                        .style({ fontSize: 8, color: "muted", lineHeight: 1.35 })
                        .children(item.detail),
                ),
              h.text
                .style({ fontSize: 9, ...cell(34, false) })
                .children(last ? (item.unit ?? "") : ""),
              h.text
                .style({ fontSize: 9, ...cell(44, true) })
                .children(last ? amount.format(proposalQuantity(item.quantity)) : ""),
              h.text
                .style({ fontSize: 9, ...cell(74, true) })
                .children(last ? unitMoney.format(unit) : ""),
              h.text
                .style({ fontSize: 9, fontWeight: 600, ...cell(80, true) })
                .children(last ? money.format(Number(total) / scale) : ""),
            );
          return last && row === props.items.length - 1
            ? h.view.style({ keepTogether: true }).children(entry, summary)
            : entry;
        });
      }),
    ),
    props.items.length === 0 ? summary : undefined,
  );
};

export const CatalogGrid = <M>(h: H<M>, props: CatalogGridProps) => {
  const columns = props.columns ?? 3;
  const imageHeight = props.imageHeight ?? 120;
  const rows = Array.from({ length: Math.ceil(props.entries.length / columns) }, (_, index) =>
    props.entries.slice(index * columns, index * columns + columns),
  );
  return h.view.style({ gap: 14 }).children(
    ...rows.map((row) =>
      h.row.style({ gap: 14, keepTogether: true, align: "stretch" }).children(
        ...row.map((entry) =>
          h.view
            .style({
              basis: 1,
              grow: 1,
              gap: 4,
              borderWidth: 0.6,
              borderColor: "line",
              borderRadius: 3,
              padding: 8,
            })
            .children(
              h.view.style({ height: imageHeight, background: "paper", padding: 4 }).children(
                entry.image === undefined
                  ? undefined
                  : h.image
                      .src(entry.image)
                      .fit("contain")
                      .style({ width: "100%", height: imageHeight - 8 }),
              ),
              h.text
                .style({ fontSize: 9.5, fontWeight: 600, color: "ink", margin: [4, 0, 0, 0] })
                .children(entry.title),
              entry.description === undefined
                ? undefined
                : h.text
                    .style({ fontSize: 8, color: "muted", lineHeight: 1.4 })
                    .children(entry.description),
              entry.caption === undefined
                ? undefined
                : h.text
                    .style({ fontSize: 8.5, fontWeight: 600, color: "accent" })
                    .children(entry.caption),
            ),
        ),
        ...Array.from({ length: columns - row.length }, () => h.view.style({ basis: 1, grow: 1 })),
      ),
    ),
  );
};
