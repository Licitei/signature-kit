import { loadImage } from "@napi-rs/canvas";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  documentShell,
  metadataHead,
  ogImagePath,
  ogSection,
  prerenderPaths,
  titleFromHead,
} from "./entry.server";
import { ogImageHeight, ogImageWidth, renderOgImage } from "./og-image";
import { themeBootScript } from "./theme";

const background = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../public/landing/hero-chapada.webp",
);

describe("Open Graph images", () => {
  it("renders a 1200x630 WebP card with a real canvas", async () => {
    const bytes = await Effect.runPromise(
      Effect.promise(() => readFile(background)).pipe(
        Effect.flatMap((source) =>
          renderOgImage(
            { title: "Assinatura digital com certificado A1 | SignatureKit", section: "Docs" },
            source,
          ),
        ),
      ),
    );
    expect(Buffer.from(bytes.subarray(0, 4)).toString("ascii")).toBe("RIFF");
    expect(Buffer.from(bytes.subarray(8, 12)).toString("ascii")).toBe("WEBP");
    const decoded = await loadImage(bytes);
    expect([decoded.width, decoded.height]).toEqual([ogImageWidth, ogImageHeight]);
  }, 20000);

  it("points every prerendered page at its own image next to the HTML", () => {
    const paths = prerenderPaths();
    expect(paths.length).toBeGreaterThan(0);
    const images = new Set(paths.map(ogImagePath));
    expect(images.size).toBe(paths.length);
    for (const page of paths) {
      const head = metadataHead(page, "Título");
      expect(head).toContain(`${ogImagePath(page)}"`);
      expect(head).toContain('name="twitter:card" content="summary_large_image"');
      expect(head).toContain('property="og:image:width" content="1200"');
      expect(head).toContain('property="og:image:height" content="630"');
      expect(ogSection(page).length).toBeGreaterThan(0);
    }
    expect(titleFromHead("<title data-eui>Blog | SignatureKit</title>")).toBe(
      "Blog | SignatureKit",
    );
    expect(ogImagePath("/")).toBe("/index.webp");
    expect(ogImagePath("/blog/post")).toBe("/blog/post.webp");
  });

  it("boots the theme in the head before any stylesheet", () => {
    const html = documentShell({
      html: "",
      head: "",
      state: {},
      htmlAttributes: 'lang="pt-BR"',
      bodyAttributes: "",
      assets: { scripts: ["/app.js"], styles: ["/app.css"], modulePreloads: [] },
    });
    const script = html.indexOf(`<script>${themeBootScript}</script>`);
    expect(script).toBeGreaterThan(html.indexOf("<head>"));
    expect(script).toBeLessThan(html.indexOf('<link rel="stylesheet"'));
    expect(script).toBeLessThan(html.indexOf("@layer theme"));
  });
});
