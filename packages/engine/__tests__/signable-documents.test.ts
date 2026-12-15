import { describe, expect, it, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { trustAt } from "../../../tooling/testing/cosign.js";
import { Documents } from "@signature-kit/engine/engine";
import { letterheadStamp, letterheadZones } from "@signature-kit/engine/pdf-letterheads";
import type { LetterheadDesign } from "@signature-kit/engine/pdf-letterheads";
import { PdfSignatures } from "@signature-kit/engine/pdf-signatures";
import { composeView } from "@signature-kit/engine/pdf-ui";
import type { PdfSignatureFields, RevisionRef } from "@signature-kit/engine/rpc-signing";
import {
  rubricFieldName,
  Signatories,
  signatoryProgress,
  signatureFieldName,
} from "@signature-kit/engine/signatories";
import type { Signatory } from "@signature-kit/engine/signatories";
import { brands } from "./compose/letterhead-fixtures.js";
import { Signable, signers } from "./compose/signable-fixtures.js";
import type { SignableKind } from "./compose/signable-fixtures.js";
import {
  exported,
  inkAt,
  inside,
  overlaps,
  plainText,
  signableLayer,
  signAs,
  signatureReport,
  verified,
  words,
} from "./fixtures/signable.js";
import type { Box } from "./fixtures/signable.js";

const designs = [
  "classic",
  "chapada",
  "horizon",
  "scanline",
  "stipple",
  "riso",
  "bitmap",
] satisfies ReadonlyArray<LetterheadDesign>;
const brand = brands.logo;

type Draft = {
  readonly kind: SignableKind;
  readonly design: LetterheadDesign;
  readonly count: number;
  readonly size: number;
  readonly signatureRows?: ReadonlyArray<number>;
};

const sizeOf = (kind: SignableKind) => (kind === "contract" ? 9 : kind === "proposal" ? 9 : 4);

const draft = ({ kind, design, count, size }: Draft) =>
  composeView(Signable, { kind, design, brand, signatories: signers(count), size });

const boxOf = (rect: ReadonlyArray<number> | undefined): Box => [
  rect?.[0] ?? 0,
  rect?.[1] ?? 0,
  rect?.[2] ?? 0,
  rect?.[3] ?? 0,
];

const layout = (report: PdfSignatureFields, people: ReadonlyArray<Signatory>) => {
  const fields = people.map(({ id }) => {
    const field = report.fields.find(({ name }) => name === signatureFieldName(id));
    const rubric = report.rubrics.find(({ name }) => name === rubricFieldName(id));
    return {
      id,
      page: field?.widgets[0]?.page ?? -1,
      box: boxOf(field?.widgets[0]?.rect),
      widgets: field?.widgets.length ?? 0,
      rubrics: (rubric?.widgets ?? []).map(({ page, rect }) => ({
        page: page ?? -1,
        box: boxOf(rect),
      })),
    };
  });
  return fields;
};

const checkGeometry = Effect.fn(function* (bytes: Uint8Array, input: Draft, pages: number) {
  const documents = yield* Documents;
  const pdf = yield* PdfSignatures;
  const revision = yield* documents.open(bytes);
  const report = yield* pdf.fields(revision);
  const people = signers(input.count);
  const placed = layout(report, people);
  const label = `${input.kind}/${input.design}/${input.count}/${pages}p`;
  const rows =
    input.signatureRows ?? Array.from({ length: Math.ceil(input.count / 2) }, () => pages - 1);
  expect(rows.at(-1), label).toBe(pages - 1);
  expect(report.fields.map(({ name }) => name).sort(), label).toEqual(
    people.map(({ id }) => signatureFieldName(id)).sort(),
  );
  const boxes: Array<{ readonly page: number; readonly box: Box }> = [];
  for (const [index, entry] of placed.entries()) {
    expect(entry.widgets, label).toBe(1);
    expect(entry.page, label).toBe(rows[Math.floor(index / 2)]);
    expect(
      entry.rubrics.map(({ page }) => page),
      label,
    ).toEqual(Array.from({ length: rows[0] ?? 0 }, (_, page) => page));
    boxes.push({ page: entry.page, box: entry.box });
    for (const rubric of entry.rubrics) {
      const zones = letterheadZones({
        design: input.design,
        brand,
        page: rubric.page === 0 ? "first" : "rest",
        signatories: input.count,
      });
      const slot = zones.rubrics[index];
      expect(slot, label).toBeDefined();
      rubric.box.forEach((value, edge) => expect(value, label).toBeCloseTo(slot?.[edge] ?? -1, 1));
      for (const art of zones.art) expect(overlaps(rubric.box, art), label).toBe(false);
      boxes.push(rubric);
    }
    const zones = letterheadZones({
      design: input.design,
      brand,
      page: entry.page === 0 ? "first" : "rest",
      signatories: pages === 1 ? 0 : input.count,
    });
    expect(inside(entry.box, zones.safe), `${label} signature in safe area`).toBe(true);
  }
  if (pages === 1) expect(report.rubrics, label).toEqual([]);
  const byPage = new Map<number, Array<{ readonly page: number; readonly box: Box }>>();
  for (const entry of boxes) byPage.set(entry.page, [...(byPage.get(entry.page) ?? []), entry]);
  const clashes = [...byPage.values()].flatMap((group) =>
    group.flatMap((first, index) =>
      group.slice(index + 1).filter((second) => overlaps(first.box, second.box)),
    ),
  );
  expect(clashes, `${label}: signing zones overlap`).toEqual([]);
  const anchors = new Set(report.fields.map(({ name }) => name));
  const covered = (yield* words(bytes)).filter(
    (word) =>
      !anchors.has(word.text) &&
      (byPage.get(word.page) ?? []).some((target) => overlaps(word.box, target.box, 0.6)),
  );
  expect(
    covered.map(({ text, page }) => `"${text}" on page ${page}`),
    `${label}: text over a signing zone`,
  ).toEqual([]);
  return { revision, report, placed };
});

const pageCount = (report: PdfSignatureFields) =>
  1 + Math.max(...report.fields.flatMap(({ widgets }) => widgets.map(({ page }) => page ?? 0)));

const signAll = Effect.fn(function* (
  revision: RevisionRef,
  order: ReadonlyArray<Signatory>,
  design: LetterheadDesign,
) {
  const original = yield* exported(revision);
  const look = letterheadStamp(design, brand);
  const { current, previous } = yield* Effect.reduce(
    order,
    () => ({ current: revision, previous: original }),
    (state, signatory, index) =>
      Effect.gen(function* () {
        const signed = yield* signAs(state.current, {
          signatory,
          stamp: look.stamp,
          rubric: look.rubric,
        });
        const bytes = yield* exported(signed);
        expect(bytes.subarray(0, state.previous.length)).toEqual(state.previous);
        const report = yield* signatureReport(bytes);
        expect(report).toEqual({ valid: index + 1, coversWhole: true });
        return { current: signed, previous: bytes };
      }),
  );
  const pdf = yield* PdfSignatures;
  const progress = signatoryProgress(
    yield* pdf.fields(current),
    order.map(({ id }) => id),
  );
  expect(progress.every(({ signed, rubricated }) => signed && rubricated)).toBe(true);
  const before = (yield* plainText(original)).split(/\s+/).filter((token) => token.length > 3);
  const after = yield* plainText(previous);
  expect(after.includes("\uFFFD")).toBe(false);
  expect(after.split("").some((character) => character.charCodeAt(0) < 9)).toBe(false);
  const kept = new Set(after.split(/\s+/));
  expect(before.filter((token) => !kept.has(token))).toEqual([]);
  for (const { name } of order) expect(after).toContain(name.split(" ")[0]);
  return { revision: current, bytes: previous };
});

const geometryCases = [
  { kind: "proposal", design: "chapada", count: 1, size: sizeOf("proposal"), sign: false },
  {
    kind: "proposal",
    design: "horizon",
    count: 6,
    size: sizeOf("proposal"),
    signatureRows: [2, 2, 3],
    sign: true,
  },
  { kind: "declaration", design: "scanline", count: 1, size: sizeOf("declaration"), sign: false },
  { kind: "declaration", design: "stipple", count: 6, size: sizeOf("declaration"), sign: false },
  { kind: "contract", design: "classic", count: 1, size: sizeOf("contract"), sign: false },
  { kind: "contract", design: "classic", count: 6, size: sizeOf("contract"), sign: true },
  { kind: "minutes", design: "riso", count: 1, size: sizeOf("minutes"), sign: false },
  { kind: "minutes", design: "bitmap", count: 6, size: sizeOf("minutes"), sign: false },
] satisfies ReadonlyArray<Draft & { readonly sign: boolean }>;

describe("signable documents", () => {
  layer(signableLayer, { buildPerTest: true })((it) => {
    it.effect.each(geometryCases)(
      "$kind on $design with $count signatories keeps every signing zone clear",
      ({ sign, ...input }) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const bytes = yield* draft(input);
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const pages = pageCount(yield* pdf.fields(yield* documents.open(bytes)));
          const { revision } = yield* checkGeometry(bytes, input, pages);
          if (sign) {
            yield* signAll(revision, signers(input.count), input.design);
          }
        }),
      120_000,
    );

    it.effect.each([
      { pages: 1, clauses: 1, sign: false },
      { pages: 2, clauses: 5, sign: false },
      { pages: 50, clauses: 190, sign: true },
    ])(
      "a $pages-page classic contract rubricates every page but the signature page",
      ({ pages, clauses, sign }) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const input = {
            kind: "contract",
            design: "classic",
            count: 2,
            size: clauses,
          } satisfies Draft;
          const bytes = yield* draft(input);
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const found = pageCount(yield* pdf.fields(yield* documents.open(bytes)));
          expect(Math.abs(found - pages), `classic/2: ${found} pages`).toBeLessThanOrEqual(
            Math.max(2, Math.ceil(pages * 0.35)),
          );
          const { revision } = yield* checkGeometry(bytes, input, found);
          if (sign) {
            yield* signAll(revision, signers(2), "classic");
          }
        }),
      300_000,
    );

    it.effect(
      "signs in forward and reverse order without invalidating earlier signatures",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const input = { kind: "contract", design: "horizon", count: 3, size: 5 } satisfies Draft;
          const bytes = yield* draft(input);
          const [a, b, c] = signers(3);
          if (a === undefined || b === undefined || c === undefined)
            return yield* Effect.die("signers");
          for (const order of [
            [a, b, c],
            [c, b, a],
          ]) {
            const documents = yield* Documents;
            const signed = yield* signAll(yield* documents.open(bytes), order, input.design);
            const report = yield* verified(signed.revision);
            expect(report.signatures).toHaveLength(3);
            expect(report.signatures.flatMap(({ mdp }) => mdp?.violations ?? [])).toEqual([]);
          }
        }),
      120_000,
    );

    it.effect(
      "keeps rubric slots blank until they are stamped",
      () =>
        Effect.gen(function* () {
          for (const design of designs) {
            const input = { kind: "contract", design, count: 3, size: 5 } satisfies Draft;
            const bytes = yield* draft(input);
            for (const page of ["first", "rest"] satisfies ReadonlyArray<"first" | "rest">) {
              const zones = letterheadZones({ design, brand, page, signatories: 3 });
              for (const slot of zones.rubrics) {
                const ink = yield* inkAt(bytes, page === "first" ? 0 : 1, slot, 2.5);
                expect(ink, `${design}/${page} rubric slot is clear of art`).toBeLessThan(0.01);
              }
            }
          }
        }),
      120_000,
    );

    it.effect(
      "adds rubrics and a co-signature to a document that is already signed",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const input = { kind: "minutes", design: "riso", count: 2, size: 6 } satisfies Draft;
          const [first, second] = signers(2);
          if (first === undefined || second === undefined) return yield* Effect.die("signers");
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          for (const docMdp of [undefined, 2, 3] satisfies ReadonlyArray<2 | 3 | undefined>) {
            const source = yield* documents.open(yield* draft(input));
            const certified = yield* signAs(source, {
              signatory: first,
              options: docMdp === undefined ? {} : { docMdp },
            });
            const cosigned = yield* signAs(certified, { signatory: second });
            const bytes = yield* exported(cosigned);
            expect(yield* signatureReport(bytes)).toEqual({ valid: 2, coversWhole: true });
            const report = yield* verified(cosigned);
            expect(report.signatures.flatMap(({ mdp }) => mdp?.violations ?? [])).toEqual([]);
            const fields = yield* pdf.fields(cosigned);
            expect(fields.rubrics.map(({ stamped }) => stamped)).toEqual([true, true]);
            const again = yield* Effect.flip(signAs(cosigned, { signatory: second }));
            expect(again).toMatchObject({ code: "fieldSigned" });
          }
          const locked = yield* signAs(yield* documents.open(yield* draft(input)), {
            signatory: first,
            options: { docMdp: 1 },
          });
          expect(yield* Effect.flip(signAs(locked, { signatory: second }))).toMatchObject({
            code: "documentLocked",
          });
        }),
      120_000,
    );
  });

  it("rejects duplicate and oversized signatory lists", () => {
    const decode = Schema.decodeUnknownResult(Signatories);
    expect(decode([]).pipe((result) => result._tag)).toBe("Failure");
    expect(decode(signers(6))._tag).toBe("Success");
    expect(decode([...signers(6), { id: "extra", name: "Extra" }])._tag).toBe("Failure");
    expect(decode([signers(1)[0], signers(1)[0]])._tag).toBe("Failure");
    expect(decode([{ id: "has space", name: "X" }])._tag).toBe("Failure");
  });
});
