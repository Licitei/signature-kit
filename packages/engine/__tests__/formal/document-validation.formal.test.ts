import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { reals } from "../../../../tooling/formal/arith.js";
import type { Truth } from "../../../../tooling/formal/arith.js";
import { prove, z3Context } from "../../../../tooling/formal/z3.js";
import {
  conclusiveRevocation,
  decide,
  embeddedCaRevocation,
  legalLevel,
  profileEvidence,
  signatureLtv,
} from "../../src/validation/decisions.js";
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
          const result = signatureLtv(true, true, leaf, ca, "B-LT", true);
          const absent = missing + Number(origin !== "embedded");
          const previous = outcomes.get(absent);
          if (previous !== undefined) expect(result.selfContained).toBe(previous);
          outcomes.set(absent, result.selfContained);
          if (origin === "fetched" || links.some((link) => link.origin === "fetched"))
            expect(result.selfContained).toBe(false);
          expect(signatureLtv(true, true, leaf, ca, "B-LTA", true).selfContained).toBe(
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

it.effect("only a verified good or revoked OCSP verdict suppresses an available CRL", () =>
  Effect.gen(function* () {
    const z3 = yield* z3Context;
    const { and, or, not } = reals(z3);
    const state = z3.Int.const("state");
    const available = z3.Int.const("available");
    const budget = z3.Int.const("budget");
    const verdicts = [
      { kind: "notChecked" },
      { kind: "embeddedEvidence", ocspCount: 1, crlCount: 0, reasons: ["invalidSignature"] },
      { kind: "verified", source: "ocsp", result: { status: "unknown" } },
      { kind: "verified", source: "ocsp", result: { status: "good" } },
      { kind: "verified", source: "ocsp", result: { status: "revoked", at: new Date(0) } },
    ] as const;
    const resolved = or(
      ...verdicts.flatMap((report, i) => (conclusiveRevocation(report) ? [state.eq(i)] : [])),
    );
    const fallback = and(not(resolved), available.eq(1), budget.gt(0));
    expect(
      yield* prove(
        z3,
        { state, available, budget },
        [state.ge(0), state.lt(verdicts.length), available.ge(0), available.le(1), budget.ge(0)],
        and(
          resolved.eq(or(state.eq(3), state.eq(4))),
          fallback.eq(and(state.lt(3), available.eq(1), budget.ge(1))),
        ),
      ),
    ).toEqual({ _tag: "proved" });
  }).pipe(Effect.scoped),
);

it.effect(
  "losing a chain, policy, archive, TSA or verdict cannot promote an observed B-LTA signature",
  () =>
    Effect.gen(function* () {
      const z3 = yield* z3Context;
      const { and, or } = reals(z3);
      const variables = Array.from({ length: 8 }, (_, i) => z3.Int.const("e" + i));
      const before = z3.Int.const("before");
      const after = z3.Int.const("after");
      const complete: Truth[] = [];
      const qualified: Truth[] = [];
      const assigned: Truth[] = [];
      const longTerm: Truth[] = [];
      for (let mask = 0; mask < 256; mask++) {
        const bit = (i: number) => (mask & (1 << i)) !== 0;
        const trusted = bit(0),
          passed = bit(1),
          policy = bit(2),
          time = bit(3),
          tsa = bit(4),
          leaf = bit(5),
          ca = bit(6),
          archive = bit(7);
        const ltv = signatureLtv(
          trusted,
          time,
          { status: "good", chain: "checked", origin: leaf ? "embedded" : "fetched" },
          ca,
          archive ? "B-LTA" : "B-LT",
          tsa,
        );
        const profile = profileEvidence(
          "B-LTA",
          { oid: "2.16.76.1.7.1.14.1.4", family: "PAdES", kind: "AD-RA" },
          policy,
          true,
          trusted,
          passed,
          time,
          archive,
          ltv,
        );
        const level = legalLevel(passed, trusted, true, profile.complete, time && tsa);
        const row = before.eq(mask);
        if (profile.complete) complete.push(row);
        if (level === "qualified") qualified.push(row);
        if (level !== undefined) assigned.push(row);
        if (profile.verifiedLevel === "B-LTA") longTerm.push(row);
        expect(profile.complete).toBe(profile.missing.length === 0);
      }
      const changed = (claim: Truth) => {
        const result = z3.substitute(claim, [before, after]);
        if (!z3.isBool(result)) throw new Error("Expected a Boolean evidence decision");
        return result;
      };
      const gates = variables.map((variable, i) => {
        const place = 2 ** i;
        return and(variable.eq(before.div(place).mod(2)), after.div(place).mod(2).le(variable));
      });
      const all = or(...complete);
      const high = or(...qualified);
      const any = or(...assigned);
      const lta = or(...longTerm);
      expect(
        yield* prove(
          z3,
          { before, after },
          [before.ge(0), before.lt(256), after.ge(0), after.lt(256), ...gates],
          and(
            all.eq(before.eq(255)),
            high.eq(all),
            z3.Implies(changed(high), high),
            z3.Implies(changed(any), any),
            z3.Implies(changed(lta), lta),
            z3.Implies(
              any,
              and(...variables.filter((_, i) => [0, 1, 3, 4].includes(i)).map((v) => v.eq(1))),
            ),
            z3.Implies(
              lta,
              and(...variables.filter((_, i) => i !== 1 && i !== 2).map((v) => v.eq(1))),
            ),
          ),
        ),
      ).toEqual({ _tag: "proved" });
    }).pipe(Effect.scoped),
);
