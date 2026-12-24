import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { autoPlace, signerCaptionMatch, toVisible } from "../src/placement.js";
import type { PlacementBox, PlacementContext, PlacementPage } from "../src/placement.js";

const Digit = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 }));
const Digits = Schema.Array(Digit).check(Schema.isMinLength(11), Schema.isMaxLength(11));
const Syllable = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 }));
const Word = Schema.Array(Syllable).check(Schema.isMinLength(2), Schema.isMaxLength(4));
const FullName = Schema.Array(Word).check(Schema.isMinLength(2), Schema.isMaxLength(5));
const Flags = Schema.Array(Schema.Boolean).check(Schema.isMinLength(8), Schema.isMaxLength(8));

const syllables = [
  "ma",
  "ri",
  "jo",
  "se",
  "an",
  "to",
  "lu",
  "ca",
  "pe",
  "dro",
  "be",
  "ne",
  "so",
  "ue",
  "li",
  "ra",
];
const accented: Readonly<Record<string, string>> = { a: "á", e: "ê", o: "ô", i: "í", u: "ú" };

const word = (parts: ReadonlyArray<number>) =>
  parts.map((part) => syllables[part] ?? "xa").join("");
const masked = (digits: ReadonlyArray<number>) => {
  const text = digits.join("");
  return `${text.slice(0, 3)}.${text.slice(3, 6)}.${text.slice(6, 9)}-${text.slice(9)}`;
};
const decorate = (value: string, flags: ReadonlyArray<boolean>) =>
  value
    .split("")
    .map((char, index) => {
      const upper = flags[index % flags.length] ?? false;
      const accent = (flags[(index + 3) % flags.length] ?? false) ? (accented[char] ?? char) : char;
      return upper ? accent.toUpperCase() : accent;
    })
    .join("");

describe("signer matching", () => {
  it.prop(
    "a CPF matches with or without mask",
    { digits: Digits, mask: Schema.Boolean, signerMask: Schema.Boolean },
    ({ digits, mask, signerMask }) => {
      const caption = `NOME QUALQUER CPF: ${mask ? masked(digits) : digits.join("")}`;
      const document = signerMask ? masked(digits) : digits.join("");
      const match = signerCaptionMatch({ document }, caption);
      return match.kind === "document" && match.score === 1;
    },
  );

  it.prop(
    "a different CPF never matches",
    { digits: Digits, position: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10 })) },
    ({ digits, position }) => {
      const other = digits.map((digit, index) => (index === position ? (digit + 1) % 10 : digit));
      return (
        signerCaptionMatch({ document: digits.join("") }, `CPF ${masked(other)}`).kind === "none"
      );
    },
  );

  it.prop(
    "a LGPD-masked CPF still matches the visible digits",
    { digits: Digits },
    ({ digits }) => {
      const text = masked(digits);
      const hidden = `***.${text.slice(4, 11)}-**`;
      const match = signerCaptionMatch({ document: digits.join("") }, `CPF ${hidden}`);
      return match.kind === "document" && match.score >= 0.9;
    },
  );

  it.prop(
    "names match regardless of case, accents and extra middle names",
    { name: FullName, flags: Flags, middle: Word },
    ({ name, flags, middle }) => {
      const words = name.map(word);
      const full = [words[0] ?? "", word(middle), "de", ...words.slice(1)].join(" ");
      const caption = decorate(full, flags);
      const match = signerCaptionMatch({ name: words.join(" ") }, `${caption} CPF 000.000.000-00`);
      return match.kind === "name" && match.score >= 0.8;
    },
  );

  it.prop("first and last name are enough", { name: FullName, flags: Flags }, ({ name, flags }) => {
    const words = name.map(word);
    const partial = `${words[0] ?? ""} ${words.at(-1) ?? ""}`;
    const match = signerCaptionMatch({ name: partial }, decorate(words.join(" "), flags));
    return match.kind === "name" && match.score >= 0.6;
  });

  it.prop(
    "unrelated names do not match",
    { name: FullName, other: FullName },
    ({ name, other }) => {
      const mine = name.map((parts) => `${word(parts)}zz`);
      const theirs = other.map((parts) => `${word(parts)}qq`);
      return signerCaptionMatch({ name: mine.join(" ") }, theirs.join(" ")).kind === "none";
    },
  );

  it("roles match across gender and case but keep contratante apart from contratada", () => {
    expect(signerCaptionMatch({ role: "Contratada" }, "CONTRATADO").kind).toBe("role");
    expect(signerCaptionMatch({ role: "pregoeiro" }, "Pregoeira").kind).toBe("role");
    expect(signerCaptionMatch({ role: "Contratante" }, "CONTRATADA").kind).toBe("none");
  });
});

const a4: PlacementPage = {
  pageIndex: 0,
  mediaBox: [0, 0, 595, 842],
  cropBox: [0, 0, 595, 842],
  rotate: 0,
};
const pageAt = (pageIndex: number): PlacementPage => ({ ...a4, pageIndex });

const text = (page: number, x: number, top: number, value: string, size = 10) => ({
  page,
  rect: [x, 842 - top - size, x + value.length * size * 0.5, 842 - top] satisfies PlacementBox,
  text: value,
});
const rule = (page: number, x0: number, x1: number, top: number) => ({
  page,
  rect: [x0, 842 - top, x1, 842 - top] satisfies PlacementBox,
  width: 0.5,
});

const empty = (pages: number): PlacementContext => ({
  pages: Array.from({ length: pages }, (_, index) => pageAt(index)),
  text: [],
  rules: [],
  images: [],
  textPages: Array.from({ length: pages }, (_, index) => index),
  textLimited: false,
  fields: [],
  zones: [],
});

const body = (page: number) =>
  Array.from({ length: 20 }, (_, line) =>
    text(page, 60, 60 + line * 14, "Cláusula com texto corrido do contrato."),
  );

const sideBySide: PlacementContext = {
  ...empty(2),
  text: [
    ...body(0),
    ...body(1).slice(0, 10),
    text(1, 60, 300, "Florianópolis, 10 de dezembro de 2026."),
    text(1, 70, 455, "MARIA APARECIDA DE SOUZA"),
    text(1, 70, 468, "CPF: 123.456.789-09"),
    text(1, 70, 481, "CONTRATANTE"),
    text(1, 330, 455, "ACME SERVIÇOS LTDA"),
    text(1, 330, 468, "CNPJ: 12.345.678/0001-95"),
    text(1, 330, 481, "CONTRATADA"),
  ],
  rules: [rule(1, 60, 270, 450), rule(1, 320, 530, 450)],
};

const visibleRect = (context: PlacementContext, page: number, rect: PlacementBox) =>
  toVisible(context.pages[page] ?? a4, rect);

describe("autoPlace", () => {
  it("matches signers to path lines by CPF, CNPJ and name regardless of order", () => {
    const plan = autoPlace(sideBySide, [
      { name: "Acme Serviços", document: "12345678000195" },
      { name: "Maria Souza" },
    ]);
    const [company, person] = plan.placements;
    expect(company?.reason).toBe("documentMatch");
    expect(person?.reason).toBe("nameMatch");
    const companyRect = visibleRect(sideBySide, 1, company?.placement.rect ?? [0, 0, 0, 0]);
    const personRect = visibleRect(sideBySide, 1, person?.placement.rect ?? [0, 0, 0, 0]);
    expect(companyRect[0]).toBeGreaterThanOrEqual(320);
    expect(personRect[2]).toBeLessThanOrEqual(270);
    expect(personRect[3]).toBeCloseTo(449.5, 0);
    expect(company?.confidence).toBeGreaterThan(0.9);
    expect(company?.rubrics.map(({ page }) => page)).toEqual([0]);
    expect(person?.rubrics.map(({ page }) => page)).toEqual([0]);
  });

  it("falls back to document order and flags unmatched signers", () => {
    const plan = autoPlace(sideBySide, [{}, { name: "Fulano Inexistente" }]);
    expect(plan.placements.map(({ reason }) => reason)).toEqual(["documentOrder", "documentOrder"]);
    expect(plan.warnings).toContainEqual({ _tag: "signerUnmatched", signer: 1 });
  });

  it("ignores date lines and inline form blanks", () => {
    const context: PlacementContext = {
      ...empty(1),
      text: [
        text(0, 60, 100, "Eu, ______________________, declaro que li o contrato."),
        text(0, 60, 200, "Florianópolis, ____ de ______________ de 2026."),
        text(0, 60, 300, "Nome: ____________________"),
      ],
    };
    const plan = autoPlace(context, [{}]);
    expect(plan.placements[0]?.source).toBe("freeSpace");
    expect(plan.warnings).toContainEqual({ _tag: "noSignaturePlace" });
  });

  it("gives empty signature fields the highest priority", () => {
    const context: PlacementContext = {
      ...sideBySide,
      fields: [{ name: "Assinatura1", signed: false, page: 0, rect: [300, 100, 500, 160] }],
      zones: [{ kind: "signature", name: "Assinatura1", page: 0, rect: [300, 100, 500, 160] }],
    };
    const plan = autoPlace(context, [{}]);
    expect(plan.placements[0]?.source).toBe("field");
    expect(plan.placements[0]?.field).toBe("Assinatura1");
  });

  it("never hands two signers overlapping boxes or a box over a signed field", () => {
    const overlapping = (left: PlacementBox, right: PlacementBox) =>
      Math.min(left[2], right[2]) - Math.max(left[0], right[0]) > 0.5 &&
      Math.min(left[3], right[3]) - Math.max(left[1], right[1]) > 0.5;
    const twins: PlacementContext = {
      ...empty(1),
      fields: [
        { name: "Assinatura1", signed: false, page: 0, rect: [300, 100, 500, 160] },
        { name: "Assinatura2", signed: false, page: 0, rect: [320, 110, 520, 170] },
      ],
      zones: [
        { kind: "signature", name: "Assinatura1", page: 0, rect: [300, 100, 500, 160] },
        { kind: "signature", name: "Assinatura2", page: 0, rect: [320, 110, 520, 170] },
      ],
    };
    const plan = autoPlace(twins, [{}, {}]);
    expect(plan.placements).toHaveLength(2);
    const [first, second] = plan.placements;
    expect(first?.field).toBe("Assinatura1");
    expect(second?.field).toBeUndefined();
    expect(
      overlapping(first?.placement.rect ?? [0, 0, 0, 0], second?.placement.rect ?? [0, 0, 0, 0]),
    ).toBe(false);
    const signedTwin: PlacementContext = {
      ...twins,
      fields: [
        { name: "Assinada", signed: true, page: 0, rect: [300, 100, 500, 160] },
        { name: "Assinatura2", signed: false, page: 0, rect: [320, 110, 520, 170] },
      ],
      zones: [{ kind: "signature", name: "Assinatura2", page: 0, rect: [320, 110, 520, 170] }],
    };
    const [placed] = autoPlace(signedTwin, [{}]).placements;
    expect(placed?.field).toBeUndefined();
    expect(overlapping(placed?.placement.rect ?? [0, 0, 0, 0], [300, 100, 500, 160])).toBe(false);
  });

  it("compares fields and text lines in one space when a rotated page keeps upright text", () => {
    const lineBox: PlacementBox = [60, 392, 270, 440];
    const farBox: PlacementBox = [330, 560, 530, 610];
    const withField = (rotate: number, rect: PlacementBox): PlacementContext => ({
      ...sideBySide,
      pages: sideBySide.pages.map((page) => ({ ...page, rotate })),
      fields: [{ name: "Assinatura1", signed: false, page: 1, rect }],
      zones: [{ kind: "signature", name: "Assinatura1", page: 1, rect }],
    });
    const signers = [{}, {}, {}];
    const sources = (context: PlacementContext) =>
      autoPlace(context, signers).placements.map(({ source }) => source);
    for (const rotate of [0, 90, 180, 270]) {
      const under = sources(withField(rotate, lineBox));
      expect(
        under.filter((source) => source !== "freeSpace"),
        `line under the field at ${rotate}`,
      ).toEqual(["field", "line"]);
      expect(sources(withField(rotate, farBox)), `lines away from the field at ${rotate}`).toEqual([
        "field",
        "line",
        "line",
      ]);
    }
  });

  it("finds the free space below a partial scan and warns about the scanned page", () => {
    const context: PlacementContext = {
      ...empty(1),
      images: [{ page: 0, rect: [0, 400, 595, 842] }],
    };
    const plan = autoPlace(context, [{}]);
    expect(plan.warnings).toContainEqual({ _tag: "scannedPage", page: 0 });
    const rect = visibleRect(context, 0, plan.placements[0]?.placement.rect ?? [0, 0, 0, 0]);
    expect(rect[1]).toBeGreaterThanOrEqual(442);
  });

  it("refuses to place over a full-page scan", () => {
    const context: PlacementContext = {
      ...empty(1),
      images: [{ page: 0, rect: [0, 0, 595, 842] }],
    };
    const plan = autoPlace(context, [{}]);
    expect(plan.placements).toEqual([]);
    expect(plan.warnings).toContainEqual({ _tag: "noSpace", signer: 0 });
  });

  it("puts rubrics on every page but the signature page without overlapping each other", () => {
    const context: PlacementContext = {
      ...sideBySide,
      pages: [pageAt(0), pageAt(1), pageAt(2)],
      textPages: [0, 1, 2],
      text: [
        ...sideBySide.text.map((item) => (item.page === 1 ? { ...item, page: 2 } : item)),
        ...body(1),
      ],
      rules: sideBySide.rules.map((item) => ({ ...item, page: 2 })),
    };
    const plan = autoPlace(context, [{}, {}]);
    const rubrics = plan.placements.flatMap(({ rubrics: placed }) => placed);
    expect(rubrics.map(({ page }) => page).sort((left, right) => left - right)).toEqual([
      0, 0, 1, 1,
    ]);
    const boxes = rubrics.map(({ page, rect }) => ({
      page,
      rect: visibleRect(context, page, rect),
    }));
    boxes.forEach((left, index) =>
      boxes.slice(index + 1).forEach((right) => {
        const overlap =
          left.page === right.page &&
          Math.min(left.rect[2], right.rect[2]) > Math.max(left.rect[0], right.rect[0]) &&
          Math.min(left.rect[3], right.rect[3]) > Math.max(left.rect[1], right.rect[1]);
        expect(overlap).toBe(false);
      }),
    );
  });
});
