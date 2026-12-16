import { describe, expect, it } from "vitest";
import { noiseProfile, PixelGrid } from "../../dist/composition/patterns.js";

describe("composition patterns", () => {
  it("keeps the fractal noise profile stable for a seed", () => {
    expect(noiseProfile({ count: 24, levels: 9, seed: 5, reach: 7 })).toEqual([
      5, 5, 6, 4, 5, 5, 4, 5, 5, 4, 3, 3, 4, 6, 6, 6, 6, 3, 3, 3, 2, 3, 2, 2,
    ]);
  });

  it("merges lit runs of a pixel grid into one stroke per run", () => {
    const [shape] = PixelGrid({
      columns: 5,
      rows: 2,
      pitch: 2,
      size: 1,
      color: "#000",
      shape: "square",
      lit: (column, row) => (column + row) % 3 !== 0,
    });
    expect(shape?.kind === "path" ? shape.segments : shape).toEqual([
      { kind: "move", to: [2.5, 1] },
      { kind: "line", to: [5.5, 1] },
      { kind: "move", to: [8.5, 1] },
      { kind: "line", to: [9.5, 1] },
      { kind: "move", to: [0.5, 3] },
      { kind: "line", to: [3.5, 3] },
      { kind: "move", to: [6.5, 3] },
      { kind: "line", to: [9.5, 3] },
    ]);
  });
});
