export const formattedCnpj = /^[\dA-Z]{2}\.[\dA-Z]{3}\.[\dA-Z]{3}\/[\dA-Z]{4}-\d{2}$/;
export const compactCnpj = /^[\dA-Z]{12}\d{2}$/;

const digit = (value: string, length: number) => {
  const sum = value
    .slice(0, length)
    .split("")
    .reduce(
      (total, character, index) =>
        total + (character.charCodeAt(0) - 48) * (((length - 1 - index) % 8) + 2),
      0,
    );
  const remainder = sum % 11;
  return remainder < 2 ? 0 : 11 - remainder;
};

export const validCnpjDigits = (value: string) =>
  value[12] === String(digit(value, 12)) && value[13] === String(digit(value, 13));

export const formatCnpj = (value: string): string => {
  const compact = value.trim().replace(/[./\s-]/g, "");
  return compactCnpj.test(compact)
    ? `${compact.slice(0, 2)}.${compact.slice(2, 5)}.${compact.slice(5, 8)}/${compact.slice(8, 12)}-${compact.slice(12)}`
    : value;
};

export const cnpjIssue = (value: string): string | undefined => {
  if (!formattedCnpj.test(value) && !compactCnpj.test(value))
    return "Expected a CNPJ such as 11.222.333/0001-81 or 11222333000181";
  const characters = value.replace(/[./-]/g, "");
  if (/^([0-9A-Z])\1{13}$/.test(characters)) return "A CNPJ cannot repeat a single character";
  return validCnpjDigits(characters) ? undefined : "The CNPJ check digits do not match";
};

export const tryCnpj = (value: string): string | undefined => {
  const trimmed = value.trim();
  return cnpjIssue(trimmed) === undefined ? formatCnpj(trimmed) : undefined;
};
