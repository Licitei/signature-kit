import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Result, Schema } from "effect";
import { ArrayBufferBytes } from "../dist/composition/config.js";
import {
  A1Details,
  LocalError,
  PageIndex,
  RenderedStampOutcome,
  workerPayload,
} from "../dist/contracts/signing.js";
import { PlacementPage, SignaturePlacement } from "../dist/contracts/placement.js";
import { pageIndexSchema } from "../dist/wasm/integers.js";
import {
  ComposeRpcs,
  LocalRpcs,
  ParsersRpcs,
  PdfToolsRpcs,
  SigningRpcs,
  ToolsRpcs,
  ViewerRpcs,
} from "../dist/rpc.js";

const source = fileURLToPath(new URL("../src/", import.meta.url));

const pure = new Set([
  "asn1.ts",
  "byte-input.ts",
  "certificates/config.ts",
  "cms/config.ts",
  "cnpj.ts",
  "composition/colors.ts",
  "composition/config.ts",
  "composition/images.ts",
  "composition/schemas.ts",
  "crypto/config.ts",
  "cursor.ts",
  "locale.ts",
  "network-policy-error.ts",
  "parser-schemas.ts",
  "signatories.ts",
  "stamp-facts.ts",
  "tracing.ts",
  "validation/config.ts",
  "validation/report-options.ts",
  "validation/report.ts",
  "verification-link.ts",
  "vision-errors.ts",
  "wasm/config.ts",
  "wasm/integers.ts",
  "wasm/tool-schemas.ts",
]);

const runtimeImports = (file: string): ReadonlyArray<string> =>
  Array.from(
    readFileSync(file, "utf8").matchAll(
      /^(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+"(\.{1,2}\/[^"]+)\.js"/gms,
    ),
    ([, specifier = ""]) => resolve(dirname(file), `${specifier}.ts`),
  );

const closure = (entries: ReadonlyArray<string>): ReadonlySet<string> => {
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    runtimeImports(file).forEach(visit);
  };
  entries.forEach(visit);
  return seen;
};

const contracts = readdirSync(join(source, "contracts")).map((name) =>
  join(source, "contracts", name),
);

describe("engine contracts", () => {
  it("load no compose, font, resource or WASM implementation modules", () => {
    const reached = [...closure(contracts)].map((file) => relative(source, file));
    const leaks = reached.filter((file) => !file.startsWith("contracts/") && !pure.has(file));
    expect(leaks).toEqual([]);
    expect(reached).toContain("contracts/rpc.ts");
  });

  it("keeps the RPC contract groups disjoint and combined", () => {
    const tags = (group: { readonly requests: ReadonlyMap<string, unknown> }) => [
      ...group.requests.keys(),
    ];
    const parts = [ViewerRpcs, ComposeRpcs, ParsersRpcs, PdfToolsRpcs].map(tags);
    const flat = parts.flat();
    expect(new Set(flat).size).toBe(flat.length);
    expect(tags(ToolsRpcs).sort()).toEqual([...flat].sort());
    expect(tags(LocalRpcs).sort()).toEqual([...tags(SigningRpcs), ...flat].sort());
    expect(tags(ParsersRpcs).every((tag) => tag.startsWith("Parser"))).toBe(true);
  });
});

describe("shared schema owners", () => {
  it("bounds page indexes to the WASM uint32 range at every contract boundary", () => {
    for (const schema of [pageIndexSchema, PageIndex]) {
      expect(Schema.is(schema)(0)).toBe(true);
      expect(Schema.is(schema)(2 ** 32 - 1)).toBe(true);
      expect(Schema.is(schema)(2 ** 32)).toBe(false);
      expect(Schema.is(schema)(-1)).toBe(false);
      expect(Schema.is(schema)(1.5)).toBe(false);
    }
    expect(Schema.is(SignaturePlacement)({ page: 2 ** 32, rect: [0, 0, 1, 1] })).toBe(false);
    const page = { mediaBox: [0, 0, 1, 1], cropBox: [0, 0, 1, 1], rotate: 0 };
    expect(Schema.is(PlacementPage)({ pageIndex: 2 ** 32 - 1, ...page })).toBe(true);
    expect(Schema.is(PlacementPage)({ pageIndex: 2 ** 32, ...page })).toBe(false);
  });

  it("decodes A1 details CPF and CNPJ with the Brazilian field digits", () => {
    const details = {
      holderKind: "e-cpf",
      subjectName: "Holder",
      notBefore: new Date(0),
      notAfter: new Date(1),
      issuerName: "Issuer",
      fingerprintSha256: "0".repeat(64),
      serialNumber: "01",
      cpf: "12345678901",
      cnpj: null,
      organization: null,
    };
    expect(Result.isSuccess(Schema.decodeUnknownResult(A1Details)(details))).toBe(true);
    expect(
      Result.isFailure(Schema.decodeUnknownResult(A1Details)({ ...details, cpf: "1234567890" })),
    ).toBe(true);
  });

  it("rejects SharedArrayBuffer-backed bytes and accepts ArrayBuffer slices", () => {
    const shared = new Uint8Array(new SharedArrayBuffer(4));
    expect(Schema.is(ArrayBufferBytes)(shared)).toBe(false);
    expect(Result.isFailure(Schema.decodeUnknownResult(ArrayBufferBytes)(shared))).toBe(true);
    expect(Schema.is(ArrayBufferBytes)(new Uint8Array(8).subarray(2, 4))).toBe(true);
  });

  it.effect("round-trips a batch stamp Result through structured clone", () =>
    Effect.gen(function* () {
      const codec = Schema.toCodecJson(workerPayload(RenderedStampOutcome));
      const failure = Result.fail(new LocalError({ code: "fieldNotFound" }));
      const wire = structuredClone(yield* Schema.encodeEffect(codec)(failure));
      expect(wire).toEqual({
        _tag: "Failure",
        failure: { _tag: "LocalError", code: "fieldNotFound" },
      });
      const decoded = yield* Schema.decodeUnknownEffect(codec)(wire);
      expect(Result.isFailure(decoded) && decoded.failure).toBeInstanceOf(LocalError);
      expect(Result.isFailure(decoded) && decoded.failure.code).toBe("fieldNotFound");
    }),
  );
});
