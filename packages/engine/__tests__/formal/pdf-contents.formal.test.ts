import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { reals } from "../../../../tooling/formal/arith.js";
import { prove, z3Context } from "../../../../tooling/formal/z3.js";
import type { PdfCoreSignatureDictionary } from "../../src/wasm/config.js";
import { signaturePartsContents, signedPartsBytes, sliceParts } from "../../src/pdf-contents.js";

it.effect("each chunk advances the slice cursor exactly and preserves every source index", () =>
  Effect.gen(function* () {
    const z3 = yield* z3Context;
    const { min, max, and, ite } = reals(z3);
    const zero = z3.Int.val(0);
    const start = z3.Int.const("start");
    const end = z3.Int.const("end");
    const offset = z3.Int.const("offset");
    const size = z3.Int.const("size");
    const index = z3.Int.const("index");
    const target = z3.Int.const("target");
    const next = offset.add(size);
    const cursor = (at: typeof offset) => target.add(max(zero, min(at, end).sub(start)));
    const lo = max(zero, start.sub(offset));
    const hi = min(size, end.sub(offset));
    const copy = and(next.gt(start), offset.lt(end));
    const count = ite(copy, hi.sub(lo), zero);
    const terms = { start, end, offset, size, index, target };
    const valid = [start.ge(0), end.ge(start), offset.ge(0), size.ge(0), target.ge(0)];
    expect(
      yield* prove(
        z3,
        terms,
        valid,
        and(
          cursor(zero).eq(target),
          count.ge(0),
          cursor(offset).add(count).eq(cursor(next)),
          z3.Implies(next.ge(end), cursor(next).eq(target.add(end).sub(start))),
        ),
      ),
    ).toEqual({ _tag: "proved" });
    expect(
      yield* prove(
        z3,
        terms,
        [...valid, index.ge(offset), index.lt(next)],
        and(
          and(index.ge(start), index.lt(end)).eq(
            and(copy, index.sub(offset).ge(lo), index.sub(offset).lt(hi)),
          ),
          z3.Implies(
            and(index.ge(start), index.lt(end)),
            cursor(offset).add(index.sub(offset).sub(lo)).eq(target.add(index).sub(start)),
          ),
        ),
      ),
    ).toEqual({ _tag: "proved" });
  }).pipe(Effect.scoped),
);

it.effect("ByteRange maps the signed bytes bijectively around the Contents hole", () =>
  Effect.gen(function* () {
    const z3 = yield* z3Context;
    const { and, or, ite } = reals(z3);
    const b1 = z3.Int.const("firstLength");
    const b2 = z3.Int.const("secondStart");
    const b3 = z3.Int.const("secondLength");
    const i = z3.Int.const("index");
    const terms = { b1, b2, b3, i };
    const valid = [b1.ge(0), b2.gt(b1), b3.ge(0), i.ge(0)];
    const source = (j: typeof i) => ite(j.lt(b1), j, j.sub(b1).add(b2));
    const dest = (j: typeof i) => ite(j.lt(b1), j, j.sub(b2).add(b1));
    const signed = (j: typeof i) => or(j.lt(b1), and(j.ge(b2), j.lt(b2.add(b3))));
    expect(
      yield* prove(
        z3,
        terms,
        [...valid, i.lt(b1.add(b3))],
        and(signed(source(i)), dest(source(i)).eq(i)),
      ),
    ).toEqual({ _tag: "proved" });
    expect(
      yield* prove(
        z3,
        terms,
        [...valid, signed(i)],
        and(
          z3.Not(and(i.ge(b1), i.lt(b2))),
          dest(i).ge(0),
          dest(i).lt(b1.add(b3)),
          source(dest(i)).eq(i),
        ),
      ),
    ).toEqual({ _tag: "proved" });
  }).pipe(Effect.scoped),
);

it.effect("all byte partitions agree with contiguous slices, signed ranges and Contents", () =>
  Effect.gen(function* () {
    const pdf = new TextEncoder().encode("AB <0F>\nCD");
    const range: readonly [number, number, number, number] = [0, 2, 8, 2];
    const dictionary: PdfCoreSignatureDictionary = {
      kind: "signature",
      generation: 0,
      objectNumber: 1,
      objectStart: 0,
      unsignedPlaceholder: false,
      byteRangeValues: range,
      contents: { keyStart: 0, valueStart: 3, valueEnd: 7 },
    };
    for (let mask = 0; mask < 2 ** (pdf.length - 1); mask++) {
      const parts = [];
      let from = 0;
      for (let end = 1; end <= pdf.length; end++) {
        if (end === pdf.length || (mask & (1 << (end - 1))) !== 0) {
          parts.push(pdf.subarray(from, end), new Uint8Array());
          from = end;
        }
      }
      for (let start = 0; start <= pdf.length; start++) {
        for (let end = start; end <= pdf.length; end++) {
          expect(sliceParts(parts, start, end)).toEqual(pdf.subarray(start, end));
          if (start < end) {
            expect(signedPartsBytes(parts, [0, start, end, pdf.length - end])).toEqual(
              pdf.filter((_, index) => index < start || index >= end),
            );
          }
        }
      }
      expect(yield* signaturePartsContents(parts, pdf.length, dictionary)).toEqual(
        pdf.subarray(4, 6),
      );
    }
  }),
);
