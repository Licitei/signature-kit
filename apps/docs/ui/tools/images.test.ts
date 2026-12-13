import { describe, expect, it } from "vitest";
import { parsePages } from "./images";

describe("parsePages", () => {
  it("selects every page when the field is blank", () => {
    expect(parsePages("  ", 3)).toEqual([0, 1, 2]);
  });

  it("reads single pages and inclusive ranges in the order given without repeats", () => {
    expect(parsePages("3, 1-2, 2", 4)).toEqual([2, 0, 1]);
  });

  it("rejects pages outside the document and malformed ranges", () => {
    expect(parsePages("0", 3)).toBeNull();
    expect(parsePages("2-4", 3)).toBeNull();
    expect(parsePages("3-1", 3)).toBeNull();
    expect(parsePages("um", 3)).toBeNull();
  });
});
