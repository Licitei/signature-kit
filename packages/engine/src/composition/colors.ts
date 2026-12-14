import { Hex } from "effect/encoding";

export const WHITE = "#ffffff";
export const BLACK = "#000000";
const channels = (hex: string) =>
  [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
const linear = (value: number) => {
  const unit = value / 255;
  return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
};
export const relativeLuminance = (hex: string) => {
  const [red = 0, green = 0, blue = 0] = channels(hex).map(linear);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};
export const contrastRatio = (first: string, second: string) => {
  const [light, dark] = [relativeLuminance(first), relativeLuminance(second)].sort(
    (left, right) => right - left,
  );
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
};
export const meetsWcagAA = (foreground: string, background: string, largeText = false) =>
  contrastRatio(foreground, background) >= (largeText ? 3 : 4.5);

export const mixColor = (from: string, to: string, amount: number) => {
  const target = channels(to);
  return `#${Hex.encode(
    Uint8Array.from(channels(from), (value, index) =>
      Math.round(value + ((target[index] ?? value) - value) * amount),
    ),
  )}`;
};
export const legible = (color: string, background: string, minimum: number) => {
  const toward = relativeLuminance(background) > 0.18 ? BLACK : WHITE;
  const step = Array.from({ length: 21 }, (_, index) => index / 20).find(
    (amount) => contrastRatio(mixColor(color, toward, amount), background) >= minimum,
  );
  return mixColor(color, toward, step ?? 1);
};
export const textOn = (background: string, ink: string) => {
  const strong = [WHITE, ink, BLACK].find((color) => contrastRatio(color, background) >= 4.5);
  const chosen =
    strong ??
    (contrastRatio(WHITE, background) >= contrastRatio(BLACK, background) ? WHITE : BLACK);
  const soft = [0.3, 0.25, 0.2, 0.15, 0.1, 0.05, 0]
    .map((amount) => mixColor(chosen, background, amount))
    .find((color) => contrastRatio(color, background) >= 4.5);
  return { strong: chosen, soft: soft ?? chosen };
};
