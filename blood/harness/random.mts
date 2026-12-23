/** Seeded so that a reported case can be produced again. */
export const makeRandom = (seed: number) => {
  const state = { value: seed >>> 0 };
  const next = () => {
    state.value = (state.value + 0x6d2b79f5) >>> 0;
    const a = Math.imul(state.value ^ (state.value >>> 15), state.value | 1);
    const b = a ^ (a + Math.imul(a ^ (a >>> 7), a | 61));
    return (b ^ (b >>> 14)) >>> 0;
  };
  const below = (limit: number) => next() % limit;
  const pick = <A>(items: ReadonlyArray<A>): A => {
    const item = items[below(items.length)];
    if (item === undefined) throw new Error("picked from an empty list");
    return item;
  };
  const bytes = (length: number) => Uint8Array.from({ length }, () => below(256));
  const mutate = (source: Uint8Array): Uint8Array => {
    const kind = below(7);
    const at = source.length === 0 ? 0 : below(source.length);
    const copy = source.slice();
    if (kind === 0) return source.slice(0, at);
    if (kind === 1) return new Uint8Array(Buffer.concat([source, bytes(1 + below(8))]));
    if (kind === 2)
      return new Uint8Array(Buffer.concat([source.slice(0, at), source.slice(at + 1 + below(8))]));
    if (kind === 3)
      return new Uint8Array(
        Buffer.concat([source.slice(0, at), bytes(1 + below(4)), source.slice(at)]),
      );
    if (kind === 4) {
      const early = Math.min(at, below(64));
      copy[early] = below(256);
      return copy;
    }
    if (kind === 5) {
      copy[at] = (copy[at] ?? 0) ^ (1 << below(8));
      return copy;
    }
    return Uint8Array.from(copy, (byte) => (below(40) === 0 ? below(256) : byte));
  };
  return { below, bytes, mutate, next, pick };
};

export type Random = ReturnType<typeof makeRandom>;
