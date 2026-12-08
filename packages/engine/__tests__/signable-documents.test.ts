import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { trustAt } from "../../../tooling/testing/cosign.js";
import { Documents } from "../dist/engine.js";
import { letterheadStamp, letterheadZones } from "../dist/pdf-letterheads.js";
import type { LetterheadDesign } from "../dist/pdf-letterheads.js";
import { PdfSignatures } from "../dist/pdf-signatures.js";
import { composeView } from "../dist/pdf-ui.js";
import type { PdfSignatureFields, RevisionRef } from "../dist/rpc-signing.js";
import {
  rubricFieldName,
  Signatories,
  signatoryProgress,
  signatureFieldName,
} from "../dist/signatories.js";
import type { Signatory } from "../dist/signatories.js";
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
const kinds = [
  "proposal",
  "declaration",
  "contract",
  "minutes",
] satisfies ReadonlyArray<SignableKind>;
const counts = [1, 2, 3, 6];
const brand = brands.logo;

type Draft = {
  readonly kind: SignableKind;
  readonly design: LetterheadDesign;
  readonly count: number;
  readonly size: number;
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
  const signaturePage = pages - 1;
  expect(report.fields.map(({ name }) => name).sort(), label).toEqual(
    people.map(({ id }) => signatureFieldName(id)).sort(),
  );
  const boxes: Array<{ readonly page: number; readonly box: Box }> = [];
  for (const [index, entry] of placed.entries()) {
    expect(entry.widgets, label).toBe(1);
    expect(entry.page, label).toBe(signaturePage);
    expect(
      entry.rubrics.map(({ page }) => page),
      label,
    ).toEqual(Array.from({ length: pages - 1 }, (_, page) => page));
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
  let current = revision;
  let previous = original;
  const look = letterheadStamp(design, brand);
  for (const [index, signatory] of order.entries()) {
    current = yield* signAs(current, { signatory, stamp: look.stamp, rubric: look.rubric });
    const bytes = yield* exported(current);
    expect(bytes.subarray(0, previous.length)).toEqual(previous);
    const report = yield* signatureReport(bytes);
    expect(report).toEqual({ valid: index + 1, coversWhole: true });
    previous = bytes;
  }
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

const cases = designs.flatMap((design, row) =>
  counts.map((count, column): Draft => {
    const kind = kinds[(row + column) % kinds.length] ?? "contract";
    return { kind, design, count, size: sizeOf(kind) };
  }),
);

describe("signable documents", () => {
  it.effect.each(cases)(
    "$kind on $design with $count signatories keeps every signing zone clear and signs",
    (input) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(trustAt.getTime());
        const bytes = yield* draft(input);
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const pages = pageCount(yield* pdf.fields(yield* documents.open(bytes)));
        const { revision } = yield* checkGeometry(bytes, input, pages);
        const people = signers(input.count);
        const order = input.count % 2 === 0 ? people : [...people].reverse();
        yield* signAll(revision, order, input.design);
      }).pipe(Effect.provide(signableLayer)),
    120_000,
  );

  it.effect.each(kinds)(
    "%s declares fields for every signatory count",
    (kind) =>
      Effect.gen(function* () {
        for (const count of counts) {
          const input = { kind, design: "classic", count, size: sizeOf(kind) } satisfies Draft;
          const bytes = yield* draft(input);
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const pages = pageCount(yield* pdf.fields(yield* documents.open(bytes)));
          yield* checkGeometry(bytes, input, pages);
        }
      }).pipe(Effect.provide(signableLayer)),
    120_000,
  );

  it.effect.each([
    { pages: 1, clauses: 1, depth: 1 },
    { pages: 2, clauses: 5, depth: 2 },
    { pages: 10, clauses: 36, depth: 4 },
    { pages: 50, clauses: 190, depth: 4 },
  ])(
    "a $pages-page contract rubricates every page but the signature page",
    ({ pages, clauses }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(trustAt.getTime());
        for (const count of pages >= 10 ? [2, 6] : counts) {
          for (const design of ["classic", "stipple"] satisfies ReadonlyArray<LetterheadDesign>) {
            const input = { kind: "contract", design, count, size: clauses } satisfies Draft;
            const bytes = yield* draft(input);
            const documents = yield* Documents;
            const pdf = yield* PdfSignatures;
            const found = pageCount(yield* pdf.fields(yield* documents.open(bytes)));
            expect(
              Math.abs(found - pages),
              `${design}/${count}: ${found} pages`,
            ).toBeLessThanOrEqual(Math.max(2, Math.ceil(pages * 0.35)));
            const { revision } = yield* checkGeometry(bytes, input, found);
            if (count === 2 && (pages < 50 || design === "classic")) {
              yield* signAll(revision, signers(count), design);
            }
          }
        }
      }).pipe(Effect.provide(signableLayer)),
    300_000,
  );

  it.effect(
    "signs in every order without invalidating earlier signatures",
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
          [a, c, b],
          [b, a, c],
          [b, c, a],
          [c, a, b],
          [c, b, a],
        ]) {
          const documents = yield* Documents;
          const signed = yield* signAll(yield* documents.open(bytes), order, input.design);
          const report = yield* verified(signed.revision);
          expect(report.signatures).toHaveLength(3);
          expect(report.signatures.flatMap(({ mdp }) => mdp?.violations ?? [])).toEqual([]);
        }
      }).pipe(Effect.provide(signableLayer)),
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
      }).pipe(Effect.provide(signableLayer)),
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
      }).pipe(Effect.provide(signableLayer)),
    120_000,
  );

  it("rejects duplicate and oversized signatory lists", () => {
    const decode = Schema.decodeUnknownResult(Signatories);
    expect(decode([]).pipe((result) => result._tag)).toBe("Failure");
    expect(decode(signers(6))._tag).toBe("Success");
    expect(decode([...signers(6), { id: "extra", name: "Extra" }])._tag).toBe("Failure");
    expect(decode([signers(1)[0], signers(1)[0]])._tag).toBe("Failure");
    expect(decode([{ id: "has space", name: "X" }])._tag).toBe("Failure");
  });
});
