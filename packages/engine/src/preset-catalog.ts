export const presetCopy = (
  pt: string,
  en: string,
  descriptionPt: string,
  descriptionEn: string,
) => ({
  labels: { "pt-BR": pt, "en-US": en },
  descriptions: { "pt-BR": descriptionPt, "en-US": descriptionEn },
});

export const artCopy = {
  chapada: presetCopy(
    "Chapada",
    "Plateau",
    "Paisagem em tons de terra.",
    "A landscape in earth tones.",
  ),
  horizon: presetCopy(
    "Horizonte pixel",
    "Pixel horizon",
    "Horizonte de pixels em duas cores.",
    "A two-color pixel horizon.",
  ),
  scanline: presetCopy("Varredura", "Scan lines", "Linhas finas de varredura.", "Fine scan lines."),
  stipple: presetCopy(
    "Pontilhismo",
    "Stipple",
    "Sombras formadas por pontos.",
    "Shading built from dots.",
  ),
  bitmap: presetCopy(
    "Bitmap monocor",
    "Monochrome bitmap",
    "Imagem de alto contraste em uma cor.",
    "A high-contrast single-color image.",
  ),
  riso: presetCopy(
    "Risografia",
    "Risograph",
    "Camadas de tinta sobrepostas.",
    "Overlapping layers of ink.",
  ),
  ascii: presetCopy(
    "ASCII",
    "ASCII",
    "Textura feita com caracteres.",
    "A texture made from characters.",
  ),
};

export type PresetEntry<Id extends string> = ReturnType<typeof presetCopy> & {
  readonly id: Id;
  readonly group: "classic" | "art";
};
