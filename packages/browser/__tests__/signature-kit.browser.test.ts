import { expect, it } from "vitest";
import { Effect, ManagedRuntime } from "effect";
import { Document, Page, Text } from "@signature-kit/engine/compose";
import { SignatureKit } from "@signature-kit/browser";
import { scoped } from "./scoped.js";

const tools = () => new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });

it("opens, inspects, fits and releases documents through the documents namespace", async () => {
  await using runtime = ManagedRuntime.make(SignatureKit.layer({ workers: tools }));
  const result = await runtime.runPromise(
    Effect.gen(function* () {
      const { documents } = yield* SignatureKit;
      const pdf = yield* documents.compose({
        document: Document(Page([Text("First")]), Page([Text("Last")])),
      });
      const revision = yield* documents.open(pdf, { transfer: false });
      const inspection = yield* documents.inspect(revision.handle);
      const split = yield* documents.fit(pdf, { maxBytes: 100, split: true });
      yield* documents.release(revision.handle);
      const released = yield* Effect.flip(documents.inspect(revision.handle));
      yield* documents.release(revision.handle);
      return { pdf, inspection, split, released };
    }),
  );
  expect(new TextDecoder().decode(result.pdf.subarray(0, 5))).toBe("%PDF-");
  expect(result.inspection.pageCount).toBe(2);
  expect(result.split.achieved).toBe(false);
  expect(result.split.parts).toHaveLength(2);
  for (const part of result.split.parts) {
    expect(part.bytes).toBeInstanceOf(Uint8Array);
    expect(part.bytes.buffer).toBeInstanceOf(ArrayBuffer);
  }
  expect(result.released).toMatchObject({ _tag: "LocalError" });
}, 20000);

it("round trips CSV, XLSX and ZIP bytes through the parsers namespace", async () => {
  await using runtime = ManagedRuntime.make(SignatureKit.layer({ workers: tools }));
  const result = await runtime.runPromise(
    Effect.gen(function* () {
      const { parsers } = yield* SignatureKit;
      const csv = yield* parsers.writeCsv([["id"], ["42"]]);
      const rows = (yield* parsers.parseCsv(csv.slice())).rows;
      const text = (yield* parsers.extractText(csv.slice(), { format: "csv" })).text;
      const workbook = yield* parsers.writeXlsx({
        sheets: [
          {
            name: "Sheet",
            rows: [
              { rowNumber: 1, cells: [{ column: 1, value: { kind: "text", value: "Cell" } }] },
            ],
          },
        ],
      });
      const sheet = (yield* parsers.parseXlsx(workbook)).sheets[0]?.name;
      const zip = yield* parsers.zipCreate([{ name: "items.csv", parts: [csv.slice()] }]);
      const listed = (yield* parsers.zipList(zip.slice())).map(({ name }) => name);
      const entry = yield* parsers.zipReadEntry(zip.slice(), "items.csv");
      const extracted = yield* parsers.zipExtract(zip.slice());
      return { csv, rows, text, sheet, listed, entry, extracted };
    }),
  );
  expect(result.rows).toEqual([["42"]]);
  expect(result.text).toContain("42");
  expect(result.sheet).toBe("Sheet");
  expect(result.listed).toEqual(["items.csv"]);
  expect(result.entry).toEqual(result.csv);
  expect(result.extracted[0]?.bytes).toEqual(result.csv);
}, 20000);

it("streams lifecycle and anonymous telemetry to service subscribers until the runtime is disposed", async () => {
  const runtime = ManagedRuntime.make(
    SignatureKit.layer({ workers: tools, telemetry: { sampleRate: 1 } }),
  );
  const lifecycle: string[] = [];
  const telemetry: string[] = [];
  const retained: string[] = [];
  await runtime.runPromise(
    Effect.gen(function* () {
      const kit = yield* SignatureKit;
      yield* kit.telemetry.subscribe(({ type }) => retained.push(type));
    }).pipe(Effect.scoped),
  );
  const subscriptions = scoped(runtime);
  await subscriptions.run(
    Effect.gen(function* () {
      const kit = yield* SignatureKit;
      yield* kit.lifecycle.subscribe(({ worker, type }) => lifecycle.push(worker + " " + type));
      yield* kit.telemetry.subscribe(({ type }) => telemetry.push(type));
      yield* kit.documents.compose({ document: Document(Page([Text("Events")])) });
    }),
  );
  expect(retained).toEqual([]);
  await runtime.dispose();
  await subscriptions.close().catch(() => undefined);
  expect(lifecycle).toContain("tools worker.disposed");
  expect(telemetry.length).toBeGreaterThan(0);
  expect(telemetry.filter((type) => type.startsWith("worker."))).toEqual([]);
  await expect(runtime.runPromise(Effect.service(SignatureKit))).rejects.toBeDefined();
}, 20000);
