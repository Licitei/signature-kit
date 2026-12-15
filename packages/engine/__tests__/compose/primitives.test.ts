import { renderView } from "../../dist/pdf-ui.js";
import { afterAll, describe, expect, it } from "vitest";
import {
  composeDocument,
  cx,
  DataTable,
  Document,
  Facts,
  mergeStyles,
  Page,
  PageCount,
  PageFooter,
  SignatureBlock,
  Text,
} from "../../dist/compose.js";
import type { ComposeNode, SignatureBlockProps } from "../../dist/compose.js";
import { SignatureBlock as SignatureBlockView } from "../../dist/pdf-blocks.js";
import { Facts as FactsView } from "../../dist/pdf-models.js";
import { nodeEngineLayer } from "../../dist/wasm/node.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { Effect, ManagedRuntime } from "effect";

const runtime = ManagedRuntime.make(nodeEngineLayer);
afterAll(() => runtime.dispose());

const textOf = (node: ComposeNode | undefined): string =>
  node === undefined
    ? ""
    : node.kind === "text"
      ? node.runs
          .map((run) =>
            typeof run === "string"
              ? run
              : run.kind === "span"
                ? run.text
                : run.kind === "pageNumber"
                  ? "#"
                  : run.kind === "totalPages"
                    ? "N"
                    : "",
          )
          .join("")
      : "children" in node
        ? node.children.map(textOf).join("|")
        : "";

const pageText = async (nodes: ReadonlyArray<ComposeNode>, footer?: ComposeNode) => {
  const pdf = await runtime.runPromise(
    composeDocument(
      Document(
        Page([...nodes], {
          size: [420, 300],
          margins: 20,
          ...(footer === undefined ? {} : { footer }),
        }),
      ),
    ),
  );
  const core = await runtime.runPromise(Effect.service(PdfCore));
  return (
    await runtime.runPromise(core.inspect(pdf, { text: true, runs: true, links: false }))
  ).text.map((page) => page.text);
};

describe("mergeStyles", () => {
  it("merges conditional styles in order and keeps cx as the same helper", () => {
    expect(
      mergeStyles({ color: "ink", fontSize: 9 }, false, null, undefined, { color: "accent" }),
    ).toEqual({
      color: "accent",
      fontSize: 9,
    });
    expect(mergeStyles()).toEqual({});
    expect(cx).toBe(mergeStyles);
  });
});

type Line = {
  readonly code: string;
  readonly lots: ReadonlyArray<{ readonly lot: string; readonly qty: number }>;
};

describe("DataTable fragments", () => {
  const rows: ReadonlyArray<Line> = [
    {
      code: "A",
      lots: [
        { lot: "L1", qty: 2 },
        { lot: "L2", qty: 3 },
        { lot: "L3", qty: 4 },
      ],
    },
    { code: "B", lots: [] },
  ];
  const table = DataTable({
    rows,
    fragments: (row) => row.lots,
    columns: [
      { key: "code", label: "Code" },
      { label: "First", render: (row) => `${row.code}-first`, repeat: "first" },
      { label: "Last", render: (row) => `${row.code}-last`, repeat: "last" },
      { label: "All", render: (row) => `${row.code}-all`, repeat: "all" },
      {
        label: "Lot",
        renderFragment: (row, lot, meta) =>
          `${row.code}:${lot.lot}:${meta.rowIndex}:${meta.fragmentIndex}:${meta.first ? "f" : ""}${meta.last ? "l" : ""}`,
      },
      { label: "Qty", align: "right", renderFragment: (_, lot) => lot.qty },
    ],
    headerRowStyle: { background: "paper" },
    rowStyle: (row, index, meta) =>
      meta === undefined
        ? { padding: index }
        : { padding: meta.fragmentIndex, color: row.code === "A" ? "ink" : "muted" },
    zebra: true,
    footer: [Text("Total 9", { fontWeight: 700 })],
  });

  it("expands one table row per fragment and places row-level values by repeat mode", () => {
    expect(table.kind).toBe("table");
    if (table.kind !== "table") return;
    expect(table.header[0]?.style).toMatchObject({ background: "paper", direction: "row" });
    expect(table.rows.map(textOf)).toEqual([
      "A|A-first||A-all|A:L1:0:0:f|2",
      "|||A-all|A:L2:0:1:|3",
      "||A-last|A-all|A:L3:0:2:l|4",
      "B|B-first|B-last|B-all||",
      "Total 9",
    ]);
    expect(table.rows.slice(0, 3).map((row) => row.style)).toEqual([
      { padding: 0, color: "ink", direction: "row" },
      { padding: 1, color: "ink", direction: "row" },
      { padding: 2, color: "ink", direction: "row" },
    ]);
    expect(table.rows[3]?.style).toEqual({ background: "tint", padding: 1, direction: "row" });
  });

  it("keeps the classic single-row contract when no fragments are requested", () => {
    const plain = DataTable({
      columns: [{ key: "code", label: "Code" }],
      rows,
      rowStyle: (_, index, meta) => ({ padding: meta === undefined ? index + 10 : -1 }),
    });
    expect(plain.kind).toBe("table");
    if (plain.kind !== "table") return;
    expect(plain.rows.map(textOf)).toEqual(["A", "B"]);
    expect(plain.rows.map((row) => row.style.padding)).toEqual([10, 11]);
  });

  it("composes fragment rows and the footer into a real PDF", async () => {
    const [page = ""] = await pageText([table]);
    for (const text of ["A:L1:0:0:f", "A:L3:0:2:l", "B-last", "Total 9"])
      expect(page).toContain(text);
  });
});

describe("document blocks", () => {
  it("renders SignatureBlock natively and through the view helper identically", async () => {
    const props: SignatureBlockProps = {
      anchor: "contratante",
      name: "Maria Exemplo",
      role: "Diretora",
      document: "CPF ***.456.789-**",
      place: "Brasília, 7 de dezembro de 2026",
      field: true,
      align: "end",
    };
    const native = SignatureBlock(props);
    expect(native).toMatchObject({
      kind: "view",
      style: { align: "end", keepTogether: true, direction: "column" },
      children: [
        { kind: "text", runs: ["Brasília, 7 de dezembro de 2026"] },
        { kind: "anchor", name: "contratante", field: true, style: { width: 240, height: 46 } },
        { kind: "shape" },
        { kind: "text", runs: ["Maria Exemplo"], style: { textAlign: "right" } },
        { kind: "text", runs: ["Diretora"] },
        { kind: "text", runs: ["CPF ***.456.789-**"] },
      ],
    });
    const viewed = await runtime.runPromise(
      renderView((h) => h.document(h.page.children(SignatureBlockView(h, props)))),
    );
    expect(viewed.pages[0]?.body).toMatchObject({ children: [native] });
    expect(SignatureBlock({ anchor: "x", name: "Ana" })).toMatchObject({
      style: { align: "center" },
      children: [{ kind: "anchor", field: false }, { kind: "shape" }, { runs: ["Ana"] }],
    });
  });

  it("keeps the custom signature field, rule and extra lines aligned in both APIs", async () => {
    const props = {
      anchor: "recipient",
      name: "Ana",
      field: true,
      size: { width: 168, height: 62 },
      lines: ["Registro 12", "Filial Sul"],
    };
    const block = SignatureBlock(props);
    expect(block).toMatchObject({
      children: [
        { kind: "anchor", field: true, style: props.size },
        { kind: "shape", style: { width: 168 } },
        { runs: ["Ana"], style: { width: 168 } },
        { runs: ["Registro 12"], style: { width: 168 } },
        { runs: ["Filial Sul"], style: { width: 168 } },
      ],
    });
    const viewed = await runtime.runPromise(
      renderView((h) => h.document(h.page.children(SignatureBlockView(h, props)))),
    );
    expect(viewed.pages[0]?.body).toMatchObject({ children: [block] });
  });

  it("lays out Facts in stacked and inline modes with hints and style overrides", async () => {
    const facts = [
      { label: "Órgão", value: "Secretaria" },
      { label: "Validade", value: "60 dias", hint: "a partir da entrega" },
      { label: "Entrega", value: "30 dias" },
    ];
    const stacked = Facts(facts, {
      columns: 2,
      hintStyle: { color: "accent" },
      itemStyle: { padding: 4 },
      valueStyle: { fontWeight: 700 },
    });
    expect(stacked.kind === "view" ? stacked.children.map(textOf) : []).toEqual([
      "ÓRGÃO|Secretaria|VALIDADE|60 dias|a partir da entrega",
      "ENTREGA|30 dias|",
    ]);
    expect(stacked.kind === "view" ? stacked.children[0] : undefined).toMatchObject({
      children: [
        {
          style: { padding: 4 },
          children: [{}, { style: { fontWeight: 700, fontSize: 9.5 } }],
        },
        { children: [{}, {}, { style: { color: "accent", fontSize: 8 } }] },
      ],
    });
    const inline = Facts(facts, {
      layout: "inline",
      uppercase: false,
      columns: 3,
      labelStyle: { color: "ink" },
    });
    expect(inline.kind === "view" ? inline.children.map(textOf) : []).toEqual([
      "Órgão  Secretaria|Validade  60 dias|a partir da entrega|Entrega  30 dias",
    ]);
    const viewed = await runtime.runPromise(
      renderView((h) => h.document(h.page.children(FactsView(h, facts, 3)))),
    );
    expect(viewed.pages[0]?.body).toMatchObject({ children: [Facts(facts, { columns: 3 })] });
    const [page = ""] = await pageText([stacked, inline]);
    expect(page).toContain("a partir da entrega");
    expect(page).toContain("Secretaria");
  });

  it("numbers pages through PageCount and PageFooter on every page", async () => {
    expect(textOf(PageCount())).toBe("Página # de N");
    expect(textOf(PageCount({ prefix: "Page ", separator: " of " }))).toBe("Page # of N");
    expect(textOf(PageCount({ prefix: "", total: false }))).toBe("#");
    const footer = PageFooter([Text("Licitei · Documento interno")], {
      pageCount: { prefix: "Página ", separator: " / " },
      style: { margin: [8, 0, 0, 0] },
    });
    expect(footer).toMatchObject({
      style: { direction: "row", gap: 16, margin: [8, 0, 0, 0] },
      children: [{ style: { grow: 1 } }, { style: { width: 90, shrink: 0 } }],
    });
    const bare = PageFooter([], { pageCount: false });
    expect(bare.kind === "view" ? bare.children : []).toHaveLength(1);
    const pages = await pageText(
      Array.from({ length: 30 }, (_, index) => Text(`Linha ${index}`, { fontSize: 14 })),
      footer,
    );
    expect(pages.length).toBeGreaterThan(1);
    pages.forEach((page, index) => {
      expect(page).toContain(`Página ${index + 1} / ${pages.length}`);
      expect(page).toContain("Licitei · Documento interno");
    });
  });
});
