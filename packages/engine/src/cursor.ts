export class Cursor {
  #position: number;

  constructor(position = 0) {
    this.#position = position;
  }

  get position(): number {
    return this.#position;
  }

  advance(count = 1): void {
    this.#position += count;
  }

  moveTo(position: number): void {
    this.#position = position;
  }
}

export const lowerBound = <A>(
  items: ReadonlyArray<A>,
  below: (item: A) => boolean,
  from = 0,
  to = items.length,
): number => {
  if (from >= to) return from;
  const middle = (from + to) >> 1;
  const item = items[middle];
  return item !== undefined && below(item)
    ? lowerBound(items, below, middle + 1, to)
    : lowerBound(items, below, from, middle);
};
