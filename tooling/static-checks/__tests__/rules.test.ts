import { describe, expect, it, onTestFinished } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Check } from "../src/model";
import { roots } from "../src/config";
import { checks } from "../src/rule-set";
import { schemaContractChecks } from "../src/rules/schema-contracts";
import { errorHandlingChecks } from "../src/rules/error-handling";
import { typeSafetyChecks } from "../src/rules/type-safety";
import { effectBoundaryChecks } from "../src/rules/effect-boundaries";
import { observabilityCatalogChecks } from "../src/rules/observability-catalogs";
import { configChecks } from "../src/rules/config";
import { dependencyChecks } from "../src/rules/dependencies";
import { treeShakingChecks } from "../src/rules/tree-shaking";
import { hasCheckedExtension, shouldSkip } from "../src/filesystem";
import {
  importDeclarationLineMap,
  runDeclarativeChecks,
  runFileDeclarativeChecks,
} from "../src/runner";
import { createCheckContexts } from "../src/source-context";

const expectedChecks = [
  ...schemaContractChecks,
  ...errorHandlingChecks,
  ...typeSafetyChecks,
  ...effectBoundaryChecks,
  ...observabilityCatalogChecks,
  ...configChecks,
  ...dependencyChecks,
  ...treeShakingChecks,
];

const context = (line: string) => {
  const first = createCheckContexts("packages/example/src/index.ts", line)[0];
  if (first === undefined) {
    throw new Error("fixture context missing");
  }
  return first;
};

const anyCheckMatches = (checks: readonly Check[], line: string): boolean =>
  checks.some((check) => check.test(context(line)));

const anyCheckMatchesSource = (checks: readonly Check[], path: string, source: string): boolean => {
  const contexts = createCheckContexts(path, source);
  const sourceFile = contexts[0]?.sourceFile;
  if (sourceFile === undefined) {
    return false;
  }
  const importLines = importDeclarationLineMap(
    contexts.map((item) => item.rawLine),
    sourceFile,
  );
  return contexts.some(
    (item, index) =>
      item.line !== "" &&
      !item.line.startsWith("*") &&
      !item.line.startsWith("//") &&
      checks.some((check) => (!check.ignoreImportLine || !importLines[index]) && check.test(item)),
  );
};

describe("declarative smell rules", () => {
  it("registers every authored check in the composed rule set", () => {
    expect(checks.map((check) => check.message)).toEqual(
      expectedChecks.map((check) => check.message),
    );
  });

  it("rejects instanceof error and cause classification", () => {
    for (const line of [
      "if (cause instanceof Error) return cause.message;",
      "if (cause instanceof DOMException) return cause.name;",
      "if (error instanceof RemoteFailure) return error.code;",
      "if (error instanceof vendor.TransportFault) return error.code;",
      "if (error instanceof ValidationException) return error.code;",
    ]) {
      expect(anyCheckMatches(errorHandlingChecks, line)).toBe(true);
    }
  });

  it("rejects instanceof against any class in library source", () => {
    for (const line of [
      "if (object instanceof PDFNumber) return object.asNumber();",
      "if (value instanceof asn1js.Sequence) return value.valueBlock.value;",
      "const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);",
    ]) {
      expect(anyCheckMatches(errorHandlingChecks, line)).toBe(true);
    }
  });

  it("rejects instanceof through asn1js/pkijs import bindings in library source", () => {
    const path = "packages/engine/src/cms/verify.ts";
    for (const source of [
      'import * as asn1 from "asn1js";\nconst ok = value instanceof asn1.Sequence;',
      'import { Sequence as Seq } from "asn1js";\nconst ok = value instanceof Seq;',
      'import pkijs from "pkijs";\nconst ok =\n  value instanceof\n    pkijs.ExtKeyUsage;',
      'import * as asn1 from "./asn1";\nconst ok = value instanceof asn1.Sequence;',
    ]) {
      expect(anyCheckMatchesSource(errorHandlingChecks, path, source)).toBe(true);
    }
  });

  it("limits the any-class instanceof ban to library source", () => {
    for (const path of [
      "apps/docs/ui/view.ts",
      "tooling/vitest/command.ts",
      "packages/engine/__tests__/value.test.ts",
    ]) {
      expect(
        anyCheckMatchesSource(errorHandlingChecks, path, "const ok = node instanceof HTMLElement;"),
      ).toBe(false);
      expect(
        anyCheckMatchesSource(errorHandlingChecks, path, "const ok = cause instanceof LocalError;"),
      ).toBe(true);
    }
  });

  it("rejects generic cause metadata wrappers", () => {
    expect(
      anyCheckMatches(errorHandlingChecks, "export const safeCauseMetadata = () => ({})"),
    ).toBe(true);
  });

  it("rejects schema issue string laundering", () => {
    expect(anyCheckMatches(errorHandlingChecks, "reason: String(issue),")).toBe(true);
  });

  it("rejects message-only error laundering", () => {
    expect(anyCheckMatches(errorHandlingChecks, "reason: error.message,")).toBe(true);
    expect(anyCheckMatches(errorHandlingChecks, "cause: cause.message,")).toBe(true);
    expect(anyCheckMatches(errorHandlingChecks, "message: unknown.message,")).toBe(true);
    expect(anyCheckMatches(errorHandlingChecks, "issueMessage: String(issue),")).toBe(false);
  });

  it("rejects reason/message fallbacks that launder upstream errors", () => {
    for (const source of [
      "reason: error.reason ?? error.message,",
      "reason: `Invalid: ${error?.reason ?? error?.message}`,",
      "reason: (cause.message || cause.reason),",
      "const reason =\n  error.reason ??\n  error.message;",
    ]) {
      expect(
        anyCheckMatchesSource(errorHandlingChecks, "packages/engine/src/cms/inspect.ts", source),
      ).toBe(true);
    }
    for (const source of [
      "return this.reason ?? defaultMessage;",
      "return this.reason ?? this.message;",
      "reason: error.reason ?? fallbackReason,",
    ]) {
      expect(
        anyCheckMatchesSource(errorHandlingChecks, "packages/engine/src/cms/config.ts", source),
      ).toBe(false);
    }
  });

  it("requires catalog values for domain code, operation, and phase strings", () => {
    for (const line of [
      'code: "document.invalid",',
      'operation: "document.verify",',
      'phase: "DocumentVerification",',
    ]) {
      expect(anyCheckMatches(observabilityCatalogChecks, line)).toBe(true);
    }
  });

  it("allows ordinary names outside observability catalogs", () => {
    expect(anyCheckMatches(observabilityCatalogChecks, 'name: "document.pdf",')).toBe(false);
  });

  it("rejects throwing even a typed SignatureKit error from library code", () => {
    expect(
      anyCheckMatchesSource(
        errorHandlingChecks,
        "packages/example/src/runtime.ts",
        "throw new SignatureKitError({ code: 'invalid' });",
      ),
    ).toBe(true);
  });

  it("rejects try/finally in test files while preserving assertion throws", () => {
    expect(
      anyCheckMatchesSource(
        errorHandlingChecks,
        "packages/example/__tests__/fixture.test.ts",
        "try { await run(); } finally { cleanup(); }",
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        errorHandlingChecks,
        "packages/example/__tests__/fixture.test.ts",
        'throw new Error("expected failure");',
      ),
    ).toBe(false);
  });

  it("requires reasoned Effect run escapes in docs paths", () => {
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "apps/docs/src/hooks.ts",
        `
// effect-boundary: docs event action [allow-run: hook event-action boundary]
const result = await Effect.runPromise(program);
`,
      ),
    ).toBe(false);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "apps/docs/src/hooks.ts",
        `
// effect-boundary: docs event action [allow-run]
const result = await Effect.runPromise(program);
`,
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/engine/src/certificates/signatures.ts",
        `
// effect-boundary: docs event action [allow-run: hook event-action boundary]
const result = await Effect.runPromise(program);
`,
      ),
    ).toBe(true);
  });

  const eventsPath = "packages/engine/src/events.ts";
  const contextImport = 'import { Context } from "effect";\n';
  const listed = '"k", { defaultValue }';
  it.each([
    [
      "listed class",
      `${contextImport}export class SignatureKitEvents extends Context.Reference<Shape>(${listed}) {}`,
    ],
    [
      "listed const",
      `${contextImport}export const SignatureKitEvents = Context.Reference<Shape>(${listed});`,
    ],
    [
      "aliased Context",
      `import { Context as C } from "effect";\nexport const SignatureKitEvents = C.Reference<Shape>(${listed});`,
    ],
    [
      "aliased Reference",
      `import { Reference as Ref } from "effect/Context";\nexport const SignatureKitEvents = Ref<Shape>(${listed});`,
    ],
    [
      "Context namespace",
      `import * as C from "effect/Context";\nexport const SignatureKitEvents = C.Reference<Shape>(${listed});`,
    ],
    [
      "effect namespace",
      `import * as E from "effect";\nexport const SignatureKitEvents = E.Context.Reference<Shape>(${listed});`,
    ],
    [
      "split after extends",
      `${contextImport}export class SignatureKitEvents extends\n  Context.Reference<Shape>(${listed}) {}`,
    ],
    [
      "split after equals",
      `${contextImport}export const SignatureKitEvents =\n  Context\n    .Reference<Shape>(${listed});`,
    ],
    [
      "function-valued annotation",
      `${contextImport}export const SignatureKitEvents: Context.Reference<() => void> = Context.Reference<() => void>(${listed});`,
    ],
    [
      "type-only reference",
      `${contextImport}type Counter = Context.Reference<number>;\nconst read = (value: Context.Reference<number>): typeof Context.Reference => value;\ninterface Wide extends Context.Reference<number> {}`,
    ],
    [
      "type-only import",
      'import type { Reference } from "effect/Context";\ntype Counter = Reference<number>;',
    ],
    [
      "shadowed binding",
      `${contextImport}const build = (Context: Local) => Context.Reference("k");`,
    ],
    ["type-only export", `${contextImport}export type { Context };`],
    ["type-only export specifier", `${contextImport}export { type Context };`],
    ["destructured other member", `${contextImport}const { Service } = Context;`],
    [
      "unrelated module",
      'import { Context } from "./local.js";\nconst value = Context.Reference("k");',
    ],
    [
      "unrelated member",
      `${contextImport}class Probe extends Context.Service<Probe, Shape>()("k") {}`,
    ],
  ])("accepts Context.Reference: %s", (_name, source) => {
    expect(anyCheckMatchesSource(effectBoundaryChecks, eventsPath, source)).toBe(false);
  });

  it.each([
    [
      "unlisted class",
      `${contextImport}export class Other extends Context.Reference<Shape>(${listed}) {}`,
    ],
    ["unlisted const", `${contextImport}const current = Context.Reference<Shape>(${listed});`],
    [
      "aliased Context",
      `import { Context as C } from "effect";\nconst other = C.Reference<Shape>(${listed});`,
    ],
    [
      "aliased Reference",
      `import { Reference as Ref } from "effect/Context";\nconst other = Ref<Shape>(${listed});`,
    ],
    [
      "Context namespace",
      `import * as C from "effect/Context";\nconst other = C.Reference<Shape>(${listed});`,
    ],
    [
      "effect namespace",
      `import * as E from "effect";\nconst other = E.Context.Reference<Shape>(${listed});`,
    ],
    [
      "member on the next line",
      `${contextImport}const other = Context\n  .Reference<Shape>(${listed});`,
    ],
    [
      "second declaration on a listed line",
      `${contextImport}export const SignatureKitEvents = Context.Reference<Shape>(${listed}), other = Context.Reference<Shape>(${listed});`,
    ],
    [
      "second statement on a listed line",
      `${contextImport}export const SignatureKitEvents = Context.Reference<Shape>(${listed}); const other = Context.Reference<Shape>(${listed});`,
    ],
    [
      "nested in a listed default",
      `${contextImport}export const SignatureKitEvents = Context.Reference("k", { defaultValue: () => Context.Reference("n", options) });`,
    ],
    [
      "construction on the import line",
      `import { Context } from "effect"; const other = Context.Reference<Shape>(${listed});`,
    ],
    [
      "listed name in a nested scope",
      `${contextImport}const make = () => {\n  const SignatureKitEvents = Context.Reference<Shape>(${listed});\n  return SignatureKitEvents;\n};`,
    ],
    ["element access", `${contextImport}const other = Context["Reference"]<Shape>(${listed});`],
    [
      "constructor alias",
      `${contextImport}const make = Context.Reference;\nexport const SignatureKitEvents = make<Shape>(${listed});`,
    ],
    [
      "destructured constructor",
      `${contextImport}const { Reference } = Context;\nexport const SignatureKitEvents = Reference<Shape>(${listed});`,
    ],
    [
      "Context.Tag",
      `${contextImport}export class SignatureKitEvents extends Context.Tag("k")<SignatureKitEvents, Shape>() {}`,
    ],
  ])("rejects Context.Reference: %s", (_name, source) => {
    expect(anyCheckMatchesSource(effectBoundaryChecks, eventsPath, source)).toBe(true);
  });

  it.each([
    [
      "destructured",
      'const { Context } = await import("effect");\nconst a = Context.Reference("k");',
    ],
    ["renamed", 'const { Context: C } = await import("effect");\nconst a = C.Reference("k");'],
    ["namespace", 'const E = await import("effect");\nconst a = E.Context.Reference("k");'],
    [
      "submodule",
      'const { Reference } = await import("effect/Context");\nconst a = Reference("k");',
    ],
  ])("rejects Context.Reference from a dynamic import: %s", (_name, source) => {
    expect(anyCheckMatchesSource(effectBoundaryChecks, "apps/docs/ui/probe.ts", source)).toBe(true);
  });

  it.each([
    ["then callback", 'import("effect").then((m) => m.Context.Reference("k"));'],
    [
      "then destructured callback",
      'import("effect").then(({ Context }) => Context.Reference("k"));',
    ],
    [
      "then function expression",
      'import("effect").then(function (m) {\n  return m.Context.Reference("k");\n});',
    ],
    ["then submodule", 'import("effect/Context").then(({ Reference }) => Reference("k"));'],
    ["then submodule namespace", 'import("effect/Context").then((C) => C.Reference("k"));'],
    ["then escaped Context", 'const load = import("effect").then((m) => m.Context);'],
    ["then computed member", 'import("effect").then(({ [key]: C }) => C);'],
    ["awaited member", 'const a = (await import("effect")).Context.Reference("k");'],
    ["awaited submodule", 'const a = (await import("effect/Context")).Reference("k");'],
    ["awaited element access", 'const a = (await import("effect"))["Context"].Reference("k");'],
    [
      "awaited Context alias",
      'const C = (await import("effect")).Context;\nconst a = C.Reference("k");',
    ],
    ["awaited Context passed on", 'register((await import("effect")).Context);'],
    [
      "stored promise then",
      'const p = import("effect");\np.then((m) => m.Context.Reference("k", { defaultValue: () => 0 }));',
    ],
    [
      "stored submodule promise awaited",
      'const p = import("effect/Context");\nconst { Reference } = await p;',
    ],
    ["stored promise passed to then", 'const p = import("effect");\np.then(load);'],
    [
      "Promise.all destructured",
      'const [{ Context }] = await Promise.all([import("effect"), Promise.resolve(1)]);\nContext.Reference("k");',
    ],
    [
      "Promise.all then",
      'Promise.all([Promise.resolve(1), import("effect/Context")]).then(([, C]) => C.Reference("k"));',
    ],
    [
      "Promise.all element access",
      'const loaded = await Promise.all([import("effect")]);\nloaded[0].Context.Reference("k");',
    ],
    [
      "nested computed then",
      'import("effect").then(({ Context: { ["Reference"]: make } }) => make("k"));',
    ],
    [
      "nested computed await",
      'const { Context: { ["Reference"]: make } } = await import("effect");\nmake("k");',
    ],
    [
      "nested const computed key",
      'const key = "Reference";\nconst { Context: { [key]: make } } = await import("effect");\nmake("k");',
    ],
    [
      "nested unresolved computed key",
      'import("effect").then(({ Context: { [key]: make } }) => make("k"));',
    ],
    ["parenthesized specifier", 'const a = (await import(("effect"))).Context.Reference("k");'],
    [
      "const specifier",
      'const name = "effect";\nconst a = (await import(name)).Context.Reference("k");',
    ],
    [
      "this parameter",
      'import("effect").then(function (this: void, m) {\n  return m.Context.Reference("k");\n});',
    ],
    ["awaited computed member", 'const { [key]: C } = await import("effect");'],
  ])("rejects Context.Reference from an unbound dynamic import: %s", (_name, source) => {
    expect(anyCheckMatchesSource(effectBoundaryChecks, "apps/docs/ui/probe.ts", source)).toBe(true);
  });

  it.each([
    ["relative module", 'import("./local.js").then((m) => m.Context.Reference("k"));'],
    ["other promise", 'promise.then((m) => m.Context.Reference("k"));'],
    ["other object", 'const value = registry.Reference("k");'],
    ["awaited other member", 'const value = (await import("effect")).Context.make(Tag, 1);'],
    ["then other member", 'import("effect").then(({ Context }) => Context.make(Tag, 1));'],
    ["then other module member", 'import("effect").then((m) => m.Effect.succeed(1));'],
    [
      "nested other Context member",
      'import("effect").then((m) => {\n  const { Context: { empty } } = m;\n  return empty();\n});',
    ],
    [
      "Promise.all other position",
      'const [{ Context }, other] = await Promise.all([import("effect"), import("./local.js")]);\nother.Context.Reference("k");\nContext.make(Tag, 1);',
    ],
    ["stored promise other member", 'const p = import("effect");\np.then((m) => m.Effect.void);'],
    [
      "this parameter other member",
      'import("effect").then(function (this: void, m) {\n  return m.Effect.void;\n});',
    ],
    ["self-referential binding", 'const a = b;\nconst b = a;\nb.Reference("k");'],
  ])("accepts dynamic imports without Context.Reference: %s", (_name, source) => {
    expect(anyCheckMatchesSource(effectBoundaryChecks, "apps/docs/ui/probe.ts", source)).toBe(
      false,
    );
  });

  it("accepts an awaited Context.Reference in its owner module", () => {
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks.filter((check) => check.message.startsWith("Context.Reference")),
        eventsPath,
        `export const SignatureKitEvents = (await import("effect")).Context.Reference<Shape>(${listed});`,
      ),
    ).toBe(false);
  });

  it("accepts other members of a dynamically imported Context", () => {
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "apps/docs/ui/probe.ts",
        'const { Context } = await import("effect");\nconst value = Context.make(Tag, 1);',
      ),
    ).toBe(false);
  });

  it.each([
    ["rest", "const { Service, ...rest } = Context;"],
    ["computed", "const { [key]: member } = Context;"],
  ])("rejects destructuring Context with a %s member", (_name, source) => {
    expect(
      anyCheckMatchesSource(effectBoundaryChecks, eventsPath, `${contextImport}${source}`),
    ).toBe(true);
  });

  it("rejects a listed Context.Reference name outside its owner module", () => {
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/engine/src/fonts.ts",
        `${contextImport}export class SignatureKitEvents extends Context.Reference<Shape>(${listed}) {}`,
      ),
    ).toBe(true);
  });

  it.each([
    ["packages/engine/src/wasm/promise.ts", true],
    ["packages/engine/src/wasm/node.ts", true],
    ["packages/engine/src/wasm/pdf-core.ts", true],
  ])("forbids library run escapes and restricts Node imports (%s)", (path, flagged) => {
    const run = `
// effect-boundary: promise entry point [allow-run: rejects with the tagged error]
const client = Effect.runPromise(program);
`;
    expect(anyCheckMatchesSource(effectBoundaryChecks, path, run)).toBe(flagged);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        path,
        'import { readFile } from "node:fs/promises";',
      ),
    ).toBe(path !== "packages/engine/src/wasm/node.ts");
  });

  it("requires a reasoned provide marker immediately before a docs provide call", () => {
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "apps/docs/src/hooks.ts",
        `
// effect-boundary: browser worker injection [allow-provide: browser worker layer boundary]
Effect.provide(Layer.empty);
`,
      ),
    ).toBe(false);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "apps/docs/src/hooks.ts",
        `
// effect-boundary: browser worker injection [allow-provide]
Effect.provide(Layer.empty);
`,
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "apps/docs/src/hooks.ts",
        `
// effect-boundary: browser worker injection [allow-provide: browser worker layer boundary]
const program = Effect.void;
Effect.provide(Layer.empty);
`,
      ),
    ).toBe(true);
  });

  it.each([
    "return yield* program.pipe(Effect.provideContext(context));",
    "return yield* program.pipe(Effect.provideServiceEffect(Clock, clock));",
    "return yield* program.pipe(Effect.provideService(Clock, clock));",
  ])("rejects unlisted library provide sites: %s", (source) => {
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/engine/src/certificates/runtime.ts",
        source,
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/engine/src/certificates/runtime.ts",
        `// [allow-provide: library boundary]\n${source}`,
      ),
    ).toBe(true);
  });

  it.each([
    'import { Effect as E } from "effect";\nE.provideContext(context);',
    'import { provideServiceEffect as inject } from "effect/Effect";\ninject(Clock, clock);',
    'import * as Fx from "effect/Effect";\nFx.provideContext(context);',
    'import * as Core from "effect";\nCore.Effect.provideServiceEffect(Clock, clock);',
    'import { Layer as L } from "effect";\nL.provide(layer);',
    'Effect["provideContext"](context);',
    "const provide = Effect.provideServiceEffect;",
  ])("rejects aliased library provide references: %s", (source) => {
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/engine/src/certificates/runtime.ts",
        source,
      ),
    ).toBe(true);
  });

  it.each([
    'import { Effect as E } from "effect";\nE.map(program, f);',
    "inject(Clock, clock);",
    "service.provideContext(context);",
  ])("accepts non-provide references: %s", (source) => {
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/engine/src/certificates/runtime.ts",
        source,
      ),
    ).toBe(false);
  });

  const clientPath = "packages/browser/src/client.ts";
  const connectWorker =
    "const connectWorker = Effect.fnUntraced(function* () {\n  return yield* rpcClient.pipe(Effect.provideContext(context));\n});\n";

  it("accepts only the exact allowlisted client provideContext call site", () => {
    expect(anyCheckMatchesSource(effectBoundaryChecks, clientPath, connectWorker)).toBe(false);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        clientPath,
        `${connectWorker}const extra = program.pipe(Effect.provideServiceEffect(Clock, clock));\n`,
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        clientPath,
        `${connectWorker}const other = program.pipe(Effect.provideContext(context));\n`,
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        clientPath,
        "const connectWorker = Effect.fnUntraced(function* () {\n  yield* program.pipe(Effect.provideContext(context));\n  return yield* rpcClient.pipe(Effect.provideContext(context));\n});\n",
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        clientPath,
        "// connectWorker: Effect.provideContext(context)\nconst other = program.pipe(Effect.provideContext(context));\n",
      ),
    ).toBe(true);
  });

  it("accepts Context.Reference only for an allowlisted default in its owner module", () => {
    const wasmConfig = "packages/engine/src/wasm/config.ts";
    const loadTimeout =
      'import { Context } from "effect";\nexport const WasmLoadTimeout = Context.Reference<Duration.Duration>(\n  "@signature-kit/engine/WasmLoadTimeout",\n  { defaultValue: () => defaultWasmLoadTimeout },\n);\n';
    expect(anyCheckMatchesSource(effectBoundaryChecks, wasmConfig, loadTimeout)).toBe(false);
    expect(
      anyCheckMatchesSource(effectBoundaryChecks, "packages/engine/src/wasm/fonts.ts", loadTimeout),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        wasmConfig,
        'import { Context } from "effect";\nexport const Database = Context.Reference<Database>("Database", {\n  defaultValue: () => Effect.die("missing database"),\n});\n',
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        wasmConfig,
        'import { Context, Effect } from "effect";\nconst timeout = Effect.provideService(program, Context.Reference(key, options), value);\n',
      ),
    ).toBe(true);
    for (const line of [
      'export class Database extends Context.Tag("Database")<Database, Db>() {}',
      'export const Database = Context.GenericTag<Db>("Database");',
      'export class Database extends Effect.Service<Database>()("Database", {}) {}',
    ]) {
      expect(anyCheckMatches(effectBoundaryChecks, line)).toBe(true);
    }
  });

  it("rejects a manual contract without a Schema even when a Context.Reference names it", () => {
    expect(
      anyCheckMatchesSource(
        schemaContractChecks,
        "packages/engine/src/wasm/config.ts",
        'export type LoaderOptions = { readonly timeoutMillis: number };\nexport const WasmLoadTimeout = Context.Reference<LoaderOptions>("loader", {\n  defaultValue: () => ({ timeoutMillis: 30_000 }),\n});\n',
      ),
    ).toBe(true);
  });

  it("ignores allowlist text that only appears in comments or strings", () => {
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        clientPath,
        '// BrowserWorker.layer\nconst label = "RpcClient.layerProtocolWorker";\nconst other = program.pipe(Effect.provide(layer));\n',
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        clientPath,
        "const worker = BrowserWorker.layer(spawn);\nconst other = program.pipe(Effect.provide(worker));\n",
      ),
    ).toBe(false);
  });

  it("rejects deprecated Effect either/effect and dynamic imports in library source", () => {
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/engine/src/certificates/runtime.ts",
        "const result = Effect.either(program);",
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/engine/src/certificates/runtime.ts",
        'const module = import("./runtime-helper");',
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/engine/src/certificates/runtime.ts",
        "const module = import(moduleName);",
      ),
    ).toBe(false);
  });

  it("allows only declared lazy chunk imports at their boundary module", () => {
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/browser/src/observability.ts",
        'const module = import("./observability-otlp.js");',
      ),
    ).toBe(false);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/browser/src/observability.ts",
        'const module = import("./runtime-helper.js");',
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/browser/src/client.ts",
        'const module = import("./observability-otlp.js");',
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/browser/src/client.ts",
        "const module = import(`./observability-otlp.js`);",
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/browser/src/client.ts",
        'const module = import("./observability-otlp.js", {});',
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/browser/src/observability.ts",
        'const module = import("./observability-otlp.js", {});',
      ),
    ).toBe(false);
  });

  it("rejects named Effect escapes and direct Node platform imports only in library source", () => {
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/engine/src/certificates/runtime.ts",
        'import { runPromise } from "effect";\nconst result = runPromise(program);',
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/engine/src/certificates/runtime.ts",
        'import { readFile } from "node:fs/promises";',
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "apps/docs/app/page.ts",
        'import { readFile } from "node:fs/promises";',
      ),
    ).toBe(false);
  });

  it("requires reasoned secret escapes in docs paths", () => {
    expect(
      anyCheckMatchesSource(
        configChecks,
        "apps/docs/src/config.ts",
        `
const CredentialsSchema = Schema.Struct({
  // secret-boundary: UI password import boundary [allow-string-secret: hook event-action boundary]
  password: Schema.String,
});
`,
      ),
    ).toBe(false);
    expect(
      anyCheckMatchesSource(
        configChecks,
        "apps/docs/src/config.ts",
        `
const CredentialsSchema = Schema.Struct({
  // secret-boundary: UI password import boundary [allow-string-secret]
  password: Schema.String,
});
`,
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        configChecks,
        "packages/engine/src/certificates/signatures.ts",
        `
const CredentialsSchema = Schema.Struct({
  // secret-boundary: UI password import boundary [allow-string-secret: hook event-action boundary]
  password: Schema.String,
});
`,
      ),
    ).toBe(true);
  });
  it("accepts reasoned docs directives on the same or the previous line only", () => {
    const docs = "apps/docs/ui/mount.ts";
    for (const source of [
      "const fiber = Effect.runForkWith(context)(effect); // [allow-run: DOM handler boundary]",
      "/* [allow-run: DOM handler boundary] */\nconst fiber = Effect.runForkWith(context)(effect);",
      "/*\n * [allow-run: DOM handler boundary]\n */\nEffect.runPromise(program);",
    ]) {
      expect(anyCheckMatchesSource(effectBoundaryChecks, docs, source)).toBe(false);
    }
    for (const source of [
      "Effect.runForkWith(context)(\n  // [allow-run: DOM handler boundary]\n  effect,\n);",
      "// [allow-run: DOM handler boundary]\n\nEffect.runPromise(program);",
      "// [allow-run:   ]\nEffect.runPromise(program);",
      "// [allow-provide: wrong directive kind]\nEffect.runPromise(program);",
      'const note = "[allow-run: inside a string]"; Effect.runPromise(program);',
    ]) {
      expect(anyCheckMatchesSource(effectBoundaryChecks, docs, source)).toBe(true);
    }
  });

  it("rejects directives outside apps/docs and directives without a reason", async () => {
    const root = await mkdtemp(join(tmpdir(), "signature-kit-directives-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const run = (path: string, source: string) =>
      runFileDeclarativeChecks(join(root, path), source, root);
    expect(
      run("apps/docs/ui/a.ts", "// [allow-provide: docs boundary]\nexport const a = 1;\n"),
    ).toBe(false);
    expect(run("apps/docs/ui/a.ts", "// [allow-provide]\nexport const a = 1;\n")).toBe(true);
    expect(run("apps/docs/ui/a.ts", "// [allow-throw: invented]\nexport const a = 1;\n")).toBe(
      true,
    );
    expect(run("tooling/vitest/a.ts", "// [allow-run: tooling]\nexport const a = 1;\n")).toBe(true);
    expect(
      run("packages/engine/src/a.ts", "// [allow-provide: library]\nexport const a = 1;\n"),
    ).toBe(true);
    expect(
      run(
        "packages/engine/src/wasm/promise.ts",
        "// effect-boundary: promise entry [allow-run: rejects with the tagged error]\nexport const a = 1;\n",
      ),
    ).toBe(true);
    expect(
      run(
        "packages/engine/src/wasm/promise.ts",
        "// [allow-provide: not a run]\nexport const a = 1;\n",
      ),
    ).toBe(true);
  });

  it("scans apps/docs and tooling code but not docs content", async () => {
    expect(roots).toEqual(expect.arrayContaining(["packages", "apps/docs", "tooling"]));
    const root = await mkdtemp(join(tmpdir(), "signature-kit-roots-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "apps/docs/content"), { recursive: true });
    await mkdir(join(root, "apps/docs/ui"), { recursive: true });
    await mkdir(join(root, "tooling/vitest"), { recursive: true });
    await writeFile(join(root, "apps/docs/content/post.mdx"), "Use it as a guide.\n");
    expect(runDeclarativeChecks(root, ["apps/docs/content"])).toBe(false);
    await writeFile(
      join(root, "apps/docs/ui/view.ts"),
      'export const value: import("./types").View = input;\n',
    );
    expect(runDeclarativeChecks(root, ["apps/docs/ui"])).toBe(true);
    await writeFile(
      join(root, "tooling/vitest/run.ts"),
      'export const value: import("./types").Runner = input;\n',
    );
    expect(runDeclarativeChecks(root, ["tooling/vitest"])).toBe(true);
  });

  it("scans package manifests so dependency checks are live", () => {
    expect(hasCheckedExtension("packages/engine/package.json")).toBe(true);
  });

  it("flags public package scripts that shadow inferred TypeScript targets", () => {
    expect(
      anyCheckMatchesSource(
        dependencyChecks,
        "packages/engine/package.json",
        `
{
  "name": "@signature-kit/engine",
  "scripts": {
    "build": "tsc -b tsconfig.json",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "test": "vitest run"
  }
}
`,
      ),
    ).toBe(true);
  });

  it("allows non-TypeScript package scripts and application build scripts", () => {
    expect(
      anyCheckMatchesSource(
        dependencyChecks,
        "packages/engine/package.json",
        `
{
  "name": "@signature-kit/engine",
  "scripts": {
    "test": "vitest run"
  }
}
`,
      ),
    ).toBe(false);
    expect(
      anyCheckMatchesSource(
        dependencyChecks,
        "apps/docs/package.json",
        `
{
  "name": "@signature-kit/docs",
  "scripts": {
    "build": "waku build",
    "types:check": "tsc -p tsconfig.json --noEmit"
  }
}
`,
      ),
    ).toBe(false);
  });

  it("uses stateful comment normalization for multiline blocks", () => {
    expect(
      anyCheckMatchesSource(
        errorHandlingChecks,
        "packages/example/src/comments.ts",
        "/*\nthrow new Error('comment');\ntry {\n}\n*/\nexport const value = true;\n",
      ),
    ).toBe(false);
    expect(
      anyCheckMatchesSource(
        errorHandlingChecks,
        "packages/example/src/runtime.ts",
        "try\n{\n  run();\n}\n",
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        errorHandlingChecks,
        "packages/example/src/runtime.ts",
        "throw\nnew SignatureKitError({ code: 'invalid' });\n",
      ),
    ).toBe(true);
  });

  it("matches exact Effect member calls and named bindings", () => {
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/example/src/runtime.ts",
        'import { runPromise } from "effect";\nclient.runPromise(program);\nEffect.effectfulApi(program);\nEffect.eitherThing(program);\n',
      ),
    ).toBe(false);
    expect(
      anyCheckMatchesSource(
        effectBoundaryChecks,
        "packages/example/src/runtime.ts",
        'import { runPromise } from "effect";\nrunPromise(program);\n',
      ),
    ).toBe(true);
  });

  it("rejects multiline literal arrays and fake schema bindings", () => {
    expect(
      anyCheckMatchesSource(
        schemaContractChecks,
        "packages/example/src/contracts.ts",
        "const StatusCodes = [\n  'pending',\n  'complete',\n];\n",
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        schemaContractChecks,
        "packages/example/src/contracts.ts",
        "export interface ExampleConfig {\n  enabled: boolean;\n}\nconst ExampleConfigSchema = 1;\n",
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        schemaContractChecks,
        "packages/example/src/contracts.ts",
        "export interface ExampleConfig {\n  enabled: boolean;\n}\nconst ExampleConfigSchema = Schema.Struct({ enabled: Schema.Boolean });\n",
      ),
    ).toBe(false);
  });

  it("rejects inline import type annotations", () => {
    expect(
      anyCheckMatchesSource(
        typeSafetyChecks,
        "packages/example/src/runtime.ts",
        'const value: import("@signature-kit/certificates").Certificate = input;\n',
      ),
    ).toBe(true);
    expect(
      anyCheckMatchesSource(
        typeSafetyChecks,
        "packages/example/src/runtime.ts",
        'import type { Certificate } from "@signature-kit/certificates";\nconst value: Certificate = input;\n',
      ),
    ).toBe(false);
  });

  it("selects the local runtime and applies library boundary rules", async () => {
    const root = await mkdtemp(join(tmpdir(), "signature-kit-runtime-selection-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const packagesRoot = "packages";
    const packageRoot = "packages/browser";
    expect(roots).toContain(packagesRoot);
    await mkdir(join(root, packageRoot, "src"), { recursive: true });
    await writeFile(join(root, packageRoot, "src/signing.ts"), "Effect.runPromise(program);\n");
    expect(
      runDeclarativeChecks(
        root,
        roots.filter((path) => path === packagesRoot),
      ),
    ).toBe(true);
    expect(
      runFileDeclarativeChecks(
        join(root, "apps/docs/src/page.ts"),
        "Effect.runPromise(program);\n",
        root,
      ),
    ).toBe(true);
    expect(
      runFileDeclarativeChecks(
        join(root, "apps/docs/src/page.ts"),
        "Effect.runPromise(program); // [allow-run: page boundary]\n",
        root,
      ),
    ).toBe(false);
    expect(
      runFileDeclarativeChecks(
        join(root, packageRoot, "src/signing.ts"),
        "// [allow-run: fixture]\nEffect.runPromise(program);\n",
        root,
      ),
    ).toBe(true);
  });

  it("skips package tooling directories but keeps library sources and tests", () => {
    for (const path of [
      "packages/engine/scripts/generate-font-tables.ts",
      "packages/engine/scripts/generate-corpus.ts",
      "packages/engine/bench/measure-speed.ts",
      "packages/engine/scripts/capture-anchor-goldens.ts",
      "/repo/packages/engine/scripts/render-corpus.ts",
    ]) {
      expect(shouldSkip(path)).toBe(true);
    }
    for (const path of [
      "packages/engine/src/wasm/pdf-core.ts",
      "packages/engine/__tests__/text-anchors-golden.test.ts",
      "packages/engine/src/wasm/scripts/anchors.ts",
      "packages/engine/src/certificates/bench.ts",
    ]) {
      expect(shouldSkip(path)).toBe(false);
    }
  });

  it("skips the vendored docs component library but keeps docs sources", () => {
    expect(shouldSkip("apps/docs/ui/fluid/components/button/index.ts")).toBe(true);
    expect(shouldSkip("/repo/apps/docs/ui/fluid/lib/cn.ts")).toBe(true);
    expect(shouldSkip("apps/docs/ui/tools/badge.ts")).toBe(false);
    expect(shouldSkip("apps/docs/ui/fluid-demo.ts")).toBe(false);
  });

  it("runs fixtures through the declarative entry point", async () => {
    const root = await mkdtemp(join(tmpdir(), "signature-kit-static-"));
    const file = join(root, "packages/example/src/index.ts");
    await mkdir(join(root, "packages/example/src"), { recursive: true });
    await writeFile(
      file,
      "/*\nthrow new Error('comment');\nimport '@signature-kit/unused';\n*/\nexport const value = true;\n",
    );
    expect(runDeclarativeChecks(root, [file])).toBe(false);
    const badFile = join(root, "packages/example/src/bad.ts");
    await writeFile(badFile, "throw\nnew SignatureKitError({ code: 'invalid' });\n");
    expect(runDeclarativeChecks(root, [badFile])).toBe(true);
    await rm(root, { recursive: true, force: true });
  });
});

describe("tree-shaking annotations", () => {
  const path = "packages/engine/src/cms/timestamp.ts";
  it("requires pure annotations on top-level Effect.fn definitions in listed modules", () => {
    for (const source of [
      "export const read = Effect.fn(function* () {});",
      "const decode = Effect.fnUntraced(function* () {});",
      "export const read = /* note */ Effect.fn(function* () {});",
      "export const read = Effect.fn(function* () {}) satisfies Reader;",
      "const decode = (Effect.fnUntraced(function* () {}));",
      "export const read = Effect.fn(function* () {}) as Reader;",
      "export const read = /*#__PURE__*/ (Effect.fn(function* () {}));",
      'export const read = Effect.fn("read")(function* () {});',
    ]) {
      expect(anyCheckMatchesSource(treeShakingChecks, path, source)).toBe(true);
    }
  });

  it("accepts annotated definitions, nested calls and unlisted modules", () => {
    for (const source of [
      "export const read = /*#__PURE__*/ Effect.fn(function* () {});",
      "const decode = /* @__PURE__ */ Effect.fnUntraced(function* () {});",
      "export const make = () => Effect.fn(function* () {});",
      "export const value = Effect.succeed(1);",
      "export const read = /*#__PURE__*/ Effect.fn(function* () {}) satisfies Reader;",
      "const decode = (/*#__PURE__*/ Effect.fnUntraced(function* () {}));",
      "export const read = /*#__PURE__*/ Effect.fn(function* () {}) as Reader;",
      'export const read = /*#__PURE__*/ Effect.fn("read")(function* () {});',
    ]) {
      expect(anyCheckMatchesSource(treeShakingChecks, path, source)).toBe(false);
    }
    expect(
      anyCheckMatchesSource(
        treeShakingChecks,
        "packages/engine/src/engine.ts",
        "export const read = Effect.fn(function* () {});",
      ),
    ).toBe(false);
  });
});
