import { expect, it } from "vitest";
import { commands } from "vitest/browser";
import { Effect } from "effect";
import { Document, Page, Text } from "@signature-kit/engine/compose";
import type { ComposeDocument } from "@signature-kit/engine/compose";
import {
  contractDocument,
  evidenceDocument,
  receiptDocument,
} from "../../../tooling/testing/compose-documents.js";
import { LocalClient, localClientLayer } from "../src/client.js";
import { paintPage } from "../src/viewer.js";

const worker = () => new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });
const references = [
  [
    contractDocument(),
    [
      new URL("../../engine/__tests__/compose/__snapshots__/contract-1.png", import.meta.url),
      new URL("../../engine/__tests__/compose/__snapshots__/contract-2.png", import.meta.url),
    ],
  ],
  [
    evidenceDocument(),
    [new URL("../../engine/__tests__/compose/__snapshots__/report-1.png", import.meta.url)],
  ],
  [
    receiptDocument(),
    [new URL("../../engine/__tests__/compose/__snapshots__/receipt-1.png", import.meta.url)],
  ],
] satisfies ReadonlyArray<readonly [ComposeDocument, readonly URL[]]>;

function difference(reference: ImageData, rendered: ImageData) {
  const { width, height, data: expected } = reference;
  const { data: actual } = rendered;
  const stride = width * 4;
  const interior = (length: number) =>
    Array.from({ length: Math.max(0, length - 2) }, (_, index) => index + 1);
  const columns = interior(width);
  const inkOffsets = interior(height).flatMap((y) =>
    columns
      .map((x) => y * stride + x * 4)
      .filter((offset) => Math.min(expected[offset] ?? 255, actual[offset] ?? 255) < 240),
  );
  const value = (data: Uint8ClampedArray<ArrayBuffer>, offset: number) =>
    ((data[offset - stride] ?? 255) +
      (data[offset + stride] ?? 255) +
      (data[offset - 4] ?? 255) +
      (data[offset + 4] ?? 255) +
      2 * (data[offset] ?? 255)) /
    6;
  const differences = inkOffsets.filter(
    (offset) => Math.abs(value(expected, offset) - value(actual, offset)) > 48,
  ).length;
  expect(inkOffsets.length).toBeGreaterThan(10000);
  return differences / inkOffsets.length;
}

it("registers revisions offline and matches the Poppler rasters", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const snapshots = yield* Effect.forEach(references, ([document, urls]) =>
        Effect.forEach(urls, (url) =>
          Effect.acquireRelease(
            Effect.promise(async () => ({
              image: await createImageBitmap(await (await fetch(url)).blob()),
              url,
            })),
            ({ image }) => Effect.sync(() => image.close()),
          ),
        ).pipe(Effect.map((pages) => ({ document, pages }))),
      );
      const client = yield* LocalClient;
      const warmup = yield* client.composeDocument({ document: Document(Page([Text("Prévia")])) });
      yield* client.releaseDocument(warmup.handle);
      yield* Effect.acquireRelease(
        Effect.promise(() => commands.blockLocalRuntimeNetwork(true)),
        () => Effect.promise(() => commands.blockLocalRuntimeNetwork(false)),
      );

      for (const { document, pages } of snapshots) {
        const revision = yield* client.composeDocument({ document });
        expect((yield* client.inspectPdf(revision.handle)).pageCount).toBe(pages.length);
        for (const [pageIndex, { image, url }] of pages.entries()) {
          const canvas = new OffscreenCanvas(1, 1);
          const actualDimensions = yield* paintPage(canvas, {
            handle: revision.handle,
            pageIndex,
            scale: 110 / 72,
          });
          expect(Math.abs(actualDimensions.width - image.width)).toBeLessThanOrEqual(1);
          expect(Math.abs(actualDimensions.height - image.height)).toBeLessThanOrEqual(1);
          const expectedCanvas = new OffscreenCanvas(canvas.width, canvas.height);
          const expectedContext = expectedCanvas.getContext("2d");
          const actualContext = canvas.getContext("2d");
          if (expectedContext === null || actualContext === null)
            return expect.fail("No 2D context");
          expectedContext.fillStyle = "#fff";
          expectedContext.fillRect(0, 0, canvas.width, canvas.height);
          expectedContext.drawImage(image, 0, 0);
          const distance = difference(
            expectedContext.getImageData(0, 0, canvas.width, canvas.height),
            actualContext.getImageData(0, 0, canvas.width, canvas.height),
          );
          console.info(`${url.pathname.split("/").at(-1)}: ${(distance * 100).toFixed(2)}%`);
          expect(distance, url.pathname).toBeLessThan(0.22);
        }
        yield* client.releaseDocument(revision.handle);
      }
    }).pipe(Effect.scoped, Effect.provide(localClientLayer(worker))),
  );
}, 15000);

it("rejects an over-budget composition at the client with a typed compose error", async () => {
  const bytes = new Uint8Array(48 * 1024 * 1024);
  const error = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* LocalClient;
      return yield* Effect.flip(
        client.composeDocument({
          document: Document(Page([Text("Anexos")])),
          options: {
            attachments: [0, 1, 2].map((index) => ({
              name: `anexo-${index}.bin`,
              bytes,
              mediaType: "application/octet-stream",
            })),
          },
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(localClientLayer(worker))),
  );
  expect(error).toMatchObject({
    _tag: "LocalError",
    code: "pdfComposeFailed",
    composeCode: "invalidDocument",
  });
}, 15000);
