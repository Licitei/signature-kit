import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { Effect, Layer, Schema } from "effect";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import {
  compose,
  ComposeRuntime,
  Document,
  DocumentSchema,
  Heading,
  Page,
  PageNumber,
  Paragraph,
  Row,
  Rule,
  Span,
  Stack,
  Text,
  TotalPages,
} from "../dist/compose.js";
import type { ComposeDocument } from "../dist/compose.js";
import {
  contractDocument,
  evidenceDocument,
  receiptDocument,
} from "../../../tooling/testing/compose-documents.js";
import { encodeComposition } from "../dist/composition/encode.js";
import { PdfCore } from "../dist/wasm/pdf-core.js";
import { pdfCoreFileLayer } from "../dist/wasm/file.js";
import { composeFileLayer } from "../dist/wasm/compose.js";

const repeated = (document: ComposeDocument, count: number): ComposeDocument =>
  Document(...Array.from({ length: count }, () => document.pages).flat());

const generatedDocument = (count: number): ComposeDocument =>
  Document(
    ...Array.from({ length: count }, (_, index) =>
      Page(
        [
          Heading(`Capítulo ${index + 1} — Execução do contrato`, { fontSize: "subtitle" }),
          Paragraph(
            `A parte contratada apresenta o relatório ${index + 1}, com o acompanhamento das entregas, das pendências e das decisões tomadas durante a reunião de alinhamento.`,
            { textAlign: "justify" },
          ),
          Row(
            [
              Text("ENTREGA", { color: "accent", fontSize: "caption", fontWeight: 700 }),
              Text("STATUS", { color: "accent", fontSize: "caption", fontWeight: 700 }),
              Text("RESPONSÁVEL", { color: "accent", fontSize: "caption", fontWeight: 700 }),
            ],
            { gap: "lg" },
          ),
          ...Array.from({ length: 9 }, (_, row) =>
            Row(
              [
                Text(`Pacote ${row + 1}.${index + 1}`, { grow: 1 }),
                Text(row % 3 === 0 ? "Concluído" : "Em andamento", { color: "muted" }),
                Text(row % 2 === 0 ? "Contratada" : "Contratante", { color: "muted" }),
              ],
              { gap: "lg" },
            ),
          ),
          Paragraph(
            [
              Span("Observações: ", { fontWeight: 700 }),
              `as próximas ações foram registradas em ata e serão acompanhadas até o encerramento do ciclo ${index + 1}. Os valores permanecem inalterados e eventuais aditivos dependem de aprovação formal das partes.`,
            ],
            { textAlign: "justify" },
          ),
        ],
        {
          header: Stack([Text("RELATÓRIO DE ACOMPANHAMENTO"), Rule()], {
            gap: "sm",
            margin: [0, 0, 18, 0],
          }),
          footer: Stack(
            [
              Rule(),
              Row([
                Text("Documento gerado para benchmark", { color: "muted", fontSize: "caption" }),
                Text([PageNumber(), "  /  ", TotalPages()], {
                  color: "muted",
                  fontSize: "caption",
                  textAlign: "right",
                }),
              ]),
            ],
            { gap: "sm", margin: [18, 0, 0, 0] },
          ),
        },
      ),
    ),
  );

const cases = [
  { name: "contract-10", document: contractDocument(10), pages: 10 },
  {
    name: "report-100",
    document: repeated(evidenceDocument(), 100),
    pages: 100,
  },
  { name: "receipt-100", document: repeated(receiptDocument(), 100), pages: 100 },
  { name: "generated-200", document: generatedDocument(200), pages: 200 },
];

const trials = 12;
const round = (value: number) => Math.round(value * 100) / 100;
const median = (values: readonly number[]) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
};
const summarize = (values: readonly number[]) => ({
  min: round(Math.min(...values)),
  median: round(median(values)),
});
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

type Measurement = {
  readonly decodeMs: number;
  readonly encodeMs: number;
  readonly renderMs: number;
  readonly totalMs: number;
  readonly hash: string;
  readonly bytes: number;
  readonly requestBytes: number;
};

const runtime = Layer.merge(composeFileLayer, pdfCoreFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);

const result = await Effect.runPromise(
  Effect.gen(function* () {
    const composeRuntime = yield* ComposeRuntime;
    const core = yield* PdfCore;
    const fonts = yield* composeRuntime.fonts;
    const rows = new Map<string, Measurement[]>();
    const cold: Record<string, number> = {};

    const measured = (document: ComposeDocument) =>
      Effect.gen(function* () {
        const started = performance.now();
        const tree = yield* Schema.decodeUnknownEffect(DocumentSchema)(document);
        const decoded = performance.now();
        const input = yield* encodeComposition(tree, fonts, {});
        const encoded = performance.now();
        const pdf = yield* composeRuntime.render(input);
        const rendered = performance.now();
        return {
          decodeMs: decoded - started,
          encodeMs: encoded - decoded,
          renderMs: rendered - encoded,
          totalMs: rendered - started,
          hash: digest(pdf),
          bytes: pdf.length,
          requestBytes: input.request.length,
        } satisfies Measurement;
      });

    for (const entry of cases) {
      const started = performance.now();
      yield* compose(entry.document);
      cold[entry.name] = round(performance.now() - started);
    }
    for (const roundIndex of Array.from({ length: trials }, (_, index) => index)) {
      for (const offset of Array.from({ length: cases.length }, (_, index) => index)) {
        const entry = cases[(roundIndex + offset) % cases.length];
        if (entry === undefined) return yield* Effect.die("Missing compose benchmark case");
        const measurement = yield* measured(entry.document);
        const existing = rows.get(entry.name) ?? [];
        existing.push(measurement);
        rows.set(entry.name, existing);
      }
    }

    const summary: Record<string, unknown> = {};
    for (const entry of cases) {
      const measurements = rows.get(entry.name) ?? [];
      if (measurements.length !== trials) {
        return yield* Effect.fail(`Missing compose measurements for ${entry.name}`);
      }
      const hashes = new Set(measurements.map((measurement) => measurement.hash));
      if (hashes.size !== 1) {
        return yield* Effect.fail(`Compose output for ${entry.name} is not deterministic`);
      }
      const first = measurements[0];
      if (first === undefined) return yield* Effect.fail(`Missing compose output ${entry.name}`);
      const pdf = yield* compose(entry.document);
      const { pages } = yield* core.inspect(pdf, { text: false, links: false });
      if (pages.length !== entry.pages || digest(pdf) !== first.hash) {
        return yield* Effect.fail(`Compose output for ${entry.name} changed between runs`);
      }
      summary[entry.name] = {
        trials,
        coldMs: cold[entry.name],
        decodeMs: summarize(measurements.map((measurement) => measurement.decodeMs)),
        encodeMs: summarize(measurements.map((measurement) => measurement.encodeMs)),
        renderMs: summarize(measurements.map((measurement) => measurement.renderMs)),
        totalMs: summarize(measurements.map((measurement) => measurement.totalMs)),
        bytes: first.bytes,
        requestBytes: first.requestBytes,
        sha256: first.hash,
        peakRssKiB: process.resourceUsage().maxRSS,
      };
    }
    const sizes = yield* Effect.promise(() =>
      Promise.all(
        ["signature-kit.wasm", "compose.wasm"].map(async (name) => {
          const bytes = await readFile(new URL(`../dist/wasm/${name}`, import.meta.url));
          return { name, bytes: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length };
        }),
      ),
    );
    return { trials, summary, wasm: sizes };
  }).pipe(Effect.provide(runtime), Effect.scoped, Effect.orDie),
);

const label = process.env.SIGNATURE_KIT_BENCH_LABEL ?? "current";
await mkdir(".cache/bench-v2", { recursive: true });
const file = `.cache/bench-v2/compose-${label.replace(/[^a-z0-9.-]/gi, "-")}.json`;
await writeFile(file, JSON.stringify(result, undefined, 2));
console.log(file, JSON.stringify(result.summary));
