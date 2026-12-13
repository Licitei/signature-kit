import { describe, expect, it } from "@effect/vitest";
import { Effect, Result, Schema } from "effect";
import {
  LocalError,
  LocalErrorCode,
  LocalErrorMessagesSchema,
  localErrorMessages,
} from "../src/rpc-signing.js";

describe("LocalError", () => {
  it.effect("ships a complete en-US and pt-BR message catalog", () =>
    Effect.gen(function* () {
      const catalog =
        yield* Schema.decodeUnknownEffect(LocalErrorMessagesSchema)(localErrorMessages);
      for (const code of LocalErrorCode.literals) {
        expect(catalog["en-US"][code]).not.toBe("");
        expect(catalog["pt-BR"][code]).not.toBe("");
      }
      expect(new LocalError({ code: "fieldSigned" }).message).toBe(
        localErrorMessages["en-US"].fieldSigned,
      );
    }),
  );

  it.effect("accepts only catalogued upstream codes", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(LocalError);
      const typed = yield* decode({
        _tag: "LocalError",
        code: "invalidPageIndex",
        pdfCode: "pdfCore.PAGE_OUT_OF_RANGE",
      });
      expect(typed.pdfCode).toBe("pdfCore.PAGE_OUT_OF_RANGE");
      const free = yield* Effect.result(
        decode({ _tag: "LocalError", code: "pdfReadFailed", pdfCode: "page index out of range" }),
      );
      expect(Result.isFailure(free)).toBe(true);
      const check = yield* Effect.result(
        decode({ _tag: "LocalError", code: "selfVerificationFailed", check: "unknown" }),
      );
      expect(Result.isFailure(check)).toBe(true);
    }),
  );
});
