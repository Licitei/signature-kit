export const formattedCnpj = /^[\dA-Z]{2}\.[\dA-Z]{3}\.[\dA-Z]{3}\/[\dA-Z]{4}-\d{2}$/;
export const compactCnpj = /^[\dA-Z]{12}\d{2}$/;

const digit = (value: string, length: number) => {
  let sum = 0;
  for (let index = 0; index < length; index += 1) {
    sum += (value.charCodeAt(index) - 48) * (((length - 1 - index) % 8) + 2);
  }
  const remainder = sum % 11;
  return remainder < 2 ? 0 : 11 - remainder;
};

export const validCnpjDigits = (value: string) =>
  value[12] === String(digit(value, 12)) && value[13] === String(digit(value, 13));
