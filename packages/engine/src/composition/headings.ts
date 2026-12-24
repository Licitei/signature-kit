import { Cursor } from "../cursor.js";

const suffixed = (headings: Map<string, number>, base: string, digits = 1): string => {
  const stem = base.slice(0, 127 - digits);
  const key = `${stem} ${digits}`;
  const index = new Cursor(headings.get(key) ?? 10 ** (digits - 1));
  const end = 10 ** digits;
  while (index.position < end && headings.has(`${stem}-${index.position}`)) index.advance();
  headings.set(key, index.position);
  return index.position < end ? `${stem}-${index.position}` : suffixed(headings, base, digits + 1);
};

export const uniqueHeading = (headings: Map<string, number>, base: string): string => {
  const id = headings.has(base) ? suffixed(headings, base) : base;
  headings.set(id, 0);
  return id;
};
