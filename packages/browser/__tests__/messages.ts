export const findIn = <A>(
  value: unknown,
  match: (value: unknown) => value is A,
  depth = 0,
): A | undefined => {
  if (match(value)) return value;
  if (depth > 8 || typeof value !== "object" || value === null) return undefined;
  for (const entry of Object.values(value)) {
    const found = findIn(entry, match, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
};

const handlePattern =
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const isHandle = (value: unknown): value is string =>
  typeof value === "string" && handlePattern.test(value);
