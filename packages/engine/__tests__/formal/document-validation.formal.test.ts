import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { reals } from "../../../../tooling/formal/arith.js";
import type { Truth } from "../../../../tooling/formal/arith.js";
import { prove, z3Context } from "../../../../tooling/formal/z3.js";
import { decide, embeddedCaRevocation, signatureLtv } from "../../src/validation/decisions.js";
import { ValidationCode, validationSeverities } from "../../src/validation/report.js";
import type { ValidationRevocation } from "../../src/validation/report.js";
import { reportPolicy } from "../../src/verification-evidence.js";
import type { PdfCoreRevisionChanges } from "../../src/wasm/config.js";

const provenance: ReadonlyArray<ValidationRevocation["origin"]> = [
  undefined,
  "fetched",
  "embedded",
];

it.effect("losing embedded evidence anywhere in the path cannot promote self-containment", () =>
  Effect.gen(function* () {
    const z3 = yield* z3Context;
    const { and, or, not } = reals(z3);
    const maxIntermediates = 8;
    const path = Array.from({ length: maxIntermediates + 2 }, (_, i) => Uint8Array.of(i));
    const embedded = path.map((der) => der.slice());
    const accepted: Truth[] = [];
    const count = z3.Int.const("count");
    const lost = z3.Int.const("lost");
    const after = z3.Int.const("after");
    for (let n = 0; n <= maxIntermediates; n++) {
      const outcomes = new Map<number, boolean>();
      for (let combination = 0; combination < provenance.length ** n; combination++) {
        const links = Array.from({ length: n }, (_, i) => ({
          origin: provenance[Math.floor(combination / provenance.length ** i) % provenance.length],
        }));
        const ca = embeddedCaRevocation(links, embedded, path);
        const missing = links.filter(({ origin }) => origin !== "embedded").length;
        for (const origin of provenance) {
          const leaf: ValidationRevocation = {
            status: "good",
            chain: "checked",
            ...(origin === undefined ? {} : { origin }),
          };
          const result = signatureLtv(true, true, leaf, ca, "B-LT");
          const absent = missing + Number(origin !== "embedded");
          const previous = outcomes.get(absent);
          if (previous !== undefined) expect(result.selfContained).toBe(previous);
          outcomes.set(absent, result.selfContained);
          if (origin === "fetched" || links.some((link) => link.origin === "fetched"))
            expect(result.selfContained).toBe(false);
          expect(signatureLtv(true, true, leaf, ca, "B-LTA").selfContained).toBe(
            result.selfContained,
          );
          if (absent === 0) {
            expect(result.missing).toEqual(["archiveTimestamp"]);
            for (let i = 1; i <= n; i++) {
              const changed = embedded.map((der, j) => (j === i ? Uint8Array.of(99) : der));
              expect(embeddedCaRevocation(links, changed, path)).toBe(false);
              expect(embeddedCaRevocation(links, embedded.slice(0, i), path)).toBe(false);
            }
          }
        }
      }
      expect(outcomes.size).toBe(n + 2);
      for (const [absent, selfContained] of outcomes) {
        if (selfContained) accepted.push(and(count.eq(n), lost.eq(absent)));
      }
    }
    const contained = or(...accepted);
    const reduced = z3.substitute(contained, [lost, after]);
    if (!z3.isBool(reduced))
      throw new Error("Expected a Boolean after substituting the lost evidence count");
    expect(
      yield* prove(
        z3,
        { count, lost, after },
        [
          count.ge(0),
          count.le(maxIntermediates),
          lost.ge(0),
          after.ge(lost),
          after.le(count.add(1)),
        ],
        and(
          contained.eq(lost.eq(0)),
          z3.Implies(reduced, contained),
          z3.Implies(after.gt(0), not(reduced)),
        ),
      ),
    ).toEqual({ _tag: "proved" });
  }).pipe(Effect.scoped),
);

it.effect("DocMDP never permits a visual page edit at any permission level", () =>
  Effect.gen(function* () {
    const z3 = yield* z3Context;
    const { and, or } = reals(z3);
    const permission = z3.Int.const("permission");
    const operation = z3.Int.const("operation");
    const visual = z3.Int.const("visual");
    const levels: ReadonlyArray<1 | 2 | 3> = [1, 2, 3];
    const operations: ReadonlyArray<"added" | "modified" | "removed"> = [
      "added",
      "modified",
      "removed",
    ];
    const violations: Truth[] = [];
    const flagged: Truth[] = [];
    for (const docMdp of levels) {
      for (const [index, change] of operations.entries()) {
        for (const pageContentChanged of [false, true]) {
          const policy = {
            docMdp,
            byteRange: [0, 2, 8, 2],
            fieldName: "S",
            fieldLocks: [],
          } satisfies PdfCoreRevisionChanges["policies"][number];
          const edit = {
            ref: { number: 1, generation: 0 },
            kind: "pageContent",
            change,
            revisionEnd: 12,
            fieldNames: ["S"],
          } satisfies PdfCoreRevisionChanges["changes"][number];
          const result = reportPolicy(
            policy,
            { changes: [edit], pageContentChanged, policies: [policy], fromRevisionIndex: 0 },
            ["S"],
            [{ revisionEnd: 12, fieldName: "S" }],
          );
          const row = and(
            permission.eq(docMdp),
            operation.eq(index),
            visual.eq(Number(pageContentChanged)),
          );
          if (result === undefined) throw new Error("Missing DocMDP decision");
          if (result.violations.includes(edit) && result.permittedChanges.length === 0)
            violations.push(row);
          if (result.pageContentViolation) flagged.push(row);
        }
      }
    }
    expect(
      yield* prove(
        z3,
        { permission, operation, visual },
        [
          permission.ge(1),
          permission.le(3),
          operation.ge(0),
          operation.lt(operations.length),
          visual.ge(0),
          visual.le(1),
        ],
        and(or(...violations), or(...flagged).eq(visual.eq(1))),
      ),
    ).toEqual({ _tag: "proved" });
  }).pipe(Effect.scoped),
);

it.effect("a blocking ETSI issue cannot be masked by another issue", () =>
  Effect.gen(function* () {
    const z3 = yield* z3Context;
    const { and, or } = reals(z3);
    const left = z3.Int.const("left");
    const right = z3.Int.const("right");
    const rank = { info: 0, warning: 1, indeterminate: 2, error: 3 };
    const issues = ValidationCode.literals.map((code) => ({
      code,
      severity: validationSeverities[code],
    }));
    const passed = new Map<number, boolean>();
    for (const a of issues) {
      for (const b of issues) {
        const result = decide([a, b], "signatureIntact");
        const x = rank[a.severity];
        const y = rank[b.severity];
        expect(result).toEqual(decide([x >= y ? a : b], "signatureIntact"));
        const pair = x * 4 + y;
        const previous = passed.get(pair);
        const pass = result.indication === "TOTAL-PASSED";
        if (previous !== undefined) expect(pass).toBe(previous);
        passed.set(pair, pass);
      }
    }
    expect(passed.size).toBe(16);
    expect(
      yield* prove(
        z3,
        { left, right },
        [left.ge(0), right.ge(0), left.le(3), right.le(3)],
        or(
          ...[...passed].flatMap(([pair, pass]) => (pass ? [left.mul(4).add(right).eq(pair)] : [])),
        ).eq(and(left.lt(2), right.lt(2))),
      ),
    ).toEqual({ _tag: "proved" });
  }).pipe(Effect.scoped),
);
