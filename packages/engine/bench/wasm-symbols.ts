#!/usr/bin/env bun
/**
 * Parse a wasm module's code + optional name section and list function sizes.
 * Prefer an unstripped build (`strip = false`) so the name section is present.
 * Usage: bun packages/engine/bench/wasm-symbols.ts [wasm-path] [--top N]
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const repo = resolve(pkg, "../..");
const args: string[] = process.argv.slice(2);
const topIdx = args.indexOf("--top");
const topN = topIdx >= 0 ? Number(args[topIdx + 1] ?? 60) : 60;
const pathArg = args.find((argument, index) => {
  if (argument.startsWith("--")) {
    return false;
  }
  if (index === 0) {
    return true;
  }
  const previous = args[index - 1];
  return previous === undefined || previous.startsWith("--") === false;
});
const wasmPath = resolve(pathArg ?? join(pkg, "dist/wasm/signature-kit.wasm"));

const data = new Uint8Array(readFileSync(wasmPath));

class WasmReader {
  #position: number;

  constructor(position: number) {
    this.#position = position;
  }

  get position(): number {
    return this.#position;
  }

  seek(position: number): void {
    this.#position = position;
  }

  byte(): number {
    const value = data[this.#position] ?? 0;
    this.#position += 1;
    return value;
  }

  leb(): number {
    const start = this.#position;
    const terminator = data.subarray(start).findIndex((byte) => (byte & 0x80) === 0);
    const stop = terminator < 0 ? data.length : start + terminator + 1;
    this.#position = Math.max(start, stop);
    return (
      data
        .subarray(start, stop)
        .reduce((value, byte, index) => value | ((byte & 0x7f) << (7 * index)), 0) >>> 0
    );
  }

  name(): string {
    const length = this.leb();
    const bytes = data.subarray(this.#position, this.#position + length);
    this.#position += length;
    return new TextDecoder().decode(bytes);
  }
}

type Section = { id: number; size: number; start: number };
const sectionReader = new WasmReader(8);
const sections: Section[] = [];
while (sectionReader.position < data.length) {
  const id = sectionReader.byte();
  const size = sectionReader.leb();
  sections.push({ id, size, start: sectionReader.position });
  sectionReader.seek(sectionReader.position + size);
}

const times = (count: number, read: () => void): void => {
  Array.from({ length: count }).forEach(read);
};

const customNames = new Map<number, string>();
const codeBodies: { size: number; start: number }[] = [];

for (const section of sections.filter(({ id }) => id === 0)) {
  const reader = new WasmReader(section.start);
  if (reader.name() !== "name") continue;
  const end = section.start + section.size;
  while (reader.position < end) {
    const id = reader.byte();
    const size = reader.leb();
    const subEnd = reader.position + size;
    if (id === 1) {
      times(reader.leb(), () => {
        const index = reader.leb();
        customNames.set(index, reader.name());
      });
    }
    reader.seek(subEnd);
  }
}

const importFuncCount = sections
  .filter(({ id }) => id === 2)
  .reduce((total, section) => {
    const reader = new WasmReader(section.start);
    return (
      total +
      Array.from({ length: reader.leb() }).filter(() => {
        reader.name();
        reader.name();
        const kind = reader.byte();
        if (kind === 0) {
          reader.leb();
        } else if (kind === 1) {
          reader.leb();
          reader.byte();
          reader.leb();
        } else if (kind === 2) {
          reader.byte();
          const hasMax = reader.byte();
          reader.leb();
          if (hasMax === 1) reader.leb();
        } else if (kind === 3) {
          reader.leb();
          reader.byte();
        }
        return kind === 0;
      }).length
    );
  }, 0);

const declaredFuncCount = sections
  .filter(({ id }) => id === 3)
  .reduce((_, section) => new WasmReader(section.start).leb(), 0);

for (const section of sections.filter(({ id }) => id === 10)) {
  const reader = new WasmReader(section.start);
  times(reader.leb(), () => {
    const size = reader.leb();
    codeBodies.push({ size, start: reader.position });
    reader.seek(reader.position + size);
  });
}

type Row = { index: number; name: string; size: number; group: string };
const rows: Row[] = codeBodies.map((body, i) => {
  const index = importFuncCount + i;
  const name = customNames.get(index) ?? `func[${index}]`;
  const group = classify(name);
  return { index, name, size: body.size, group };
});

function classify(name: string): string {
  // Strip the crate path prefix so "signature_kit_pdf_core" does not match "signature".
  const trimmed = name.replace(/signature_kit_pdf_core/g, "");
  const n = trimmed.toLowerCase();
  if (
    /(?:^|[^a-z])(?:font|glyph|cff|cmap|sfnt|type1|truetype|fontprog|font_tables)/.test(n) ||
    (n.includes("ntb") && n.includes("font"))
  )
    return "font";
  if (
    n.includes("4font") ||
    n.includes("8fontprog") ||
    n.includes("3cff") ||
    n.includes("4cmap") ||
    n.includes("5glyph")
  )
    return "font";
  if (
    n.includes("6render") ||
    n.includes("7display") ||
    n.includes("7shading") ||
    n.includes("5color")
  )
    return "render";
  if (n.includes("3png") || n.includes("5image") || n.includes("5ccitt")) return "image";
  if (
    n.includes("7deflate") ||
    n.includes("7inflate") ||
    n.includes("zlib") ||
    n.includes("huffman")
  )
    return "deflate";
  if (n.includes("8revision") || n.includes("byte_range") || n.includes("pdf_core_signatures"))
    return "revision";
  if (
    n.includes("5write") ||
    n.includes("4edit") ||
    n.includes("pdf_core_merge") ||
    n.includes("pdf_core_create") ||
    n.includes("pdf_core_edit")
  )
    return "write";
  if (
    n.includes("8markdown") ||
    n.includes("6layout") ||
    n.includes("5table") ||
    n.includes("4text") ||
    n.includes("pdf_core_text") ||
    n.includes("pdf_core_tables")
  )
    return "text/layout";
  if (
    n.includes("6syntax") ||
    n.includes("8document") ||
    n.includes("6object") ||
    n.includes("7filters") ||
    n.includes("pdf_core_document") ||
    n.includes("pdf_core_inspect")
  )
    return "parse";
  if (
    n.includes("3fmt") ||
    n.includes("5panic") ||
    n.includes("rtformat") ||
    n.includes("formatter") ||
    n.includes("9panicking")
  )
    return "fmt/panic";
  if (
    n.includes("dlmalloc") ||
    n.includes("8dlmalloc") ||
    n.includes("6malloc") ||
    n.includes("5alloc") ||
    n.includes("sk_alloc") ||
    n.includes("sk_free")
  )
    return "alloc";
  if (n.includes("3abi") || n.includes("pdf_core_")) return "abi";
  if (n.includes("5slice4sort") || n.includes("4sort")) return "sorts";
  return "other";
}

rows.sort((a, b) => b.size - a.size);
const groups = new Map<string, number>();
for (const row of rows) groups.set(row.group, (groups.get(row.group) ?? 0) + row.size);

const codeTotal = rows.reduce((a, r) => a + r.size, 0);
const dataSection = sections.find((s) => s.id === 11);
const report = {
  wasm: wasmPath,
  functions: rows.length,
  named: customNames.size,
  importFuncs: importFuncCount,
  declaredFuncs: declaredFuncCount,
  codeBytes: codeTotal,
  dataBytes: dataSection?.size ?? 0,
  groups: [...groups.entries()].sort((a, b) => b[1] - a[1]),
  top: rows.slice(0, topN),
};

console.log(`wasm: ${wasmPath}`);
console.log(
  `functions: ${report.functions} (named ${report.named}) code=${report.codeBytes} data=${report.dataBytes}`,
);
console.log("\nBy group:");
for (const [g, size] of report.groups) {
  console.log(
    `  ${g.padEnd(14)} ${String(size).padStart(8)}  ${(100 * size) / codeTotal}%`
      .replace(/%/, "")
      .trimEnd() + `%`,
  );
}
console.log(`\nTop ${topN}:`);
for (const row of report.top) {
  console.log(`  ${String(row.size).padStart(7)}  ${row.group.padEnd(12)}  ${row.name}`);
}

const logDir = join(repo, ".cache/logs");
mkdirSync(logDir, { recursive: true });
writeFileSync(join(logDir, "wasm-symbols.json"), JSON.stringify(report, null, 2));
