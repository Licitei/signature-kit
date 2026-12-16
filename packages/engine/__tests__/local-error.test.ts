import { describe, expect, it } from "@effect/vitest";
import { Effect, Result, Schema } from "effect";
import {
  LocalError,
  LocalErrorCode,
  LocalErrorMessagesSchema,
  ProtocolMismatchError,
  localErrorMessages,
  protocolMismatchError,
} from "../src/rpc-signing.js";
import { ComposeError } from "../src/composition/config.js";
import { PdfCoreError } from "../src/wasm/config.js";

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

  it.effect("fails Hello with a protocol mismatch narrowed by the wire schema", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(protocolMismatchError);
      expect(error).toBeInstanceOf(LocalError);
      expect(error.code).toBe("protocolMismatch");
      expect(Schema.is(ProtocolMismatchError)(error)).toBe(true);
      expect(Schema.is(ProtocolMismatchError)(new LocalError({ code: "signFailed" }))).toBe(false);
    }),
  );

  it("maps upstream PDF core and compose failures at the decision point", () => {
    const pdf = LocalError.fromPdfCore("pdfRenderFailed")(
      new PdfCoreError({ code: "pdfCore.PAGE_OUT_OF_RANGE" }),
    );
    expect(pdf).toMatchObject({ code: "pdfRenderFailed", pdfCode: "pdfCore.PAGE_OUT_OF_RANGE" });
    expect(pdf).toBeInstanceOf(LocalError);
    const compose = LocalError.fromCompose(
      new ComposeError({ code: "invalidFont", reason: "font bytes are empty" }),
    );
    expect(compose).toMatchObject({
      code: "pdfComposeFailed",
      composeCode: "invalidFont",
      detail: "font bytes are empty",
    });
  });
});
