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
  PdfSignaturePlacementSpecSchema,
  PdfWidget,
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
  "wasm/pdf-schemas.ts",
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

  it.effect("ships a rendered stamp as an exact ArrayBuffer copy of a slice or shared bytes", () =>
    Effect.gen(function* () {
      const codec = Schema.toCodecJson(workerPayload(RenderedStampOutcome));
      const slice = new Uint8Array(300).fill(7).subarray(100, 200);
      const shared = new Uint8Array(new SharedArrayBuffer(100)).fill(9);
      for (const pdf of [slice, shared]) {
        const signedAt = new Date(0);
        const success = Result.succeed({ appearance: { kind: "stamp" as const, pdf, signedAt } });
        const wire = yield* Schema.encodeEffect(codec)(success);
        shared.fill(1);
        const cloned = structuredClone(wire);
        const decoded = yield* Schema.decodeUnknownEffect(codec)(cloned);
        if (!Result.isSuccess(decoded) || decoded.success.appearance.kind !== "stamp")
          return expect.fail("Expected a rendered stamp.");
        const bytes = decoded.success.appearance.pdf;
        expect(bytes.byteLength).toBe(100);
        expect(bytes.byteOffset).toBe(0);
        expect(bytes.buffer.byteLength).toBe(100);
        expect(Object.prototype.toString.call(bytes.buffer)).toBe("[object ArrayBuffer]");
        expect(Array.from(bytes)).toEqual(
          Array.from({ length: 100 }, () => (pdf === shared ? 9 : 7)),
        );
        expect(decoded.success.appearance.signedAt).toEqual(signedAt);
        shared.fill(9);
      }
    }),
  );

  it("bounds placement and widget page indexes to uint32", () => {
    const text = {
      kind: "text",
      name: "Sign",
      text: "Sign here",
      position: "below",
      size: { width: 10, height: 10 },
    };
    const rect = { kind: "visibleRect", x: 0, y: 0, width: 10, height: 10 };
    const widget = { kind: "visible", rect: [0, 0, 1, 1] };
    for (const [index, valid] of [
      [2 ** 32 - 1, true],
      [2 ** 32, false],
    ] as const) {
      expect(Schema.is(PdfSignaturePlacementSpecSchema)({ ...text, pageIndexes: [index] })).toBe(
        valid,
      );
      expect(Schema.is(PdfSignaturePlacementSpecSchema)({ ...rect, pageIndex: index })).toBe(valid);
      expect(Schema.is(PdfWidget)({ ...widget, page: index })).toBe(valid);
    }
  });
});

describe("LocalError.fromSchemaIssue", () => {
  type Tree = { readonly value: number; readonly children: Readonly<Record<string, Tree>> };
  const Tree: Schema.Codec<Tree> = Schema.Struct({
    value: Schema.Finite,
    children: Schema.Record(
      Schema.String,
      Schema.suspend(() => Tree),
    ),
  });
  class Owner extends Schema.Class<Owner, { readonly brand: unique symbol }>("Owner")({
    labels: Schema.Record(Schema.String, Schema.String),
  }) {}
  const Input = Schema.Struct({
    choice: Schema.Union([
      Schema.Struct({ scores: Schema.Record(Schema.String, Schema.Finite) }),
      Schema.Struct({ name: Schema.String }),
    ]),
    tree: Schema.optional(Tree),
    owner: Schema.optional(Owner),
  });
  const marker = "review-marker@example.invalid";
  const message = (input: unknown) =>
    Effect.runSync(
      Schema.decodeUnknownEffect(Input)(input, { errors: "all", onExcessProperty: "error" }).pipe(
        Effect.flip,
        Effect.map(
          (error) =>
            LocalError.fromSchemaIssue("pdfReadFailed", "DocumentOpenOptions")(error)
              .issueMessage ?? "",
        ),
      ),
    );

  it("keeps declared property names and replaces caller-controlled keys", () => {
    const text = message({
      choice: { scores: { [marker]: "high" } },
      tree: { value: 1, children: { [marker]: { value: "deep", children: {} } } },
      owner: { labels: { [marker]: 7 } },
      [marker]: true,
    });
    expect(text).not.toContain(marker);
    expect(text).toContain('["choice"]["scores"][<key>]');
    expect(text).toContain('["tree"]["children"][<key>]["value"]');
    expect(text).toContain('["owner"]["labels"][<key>]');
    expect(text).toContain("at [<key>]");
  });

  it("never formats input retained with reportInput", () => {
    const Reported = Schema.Struct({
      name: Schema.String.check(Schema.isMinLength(64)),
      count: Schema.Finite,
      kind: Schema.Literals(["a", "b"]),
    });
    const text = Effect.runSync(
      Schema.decodeUnknownEffect(Reported)(
        { name: marker, count: marker, kind: marker, [marker]: marker },
        { errors: "all", onExcessProperty: "error", reportInput: true },
      ).pipe(
        Effect.flip,
        Effect.map(
          (error) =>
            LocalError.fromSchemaIssue("pdfReadFailed", "DocumentOpenOptions")(error)
              .issueMessage ?? "",
        ),
      ),
    );
    expect(text).not.toContain(marker);
    expect(text).toContain('at ["name"]');
    expect(text).toContain('at ["count"]');
    expect(text).toContain('at ["kind"]');
    expect(text).toContain("at [<key>]");
  });

  it("classifies a key by the union member that reported it", () => {
    const Shared = Schema.Union([
      Schema.Record(Schema.String, Schema.Finite),
      Schema.Struct({ total: Schema.String }),
    ]);
    const text = Effect.runSync(
      Schema.decodeUnknownEffect(Shared)({ total: true }, { errors: "all" }).pipe(
        Effect.flip,
        Effect.map(
          (error) =>
            LocalError.fromSchemaIssue("pdfReadFailed", "DocumentOpenOptions")(error)
              .issueMessage ?? "",
        ),
      ),
    );
    expect(text).toContain("at [<key>]");
    expect(text).toContain('at ["total"]');
  });
});
