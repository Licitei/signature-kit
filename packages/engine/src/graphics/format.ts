import { Match, Schema } from "effect";

export const NumberFormatSchema = Schema.Struct({
  style: Schema.optional(Schema.Literals(["number", "currency", "percent", "compact"])),
  currency: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))),
  fractionDigits: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
  locale: Schema.optional(Schema.NonEmptyString),
  suffix: Schema.optional(Schema.String),
});
export type NumberFormat = typeof NumberFormatSchema.Type;

const base = (format: NumberFormat, compact: boolean): Intl.NumberFormatOptions => {
  const digits = format.fractionDigits;
  const fraction =
    digits === undefined ? {} : { minimumFractionDigits: digits, maximumFractionDigits: digits };
  const notation: Intl.NumberFormatOptions = compact
    ? { notation: "compact", maximumFractionDigits: digits ?? 1 }
    : fraction;
  return Match.value(format.style ?? "number").pipe(
    Match.when("currency", (): Intl.NumberFormatOptions => ({
      style: "currency",
      currency: format.currency ?? "BRL",
      ...(compact
        ? notation
        : { minimumFractionDigits: digits ?? 2, maximumFractionDigits: digits ?? 2 }),
    })),
    Match.when("percent", (): Intl.NumberFormatOptions => ({
      style: "percent",
      maximumFractionDigits: digits ?? 1,
    })),
    Match.when("compact", (): Intl.NumberFormatOptions => ({
      notation: "compact",
      maximumFractionDigits: digits ?? 1,
    })),
    Match.when("number", (): Intl.NumberFormatOptions => notation),
    Match.exhaustive,
  );
};

export const numberFormatter = (
  format: NumberFormat = {},
  compact = false,
): ((value: number) => string) => {
  const intl = new Intl.NumberFormat(format.locale ?? "pt-BR", base(format, compact));
  const suffix = format.suffix ?? "";
  return (value) => `${intl.format(value)}${suffix}`.replace(/ /g, " ");
};

export const formatNumber = (value: number, format: NumberFormat = {}): string =>
  numberFormatter(format)(value);

export const axisFormatter = (
  format: NumberFormat,
  extent: number,
  step: number,
): ((value: number) => string) => {
  if ((format.style ?? "number") === "percent") {
    const digits = Math.max(0, Math.min(2, -Math.floor(Math.log10(step * 100 || 1))));
    return numberFormatter({ ...format, fractionDigits: format.fractionDigits ?? digits });
  }
  const compact = Math.abs(extent) >= 10000;
  const digits = compact ? undefined : Math.max(0, Math.min(3, -Math.floor(Math.log10(step || 1))));
  return numberFormatter({ ...format, fractionDigits: format.fractionDigits ?? digits }, compact);
};

const months = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

export const IsoDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

export const dateValue = (value: string): number => {
  const [year = 1970, month = 1, day = 1] = value.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
};

export const formatDate = (value: string): string => {
  const date = new Date(dateValue(value));
  return `${String(date.getUTCDate()).padStart(2, "0")}/${String(date.getUTCMonth() + 1).padStart(2, "0")}/${date.getUTCFullYear()}`;
};

export type TimeUnit = "day" | "month" | "year";

export const timeLabel = (time: number, unit: TimeUnit, first: boolean): string => {
  const date = new Date(time);
  const month = months[date.getUTCMonth()] ?? "";
  const year = String(date.getUTCFullYear());
  return Match.value(unit).pipe(
    Match.when("year", () => year),
    Match.when("month", () => (first || date.getUTCMonth() === 0 ? `${month} ${year}` : month)),
    Match.when("day", () =>
      first || date.getUTCDate() === 1
        ? `${date.getUTCDate()} ${month}`
        : String(date.getUTCDate()),
    ),
    Match.exhaustive,
  );
};
