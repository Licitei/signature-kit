import * as stylex from "@stylexjs/stylex";
import type {
  CompiledStyles,
  InlineStyles,
  StyleXArray,
  Theme,
  VarGroup,
} from "@stylexjs/stylex/lib/types/StyleXTypes";

type StyleArg = StyleXArray<
  | null
  | undefined
  | boolean
  | CompiledStyles
  | Theme<VarGroup<{}>>
  | Readonly<[CompiledStyles, InlineStyles]>
>;

const kebab = (key: string) => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

const resolve = (styles: ReadonlyArray<StyleArg | string>) => {
  const names: Array<string> = [];
  const compiled: Array<StyleArg> = [];
  for (const style of styles) {
    if (typeof style === "string") names.push(style);
    else compiled.push(style);
  }
  const result = stylex.props(...compiled);
  if (result.className !== undefined && result.className.length > 0) names.push(result.className);
  const inline =
    result.style === undefined
      ? ""
      : Object.entries(result.style)
          .flatMap(([key, value]) => (value === undefined ? [] : [`${kebab(key)}: ${String(value)}`]))
          .join("; ");
  return { className: names.join(" "), inline };
};

export const cx = <const C extends ReadonlyArray<StyleArg | string>>(...styles: C): string =>
  resolve(styles).className;

interface AttrBuilder<R> {
  attr(name: string, value: string | undefined): R;
}

export const sx = <
  R,
  B extends AttrBuilder<R>,
  const C extends ReadonlyArray<StyleArg | string>,
>(
  builder: B,
  ...styles: C
): R => {
  const { className, inline } = resolve(styles);
  return builder.attr("class", className);
};
