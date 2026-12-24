import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, layer } from "@effect/vitest";
import { Effect, Exit, Layer, Schema } from "effect";
import { Digest } from "effect/crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compose,
  detectPhotoFormat,
  Document,
  Image,
  Page,
  Photo,
  PhotoSource,
  photoSource,
  Text,
} from "../../dist/compose.js";
import { Brand, brandTheme } from "../../dist/letterheads.js";
import { Letterhead } from "../../dist/pdf-letterheads.js";
import { component, composeView } from "../../dist/pdf-ui.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { fontLibraryFileLayer } from "../../dist/wasm/fonts.js";

const testLayer = Layer.mergeAll(composeFileLayer, fontLibraryFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);
const installed = (name: string, flag: string) => spawnSync(name, [flag]).status === 0;
const poppler = installed("qpdf", "--version") && installed("pdfimages", "-v");
const magick = installed("magick", "-version");
const fixture = (path: string) =>
  Effect.promise(() => readFile(new URL(`../../../../crates/${path}`, import.meta.url)));

const directory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-photo-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true })),
);

const images = (pdf: Uint8Array) =>
  Effect.gen(function* () {
    const folder = yield* directory;
    const file = join(folder, "photo.pdf");
    yield* Effect.promise(() => writeFile(file, pdf));
    expect(spawnSync("qpdf", ["--check", file], { encoding: "utf8" }).status).toBe(0);
    const listing = spawnSync("pdfimages", ["-list", file], { encoding: "utf8" }).stdout;
    return listing
      .split("\n")
      .slice(2)
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        const [, , type = "", width = "0", height = "0", color = "", , , encoding = ""] = line
          .trim()
          .split(/\s+/);
        return { type, width: Number(width), height: Number(height), color, encoding };
      });
  });

const photoPage = (source: PhotoSource, height: number) =>
  Document(
    Page([
      Photo(source, { fit: "cover", focus: { x: 0.3, y: 0.6 }, dpi: 200, quality: 80 }, { height }),
      Text("Foto"),
    ]),
  );

describe("photo sources", () => {
  it.effect("detects formats from the byte signature", () =>
    Effect.gen(function* () {
      const webp = yield* fixture("compose/tests/fixtures/webp/lossy.webp");
      const jpeg = yield* fixture("pdf/tests/fixtures/photo/cmyk.jpg");
      const png = yield* fixture("pdf/tests/fixtures/photo/palette.png");
      expect([webp, jpeg, png].map((bytes) => detectPhotoFormat(bytes))).toEqual([
        "webp",
        "jpeg",
        "png",
      ]);
      const failure = yield* Effect.flip(photoSource(new TextEncoder().encode("GIF89a")));
      expect(failure.code).toBe("unsupportedImage");
      const decode = Schema.decodeUnknownExit(PhotoSource);
      expect(Exit.isFailure(decode({ bytes: webp, format: "jpeg" }))).toBe(true);
      expect(Exit.isSuccess(decode({ bytes: webp, format: "webp" }))).toBe(true);
    }),
  );
});

layer(testLayer)("photo rendering", (it) => {
  it.effect.skipIf(!poppler)("embeds WebP, CMYK JPEG and 16-bit PNG photos", () =>
    Effect.gen(function* () {
      for (const path of [
        "compose/tests/fixtures/webp/lossy_alpha.webp",
        "pdf/tests/fixtures/photo/cmyk.jpg",
        "pdf/tests/fixtures/photo/ycck.jpg",
        "pdf/tests/fixtures/photo/rgba16_interlaced.png",
      ]) {
        const source = yield* photoSource(yield* fixture(path));
        const pdf = yield* compose(photoPage(source, 20));
        const listed = yield* images(pdf);
        const photo = listed.find((image) => image.type === "image");
        expect(["rgb", "index"]).toContain(photo?.color);
        expect(photo?.width).toBeGreaterThan(0);
      }
    }),
  );

  it.effect("refuses truncated photos", () =>
    Effect.gen(function* () {
      for (const path of [
        "compose/tests/fixtures/webp/lossy.webp",
        "pdf/tests/fixtures/photo/palette.png",
      ]) {
        const { bytes, format } = yield* photoSource(yield* fixture(path));
        const cut = { bytes: bytes.slice(0, bytes.length / 2), format };
        const failure = yield* Effect.flip(compose(photoPage(cut, 20)));
        expect(failure.code).toBe("unsupportedImage");
      }
    }),
  );

  it.effect("prints a JPEG that only lacks its end marker and refuses one cut in half", () =>
    Effect.gen(function* () {
      const { bytes, format } = yield* photoSource(
        yield* fixture("pdf/tests/fixtures/jpeg/color_420.jpg"),
      );
      expect([bytes.at(-2), bytes.at(-1)]).toEqual([0xff, 0xd9]);
      const unmarked = { bytes: bytes.slice(0, -2), format };
      const whole = yield* compose(photoPage({ bytes, format }, 20));
      expect(yield* compose(photoPage(unmarked, 20))).toEqual(whole);
      const image = yield* compose(Document(Page([Image(unmarked.bytes, { width: 40 })])));
      expect(image.length).toBeGreaterThan(unmarked.bytes.length);
      const cut = { bytes: bytes.slice(0, bytes.length / 2), format };
      expect((yield* Effect.flip(compose(photoPage(cut, 20)))).code).toBe("composeFailed");
    }),
  );

  it.effect.skipIf(!poppler)("posterized photos become indexed images", () =>
    Effect.gen(function* () {
      const source = yield* photoSource(yield* fixture("compose/tests/fixtures/webp/lossy.webp"));
      const pdf = yield* compose(
        Document(
          Page([
            Photo(
              source,
              { adjustments: { posterize: 3, tone: ["#10344a", "#e8f2ee"] } },
              { height: 40 },
            ),
          ]),
        ),
      );
      const [photo] = yield* images(pdf);
      expect(photo?.color).toBe("index");
      expect(photo?.encoding).toBe("image");
    }),
  );

  it.effect.skipIf(!poppler || !magick)(
    "resamples a 12 MP photo to a light full-bleed header",
    () =>
      Effect.gen(function* () {
        const folder = yield* directory;
        const file = join(folder, "large.jpg");
        const made = spawnSync(
          "magick",
          [
            "-size",
            "4000x3000",
            "plasma:#1d4e6b-#d9a441",
            "-attenuate",
            "0.4",
            "+noise",
            "Gaussian",
            "-quality",
            "90",
            file,
          ],
          { timeout: 120000 },
        );
        expect(made.status).toBe(0);
        const source = yield* photoSource(yield* Effect.promise(() => readFile(file)));
        const document = Document(
          Page([Text("Proposta")], {
            margins: [0, 0, 0, 0],
            header: Photo(source, { fit: "cover", dpi: 200, quality: 78 }, { height: 85 }),
          }),
        );
        const pdf = yield* compose(document);
        expect(pdf.byteLength).toBeLessThan(200_000);
        const [photo] = yield* images(pdf);
        expect(photo?.width).toBe(1654);
        expect(photo?.height).toBe(236);
      }),
    120_000,
  );

  it.effect.skipIf(!poppler)("the photo letterhead uses the brand photo", () =>
    Effect.gen(function* () {
      const source = yield* photoSource(
        yield* fixture("compose/tests/fixtures/webp/partitions.webp"),
      );
      const brand = yield* Schema.decodeUnknownEffect(Brand)({
        name: "Axen Engenharia e Construções Ltda.",
        colors: { primary: "#10344a" },
        photo: { source, focus: { x: 0.5, y: 0.4 }, credit: "Foto: Axen" },
      });
      const Sheet = component({
        name: "PhotoLetterhead",
        props: Schema.Struct({ brand: Brand }),
        model: Schema.Struct({}),
        message: Schema.Never,
      }).make({
        init: () => ({}),
        update: ($) => $.model,
        view: (h) =>
          h.document(
            Letterhead(h, { design: "photo", brand: h.props.brand }).children(
              h.text.children("Corpo"),
            ),
          ),
      });
      const pdf = yield* composeView(Sheet, { brand }, { theme: brandTheme(brand) });
      const listed = yield* images(pdf);
      expect(listed.some((image) => image.color === "rgb")).toBe(true);
    }),
  );
});
