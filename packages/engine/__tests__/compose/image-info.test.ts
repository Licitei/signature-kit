import { expect, it } from "@effect/vitest";
import { ManagedRuntime, Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { readFile } from "node:fs/promises";
import { describe } from "vitest";
import { loadImage, readImage, readImageDimensions } from "../../dist/pdf-images.js";
import { localHttpServer } from "../../../../tooling/testing/local-http.js";

const fixture = (path: string) =>
  Effect.promise(() =>
    readFile(new URL(`../../../../crates/${path}`, import.meta.url)).then(
      (buffer) => new Uint8Array(buffer),
    ),
  );

const exifJpeg = (width: number, height: number, orientation: number) => {
  const tiff = [
    0x49,
    0x49,
    0x2a,
    0x00,
    0x08,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x12,
    0x01,
    0x03,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    orientation,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
  ];
  const app1 = [0xff, 0xe1, 0x00, 2 + 6 + tiff.length, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiff];
  const sof = [
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x03,
    ...Array.from({ length: 9 }, () => 0),
  ];
  return new Uint8Array([0xff, 0xd8, ...app1, ...sof, 0xff, 0xd9]);
};

const stall = () => {
  let release = () => {};
  const stalled = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { stalled, release: () => release() };
};

const abortSlowLoad = async (
  baseUrl: string,
  requests: ReadonlyArray<{ readonly pathname: string }>,
) => {
  const controller = new AbortController();
  await using runtime = ManagedRuntime.make(FetchHttpClient.layer);
  const pending = runtime.runPromise(loadImage(`${baseUrl}/slow.png`), {
    signal: controller.signal,
  });
  while (!requests.some(({ pathname }) => pathname === "/slow.png"))
    await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort();
  return pending.then(
    () => "resolved",
    () => "rejected",
  );
};

describe("readImage", () => {
  it.effect("reads PNG, JPEG, EXIF-rotated JPEG and WebP headers", () =>
    Effect.gen(function* () {
      const png = yield* fixture("pdf/tests/fixtures/photo/palette.png");
      const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
      expect(yield* readImage(png)).toEqual({
        bytes: png,
        format: "png",
        width: view.getUint32(16, false),
        height: view.getUint32(20, false),
      });
      const jpeg = yield* fixture("pdf/tests/fixtures/jpeg/color_420.jpg");
      const decoded = yield* readImage(jpeg);
      expect(decoded.format).toBe("jpeg");
      expect(decoded.width).toBeGreaterThan(0);
      expect(readImageDimensions(exifJpeg(300, 100, 1))).toEqual({
        format: "jpeg",
        width: 300,
        height: 100,
      });
      expect(readImageDimensions(exifJpeg(300, 100, 6))).toEqual({
        format: "jpeg",
        width: 100,
        height: 300,
      });
      const webp = yield* fixture("compose/tests/fixtures/webp/extended.webp");
      expect(yield* readImage(webp)).toMatchObject({ format: "webp" });
      const failure = yield* Effect.flip(readImage(new TextEncoder().encode("not an image")));
      expect(failure).toMatchObject({ _tag: "ComposeError", code: "unsupportedImage" });
      expect(readImageDimensions(new Uint8Array([0x89, 0x50]))).toBeUndefined();
      expect(yield* readImage(png)).toMatchObject({ format: "png" });
    }),
  );
});

describe("loadImage", () => {
  it.live("loads bytes, Blobs, data URLs, loaders and local HTTP URLs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const png = yield* fixture("pdf/tests/fixtures/photo/palette.png");
        const server = yield* localHttpServer(async (request) =>
          request.pathname === "/logo.png"
            ? { status: 200, headers: { "content-type": "image/png" }, body: png }
            : { status: 404, body: "missing" },
        );
        const sources = [
          png,
          new Blob([png.slice()]),
          `data:image/png;base64,${Buffer.from(png).toString("base64")}`,
          () => Promise.resolve(png),
          `${server.baseUrl}/logo.png`,
          new URL("/logo.png", server.baseUrl),
        ];
        for (const source of sources) {
          const image = yield* loadImage(source);
          expect(image.format).toBe("png");
          expect(image.bytes).toEqual(png);
        }
        expect(server.requests.map(({ pathname }) => pathname)).toEqual(["/logo.png", "/logo.png"]);
        const missing = yield* Effect.flip(loadImage(`${server.baseUrl}/nope.png`));
        expect(missing).toMatchObject({ code: "assetLoadFailed", status: 404 });
        const local = yield* Effect.flip(loadImage("file:///etc/passwd"));
        expect(local).toMatchObject({ code: "assetLoadFailed" });
        const rejected = yield* Effect.flip(loadImage(() => Promise.reject(new Error("offline"))));
        expect(rejected).toMatchObject({ code: "assetLoadFailed" });
        const text = yield* Effect.flip(loadImage(new Blob(["plain text"])));
        expect(text).toMatchObject({ code: "unsupportedImage" });
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    ),
  );

  it.live("loads with a managed runtime and honors an abort signal", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const png = yield* fixture("pdf/tests/fixtures/photo/palette.png");
        const gate = stall();
        const server = yield* localHttpServer(async (request) => {
          if (request.pathname === "/slow.png") await gate.stalled;
          return { status: 200, headers: { "content-type": "image/png" }, body: png };
        });
        const loaded = yield* loadImage(`${server.baseUrl}/fast.png`).pipe(
          Effect.provide(FetchHttpClient.layer),
        );
        expect(loaded).toMatchObject({ format: "png", bytes: png });
        const outcome = yield* Effect.promise(() => abortSlowLoad(server.baseUrl, server.requests));
        gate.release();
        expect(outcome).toBe("rejected");
      }),
    ),
  );
});
