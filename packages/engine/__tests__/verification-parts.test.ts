import { Cause, Effect, Exit, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  contentEvidence,
  hasNonWhitespaceFrom,
  partsHavePrefix,
} from "../dist/verification-evidence.js";
import { PdfCoreError, PdfCoreErrorCodeValue } from "../dist/wasm/config.js";
import type { PdfCoreErrorCode } from "../dist/wasm/config.js";

describe("byte part comparisons", () => {
  it("compares thousands of one-byte sent parts against one contiguous returned part", () => {
    const bytes = Uint8Array.from({ length: 12_000 }, (_, index) => index & 0xff);
    const sent = Array.from(bytes, (byte) => Uint8Array.of(byte));
    expect(partsHavePrefix(sent, bytes.byteLength, [bytes], bytes.byteLength)).toBe(true);
    const changed = Uint8Array.from(bytes);
    changed[11_999] = 0;
    expect(partsHavePrefix(sent, bytes.byteLength, [changed], changed.byteLength)).toBe(false);
  });

  it("finds content after long whitespace runs across parts", () => {
    const blank = new Uint8Array(128 * 1024).fill(0x20);
    expect(hasNonWhitespaceFrom([blank, Uint8Array.of(0x0a, 0x0d)], 0)).toBe(false);
    expect(hasNonWhitespaceFrom([blank, Uint8Array.of(0x0a, 0x41)], 4)).toBe(true);
    expect(hasNonWhitespaceFrom([Uint8Array.of(0x41), blank], 1)).toBe(false);
    const late = new Uint8Array(200_000).fill(0x0a);
    late[150_000] = 0x80;
    expect(hasNonWhitespaceFrom([late], 70_000)).toBe(true);
    expect(hasNonWhitespaceFrom([late], 150_001)).toBe(false);
  });
});

describe("content evidence faults", () => {
  const evidence = (code: PdfCoreErrorCode) =>
    Effect.runSync(
      Effect.exit(contentEvidence(Effect.fail(new PdfCoreError({ code, reason: code })))),
    );

  it("treats only broken-document faults as missing evidence", () => {
    for (const code of [
      PdfCoreErrorCodeValue.invalidPdf,
      PdfCoreErrorCodeValue.damagedXref,
      PdfCoreErrorCodeValue.incompleteRevision,
    ]) {
      expect(evidence(code)).toEqual(Exit.succeed(Option.none()));
    }
  });

  it("fails resource limits as technical read failures", () => {
    for (const code of [
      PdfCoreErrorCodeValue.limitExceeded,
      PdfCoreErrorCodeValue.memoryExhausted,
    ]) {
      const exit = evidence(code);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit))
        expect(Cause.squash(exit.cause)).toMatchObject({
          _tag: "LocalError",
          code: "pdfReadFailed",
          pdfCode: code,
        });
    }
  });
});
