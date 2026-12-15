import { renderView } from "../../dist/pdf-ui.js";
import { afterAll, expect, it } from "vitest";
import {
  composeDocument,
  createStyles,
  cx,
  DataTable,
  Document,
  Page,
  Row,
  Stack,
  Text,
} from "../../dist/compose.js";
import {
  ArtDesign,
  contrastRatio,
  LETTERHEAD_CATALOG,
  LetterheadDesign,
  meetsWcagAA,
} from "../../dist/letterheads.js";
import { Letterhead } from "../../dist/pdf-letterheads.js";
import {
  STAMP_CATALOG,
  stampPresets,
  contrastRatio as stampContrast,
  meetsWcagAA as stampAA,
} from "../../dist/stamp.js";
import { nodeEngineLayer } from "../../dist/wasm/node.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { Effect, ManagedRuntime } from "effect";
import { squareLogo } from "./letterhead-fixtures.js";

const runtime = ManagedRuntime.make(nodeEngineLayer);
afterAll(() => runtime.dispose());

it("merges conditional styles in order without mutating the named styles", () => {
  const styles = createStyles({
    base: { fontSize: 12, color: "ink", padding: [1, 2, 3, 4] },
    amount: { color: "accent", textAlign: "right" },
  });
  const align: "right" = styles.amount.textAlign;
  expect(cx(styles.base, false, null, undefined, styles.amount)).toEqual({
    fontSize: 12,
    color: "accent",
    padding: [1, 2, 3, 4],
    textAlign: align,
  });
  expect(styles.base.color).toBe("ink");
  expect(cx()).toEqual({});
});

it("renders inherited page, stack and row typography exactly like explicit text styles", async () => {
  const styles = createStyles({
    page: { family: "Plex Serif", fontSize: 14, lineHeight: 1.85, color: "#2468ac" },
    stack: { fontWeight: 700, color: "muted" },
    row: { fontStyle: "italic", fontSize: 17 },
    override: {
      fontStyle: "normal",
      fontWeight: 400,
      color: "ink",
      fontSize: 10,
      lineHeight: 1.1,
      family: "Geist",
    },
  });
  const render = (explicit: boolean) =>
    runtime.runPromise(
      composeDocument(
        Document(
          Page(
            [
              Stack(
                [
                  Text("Bold text", explicit ? cx(styles.page, styles.stack) : {}),
                  Row(
                    [
                      Text(
                        "First line\nSecond line",
                        explicit ? cx(styles.page, styles.stack, styles.row) : {},
                      ),
                    ],
                    styles.row,
                  ),
                  Row([Text("Override", styles.override)], styles.row),
                ],
                styles.stack,
              ),
            ],
            { style: styles.page, header: Text("Header", explicit ? styles.page : {}) },
          ),
        ),
      ),
    );
  const inherited = await render(false);
  const explicit = await render(true);
  const core = await runtime.runPromise(Effect.service(PdfCore));
  const inspect = (pdf: Uint8Array) =>
    runtime.runPromise(core.inspect(pdf, { text: true, runs: true, links: false }));
  expect(await inspect(inherited)).toEqual(await inspect(explicit));
  expect(Buffer.compare(inherited, explicit)).toBe(0);
});

it("shares column geometry across header, values and rendered nodes, with row overrides", () => {
  const table = DataTable({
    columns: [
      { key: "name", label: "Item", grow: 2, headerStyle: { color: "accent" } },
      {
        label: "Total",
        width: 80,
        align: "right",
        cellStyle: { fontWeight: 700 },
        render: (row, index) =>
          index === 0 ? row.total : Text(String(row.total), { color: "muted" }),
      },
    ],
    rows: [
      { name: "A", total: 0 },
      { name: "B", total: 2 },
      { name: "C", total: 3 },
      { name: "D", total: 4 },
    ],
    headerStyle: { fontSize: 14 },
    cellStyle: { fontSize: 10 },
    rowStyle: (_, index) => (index === 3 ? { background: "paper" } : undefined),
    zebra: "#aaccee",
    style: { gap: 2 },
  });
  expect(table).toMatchObject({
    kind: "table",
    style: { gap: 2 },
    header: [
      {
        children: [
          { style: { grow: 2, color: "accent", fontSize: 14 }, runs: ["Item"] },
          { style: { width: 80, shrink: 0, textAlign: "right" }, runs: ["Total"] },
        ],
      },
    ],
    rows: [
      {
        children: [
          { style: { grow: 2 }, runs: ["A"] },
          {
            style: { width: 80, shrink: 0, textAlign: "right", fontSize: 10, fontWeight: 700 },
            runs: ["0"],
          },
        ],
      },
      {
        style: { background: "#aaccee" },
        children: [{ runs: ["B"] }, { style: { color: "muted", textAlign: "right" }, runs: ["2"] }],
      },
      { style: { direction: "row" } },
      { style: { background: "paper" } },
    ],
  });
});

it.each([true, false])("paginates a data table with repeatHeader=%s", async (repeatHeader) => {
  const core = await runtime.runPromise(Effect.service(PdfCore));
  const pdf = await runtime.runPromise(
    composeDocument(
      Document(
        Page(
          [
            DataTable({
              columns: [
                { key: "name", label: "Product" },
                { label: "Count", width: 70, align: "right", render: (_, index) => index },
              ],
              rows: Array.from({ length: 40 }, (_, index) => ({ name: "Line" + index })),
              zebra: true,
              rowStyle: { padding: 2 },
              ...(repeatHeader ? {} : { repeatHeader }),
            }),
          ],
          { size: [250, 220], margins: 15 },
        ),
      ),
    ),
  );
  const pages = (
    await runtime.runPromise(core.inspect(pdf, { text: true, runs: true, links: false }))
  ).text.map((page) => page.text);
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.filter((text) => text.includes("Product"))).toHaveLength(
    repeatHeader ? pages.length : 1,
  );
  expect(pages.at(-1)).toContain("Line39");
});

it("uses custom artwork as an A4 background with safe margins, footer and rubric strip", async () => {
  const document = await runtime.runPromise(
    renderView((h) =>
      h.document(
        Letterhead(h, {
          design: "customImage",
          image: squareLogo.bytes,
          brand: { name: "Papel" },
          safeMargins: [80, 45, 66, 47],
          signatories: [{ id: "one", name: "Ana" }],
        }).children(h.text("Start"), h.pageBreak, h.text("End")),
      ),
    ),
  );
  expect(document.pages[0]).toMatchObject({
    size: "A4",
    margins: [80, 45, 66, 47],
    background: { children: [{ kind: "image", fit: "cover", bytes: squareLogo.bytes }] },
  });
  const pdf = await runtime.runPromise(composeDocument(document));
  const core = await runtime.runPromise(Effect.service(PdfCore));
  const pages = await runtime.runPromise(core.text(pdf));
  expect(pages).toHaveLength(2);
  for (const page of pages) expect(page).toContain("Papel");
  const report = await runtime.runPromise(core.signatureFields(pdf));
  expect(report.rubrics).toMatchObject([
    { name: "rubric-one", widgets: [{ page: 0 }, { page: 1 }] },
  ]);
});

it("covers the complete letterhead and stamp catalogs exactly once in both locales", () => {
  expect(LETTERHEAD_CATALOG.map(({ id }) => id)).toEqual(LetterheadDesign.literals);
  expect(STAMP_CATALOG.map(({ id }) => id).sort()).toEqual(Object.keys(stampPresets).sort());
  expect(LETTERHEAD_CATALOG.filter(({ group }) => group === "art").map(({ id }) => id)).toEqual(
    ArtDesign.literals,
  );
  for (const { id, group } of STAMP_CATALOG)
    expect(group).toBe("art" in stampPresets[id] ? "art" : "classic");
  for (const { labels, descriptions } of [...LETTERHEAD_CATALOG, ...STAMP_CATALOG]) {
    for (const copy of [labels, descriptions]) {
      expect(copy["pt-BR"].trim()).not.toBe("");
      expect(copy["en-US"].trim()).not.toBe("");
    }
  }
});

it("checks WCAG AA thresholds without rounding the contrast ratio", () => {
  expect(contrastRatio("#000000", "#ffffff")).toBe(21);
  expect(stampContrast("#ffffff", "#000000")).toBe(21);
  expect(meetsWcagAA("#767676", "#ffffff")).toBe(true);
  expect(stampAA("#777777", "#ffffff")).toBe(false);
  expect(meetsWcagAA("#777777", "#ffffff", true)).toBe(true);
  expect(stampAA("#959595", "#ffffff", true)).toBe(false);
});
