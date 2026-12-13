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
    "IBMPlexSerif-Regular.ttf",
    "IBMPlexSerif-Medium.ttf",
    "IBMPlexSerif-SemiBold.ttf",
    "IBMPlexSerif-Bold.ttf",
    "IBMPlexSerif-Italic.ttf",
    "IBMPlexMono-Regular.ttf",
    "IBMPlexMono-Bold.ttf",
    "Geist-Regular.ttf",
    "Geist-Medium.ttf",
    "Geist-SemiBold.ttf",
    "Geist-Bold.ttf",
    "Geist-Italic.ttf",
    "Sacramento-Regular.ttf",
    "MrDafoe-Regular.ttf",
    "Sacramento-OFL.txt",
    "MrDafoe-OFL.txt",
  ].map((name) =>
    copyFile(new URL(`../assets/fonts/${name}`, import.meta.url), new URL(name, out)),
  ),
);
await copyFile(
  new URL("../assets/fonts/OFL.txt", import.meta.url),
  new URL("IBM-Plex-OFL.txt", out),
);
await copyFile(
  new URL("../assets/fonts/Geist-OFL.txt", import.meta.url),
  new URL("Geist-OFL.txt", out),
);
await copyFile(
  new URL("../../../crates/compose/data/HYPHENATION-NOTICE", import.meta.url),
  new URL("HYPHENATION-NOTICE", out),
);
