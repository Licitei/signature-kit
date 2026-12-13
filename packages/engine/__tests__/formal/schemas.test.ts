import { describe, expect, it } from "@effect/vitest";
import { Arbitrary, Effect, Result, Schema } from "effect";
import { PlacementContext, PlacementPage } from "../../src/placement.js";
import {
  BatchConfigSchema,
  MAX_SPANS,
  PROTOCOL_VERSION,
  PdfSignatureBadgeContentSchema,
  PdfSignatureBadgeSchema,
  SigningRpcs,
  TelemetryBatch,
} from "../../src/rpc-signing.js";
import { formatBadgeDocumentId, formatBadgeSigningTime } from "../../src/signature-badge.js";

const accepts = <S extends Schema.Decoder<unknown>>(schema: S, input: unknown) =>
  Schema.decodeUnknownEffect(schema)(input).pipe(Effect.result, Effect.map(Result.isSuccess));

const roundTrips = Effect.fn(function* <S extends Schema.Codec<unknown, unknown>>(
  schema: S,
  input: unknown,
) {
  const decoded = yield* Schema.decodeUnknownEffect(schema)(input);
  const encoded = yield* Schema.encodeEffect(schema)(decoded);
  const again = yield* Schema.decodeUnknownEffect(schema)(encoded);
  return { decoded, encoded, again };
});

const digit = (char: string | undefined) =>
  char !== undefined && char.length === 1 && char >= "0" && char <= "9";

const documentTemplates = ["###########", "###.###.###-##", "XXXXXXXXXXXX##", "XX.XXX.XXX/XXXX-##"];
const documentSpec = (value: string) =>
  documentTemplates.some(
    (template) =>
      value.length === template.length &&
      Array.from(template).every((slot, index) =>
        slot === "X"
          ? /^[A-Z0-9]$/.test(value[index] ?? "")
          : slot === "#"
            ? digit(value[index])
            : value[index] === slot,
      ),
  );

const cpfCheck = (base: ReadonlyArray<number>) => {
  const step = (digits: ReadonlyArray<number>) => {
    const sum = digits.reduce(
      (total, value, index) => total + value * (digits.length + 1 - index),
      0,
    );
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  const first = step(base);
  return [...base, first, step([...base, first])];
};

const cnpjCheck = (base: ReadonlyArray<number>) => {
  const step = (digits: ReadonlyArray<number>) => {
    const weights =
      digits.length === 12
        ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
        : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const rest =
      digits.reduce((total, value, index) => total + value * (weights[index] ?? 0), 0) % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  const first = step(base);
  return [...base, first, step([...base, first])];
};

const fill = (template: string, digits: ReadonlyArray<number>) => {
  let next = 0;
  return Array.from(template, (slot) => (slot === "#" ? String(digits[next++] ?? 0) : slot)).join(
    "",
  );
};

const alphabet = ["A", "0", "7", ".", "/", "-", " ", "a", "\n", "٣", "０", "😀"];

const documentBoundary = () => {
  const cpf = cpfCheck([5, 2, 9, 9, 8, 2, 2, 4, 7]);
  const cnpj = cnpjCheck([1, 1, 4, 4, 4, 7, 7, 7, 0, 0, 0, 1]);
  const seeds = [
    "12.ABC.345/01DE-35",
    "12ABC34501DE35",
    fill("###########", cpf),
    fill("###.###.###-##", cpf),
    fill("###.###.###-##", [
      ...cpf.slice(0, 9),
      (cpf[9] ?? 0) + 1 === 10 ? 0 : (cpf[9] ?? 0) + 1,
      cpf[10] ?? 0,
    ]),
    fill("##############", cnpj),
    fill("##.###.###/####-##", cnpj),
    fill("##.###.###/####-##", [...cnpj.slice(0, 12), 9, 9]),
  ];
  const edits = seeds.flatMap((seed) =>
    Array.from({ length: seed.length + 1 }, (_, index) => [
      seed.slice(0, index) + seed.slice(index + 1),
      ...alphabet.flatMap((char) => [
        seed.slice(0, index) + char + seed.slice(index + 1),
        seed.slice(0, index) + char + seed.slice(index),
      ]),
    ]).flat(),
  );
  return [...new Set([...seeds, ...edits, "", "\n", fill("###########", cpf) + "\n"])];
};

const maskedSpec = (value: string) => {
  const digits = Array.from(value)
    .filter((char) => digit(char) || /^[A-Z]$/.test(char))
    .join("");
  return digits.length === 11
    ? `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`
    : `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12, 14)}`;
};

const RandomText = Arbitrary.map(
  Arbitrary.array(Arbitrary.schema(Schema.Literals(alphabet)), { maxLength: 20 }),
  (chars) => chars.join(""),
);

describe("boundary Schemas accept exactly their specification", () => {
  it.effect(
    "masked CPF/CNPJ documentId: exhaustive one-edit neighbourhood of valid and invalid ids",
    () =>
      Effect.gen(function* () {
        const inputs = documentBoundary();
        expect(inputs.length).toBeGreaterThan(1500);
        for (const documentId of inputs) {
          const accepted = yield* accepts(PdfSignatureBadgeContentSchema, { documentId });
          expect(accepted, JSON.stringify(documentId)).toBe(documentSpec(documentId));
          if (!accepted) continue;
          const { encoded, again } = yield* roundTrips(PdfSignatureBadgeContentSchema, {
            documentId,
          });
          expect(encoded).toEqual({ documentId });
          expect(again).toEqual({ documentId });
          expect(formatBadgeDocumentId(documentId)).toBe(maskedSpec(documentId));
        }
        const random = yield* Arbitrary.checkEffect(
          RandomText,
          (documentId) =>
            accepts(PdfSignatureBadgeContentSchema, { documentId }).pipe(
              Effect.map((accepted) => accepted === documentSpec(documentId)),
            ),
          { runs: 3000, seed: 1208 },
        );
        expect(Arbitrary.formatCheckFailure(random)).toBeUndefined();
      }),
  );

  it.effect(
    "badge signingTime accepts exactly the valid instants from 1950-01-01 to 9999-12-31T23:59:59.999Z",
    () =>
      Effect.gen(function* () {
        const minimum = new Date("1950-01-01T00:00:00.000Z").getTime();
        const maximum = new Date("9999-12-31T23:59:59.999Z").getTime();
        const spec = (value: Date) =>
          !Number.isNaN(value.getTime()) &&
          value.getTime() >= minimum &&
          value.getTime() <= maximum;
        const leapDays = [1952, 2000, 2024, 2400, 9996].map(
          (year) => new Date(`${year}-02-29T12:00:00.000Z`),
        );
        const boundary = [
          ...[-1, 0, 1].flatMap((delta) => [new Date(minimum + delta), new Date(maximum + delta)]),
          new Date("+010000-01-01T00:00:00.000Z"),
          new Date("1949-12-31T23:59:59.999Z"),
          new Date(Number.NaN),
          new Date(8.64e15),
          new Date(-8.64e15),
          ...leapDays,
        ];
        const Instant = Arbitrary.map(
          Arbitrary.schema(
            Schema.Int.check(Schema.isBetween({ minimum: -8.64e15, maximum: 8.64e15 })),
          ),
          (time) => new Date(time),
        );
        const randoms = yield* Arbitrary.sampleEffect(Instant, { count: 2000, seed: 1950 });
        const near = yield* Arbitrary.sampleEffect(
          Arbitrary.map(
            Arbitrary.schema(
              Schema.Int.check(Schema.isBetween({ minimum: -86_400_000, maximum: 86_400_000 })),
            ),
            (offset) => [new Date(minimum + offset), new Date(maximum + offset)],
          ),
          { count: 500, seed: 9999 },
        );
        for (const signingTime of [...boundary, ...randoms, ...near.flat()]) {
          const accepted = yield* accepts(PdfSignatureBadgeContentSchema, { signingTime });
          expect(accepted, String(signingTime.getTime())).toBe(spec(signingTime));
          if (!accepted) continue;
          const { again } = yield* roundTrips(PdfSignatureBadgeContentSchema, { signingTime });
          expect(again.signingTime?.getTime()).toBe(signingTime.getTime());
          const text = formatBadgeSigningTime(signingTime);
          const parts = /^(\d{2})\/(\d{2})\/(\d{4}), (\d{2}):(\d{2})$/u.exec(text);
          expect(parts, text).not.toBeNull();
          expect(text).toBe(
            signingTime.toLocaleString("pt-BR", {
              timeZone: "America/Sao_Paulo",
              dateStyle: "short",
              timeStyle: "short",
            }),
          );
        }
        for (const day of leapDays) expect(formatBadgeSigningTime(day).slice(0, 5)).toBe("29/02");
      }),
  );

  it.effect(
    "batch budgets and limits accept exactly positive safe integers inside their bounds",
    () =>
      Effect.gen(function* () {
        const values = [
          Number.NaN,
          Number.NEGATIVE_INFINITY,
          -1,
          -0,
          0,
          0.5,
          1,
          2,
          63,
          64,
          65,
          1.5,
          2 ** 53 - 1,
          2 ** 53,
          Number.POSITIVE_INFINITY,
        ];
        const positive = (value: number) => Number.isSafeInteger(value) && value >= 1;
        for (const concurrency of values)
          for (const queueCapacity of values) {
            const config = {
              concurrency,
              queueCapacity,
              byteBudget: queueCapacity,
              eventCapacity: concurrency,
            };
            expect(yield* accepts(BatchConfigSchema, config), JSON.stringify(config)).toBe(
              positive(concurrency) && concurrency <= 64 && positive(queueCapacity),
            );
          }
        for (const length of [0, 1, 256 * 1024, 256 * 1024 + 1])
          expect(
            yield* accepts(PdfSignatureBadgeSchema, {
              kind: "badge",
              logo: new Uint8Array(length),
            }),
            `logo ${length}`,
          ).toBe(length >= 1 && length <= 256 * 1024);
        for (const signerName of [
          "",
          " ",
          "a",
          "a".repeat(256),
          "a".repeat(257),
          "😀".repeat(128),
          "😀".repeat(129),
        ])
          expect(
            yield* accepts(PdfSignatureBadgeContentSchema, { signerName }),
            `signerName length ${signerName.length}`,
          ).toBe(signerName.length >= 1 && signerName.length <= 256);
        const span = {
          name: "local.hello",
          traceId: "0".repeat(32),
          spanId: "0".repeat(16),
          kind: "internal",
          startTime: "1",
          endTime: "2",
          outcome: "success",
          attributes: [],
          droppedAttributes: 0,
        };
        for (const count of [MAX_SPANS, MAX_SPANS + 1])
          expect(
            yield* accepts(TelemetryBatch, {
              spans: Array.from({ length: count }, () => span),
              bytes: 0,
              droppedSpans: 0,
              droppedAttributes: 0,
            }),
            `${count} spans`,
          ).toBe(count <= MAX_SPANS);
      }),
  );

  it.effect(
    "the Hello handshake accepts exactly positive safe integer versions, PROTOCOL_VERSION included",
    () =>
      Effect.gen(function* () {
        const hello = SigningRpcs.requests.get("Hello");
        expect(hello).toBeDefined();
        if (hello === undefined) return;
        for (const version of [
          PROTOCOL_VERSION,
          PROTOCOL_VERSION + 1,
          1,
          0,
          -1,
          1.5,
          2 ** 53,
          Number.NaN,
        ])
          expect(yield* accepts(hello.payloadSchema, { version }), String(version)).toBe(
            Number.isSafeInteger(version) && version >= 1,
          );
      }),
  );

  it.effect(
    "PlacementContext: encode ∘ decode is the identity and pages reject non-finite or fractional geometry",
    () =>
      Effect.gen(function* () {
        const samples = yield* Arbitrary.sampleEffect(Arbitrary.schema(PlacementContext), {
          count: 300,
          seed: 7,
        });
        for (const context of samples) {
          const { encoded, again } = yield* roundTrips(PlacementContext, context);
          expect(encoded).toEqual(context);
          expect(again).toEqual(context);
        }
        const page = {
          pageIndex: 0,
          mediaBox: [0, 0, 612, 792],
          cropBox: [0, 0, 612, 792],
          rotate: 0,
        };
        const finite = (value: number) => Number.isFinite(value);
        for (const value of [0, -0, 1.5, -1, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY]) {
          expect(
            yield* accepts(PlacementPage, { ...page, pageIndex: value }),
            `pageIndex ${value}`,
          ).toBe(Number.isSafeInteger(value) && value >= 0);
          expect(yield* accepts(PlacementPage, { ...page, rotate: value }), `rotate ${value}`).toBe(
            Number.isSafeInteger(value),
          );
          expect(
            yield* accepts(PlacementPage, { ...page, userUnit: value }),
            `userUnit ${value}`,
          ).toBe(finite(value) && value > 0);
          expect(
            yield* accepts(PlacementPage, { ...page, cropBox: [value, 0, 1, 1] }),
            `cropBox ${value}`,
          ).toBe(finite(value));
        }
      }),
  );
});
