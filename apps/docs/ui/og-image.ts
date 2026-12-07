import { createCanvas, GlobalFonts, loadImage } from "@napi-rs/canvas";
import type { SKRSContext2D } from "@napi-rs/canvas";
import { createRequire } from "node:module";
import { Effect } from "effect";
import { siteOrigin } from "./site-origin";

const require = createRequire(import.meta.url);

export const ogImageWidth = 1200;
export const ogImageHeight = 630;

export interface OgCard {
  readonly title: string;
  readonly section: string;
}

const registerFonts = Effect.sync(() => {
  if (!GlobalFonts.has("Geist"))
    GlobalFonts.registerFromPath(
      require.resolve("@fontsource-variable/geist/files/geist-latin-wght-normal.woff2"),
      "Geist",
    );
  if (!GlobalFonts.has("Geist Mono"))
    GlobalFonts.registerFromPath(
      require.resolve("@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2"),
      "Geist Mono",
    );
});

const wrapLines = (
  context: SKRSContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): ReadonlyArray<string> => {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter((part) => part !== "")) {
    const candidate = line === "" ? word : `${line} ${word}`;
    if (context.measureText(candidate).width <= maxWidth || line === "") line = candidate;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line !== "") lines.push(line);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = `${kept[maxLines - 1]}…`;
  return kept;
};

const cleanTitle = (title: string) =>
  title
    .replace(/\s*\|\s*SignatureKit$/, "")
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&#39;", "'");

export const renderOgImage = (card: OgCard, background: Uint8Array) =>
  Effect.gen(function* () {
    yield* registerFonts;
    const canvas = createCanvas(ogImageWidth, ogImageHeight);
    const context = canvas.getContext("2d");
    context.fillStyle = "#0a0a0a";
    context.fillRect(0, 0, ogImageWidth, ogImageHeight);
    const image = yield* Effect.promise(() => loadImage(background));
    const scale = Math.max(ogImageWidth / image.width, ogImageHeight / image.height);
    context.imageSmoothingEnabled = false;
    context.filter = "grayscale(1)";
    context.drawImage(
      image,
      (ogImageWidth - image.width * scale) / 2,
      (ogImageHeight - image.height * scale) / 2,
      image.width * scale,
      image.height * scale,
    );
    context.filter = "none";
    const shade = context.createLinearGradient(0, 0, ogImageWidth, 0);
    shade.addColorStop(0, "rgba(10, 10, 10, 0.94)");
    shade.addColorStop(0.62, "rgba(10, 10, 10, 0.86)");
    shade.addColorStop(1, "rgba(10, 10, 10, 0.55)");
    context.fillStyle = shade;
    context.fillRect(0, 0, ogImageWidth, ogImageHeight);

    context.strokeStyle = "#ffffff";
    context.lineWidth = 2.6;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.save();
    context.translate(80, 70);
    context.scale(1.6, 1.6);
    context.beginPath();
    context.moveTo(2, 15);
    context.bezierCurveTo(5, 15, 6, 5, 9, 5);
    context.bezierCurveTo(12, 5, 7, 17, 11, 17);
    context.bezierCurveTo(15, 17, 14, 9, 17, 9);
    context.bezierCurveTo(20, 9, 16, 15, 19, 15);
    context.bezierCurveTo(22, 15, 22, 11, 25, 11);
    context.bezierCurveTo(28, 11, 27, 13, 29, 13);
    context.stroke();
    context.beginPath();
    context.arc(31.5, 13, 2, 0, Math.PI * 2);
    context.fillStyle = "#ffffff";
    context.fill();
    context.restore();

    context.fillStyle = "#ffffff";
    context.font = "600 34px Geist";
    context.textBaseline = "middle";
    context.fillText("SignatureKit", 148, 96);

    context.fillStyle = "rgba(255, 255, 255, 0.7)";
    context.font = "500 26px Geist Mono";
    context.textBaseline = "alphabetic";
    context.fillText(card.section, 80, 300);

    context.fillStyle = "#ffffff";
    context.font = "600 64px Geist";
    const lines = wrapLines(context, cleanTitle(card.title), ogImageWidth - 160, 3);
    lines.forEach((line, index) => context.fillText(line, 80, 380 + index * 74));

    context.fillStyle = "rgba(255, 255, 255, 0.6)";
    context.font = "400 24px Geist";
    context.fillText(new URL(siteOrigin).host, 80, ogImageHeight - 60);

    return yield* Effect.promise(() => canvas.encode("webp", 88));
  });
