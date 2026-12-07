import { copyFile, mkdir, rm } from "node:fs/promises";

const out = new URL("../dist/wasm/", import.meta.url);
await mkdir(out, { recursive: true });
await rm(new URL("compose-fonts.mjs", out), { force: true });
await Promise.all(
  [
    "IBMPlexSans-Regular.ttf",
    "IBMPlexSans-Medium.ttf",
    "IBMPlexSans-Bold.ttf",
    "IBMPlexSans-Italic.otf",
  ].map((name) =>
    copyFile(new URL(`../assets/fonts/${name}`, import.meta.url), new URL(name, out)),
  ),
);
await copyFile(
  new URL("../assets/fonts/OFL.txt", import.meta.url),
  new URL("IBM-Plex-OFL.txt", out),
);
