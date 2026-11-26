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

interface StyleableBuilder<out B> {
  readonly class: (...tokens: ReadonlyArray<string | false | null | undefined>) => B;
  readonly style: (style: Record<string, string>) => B;
}

export const sx = <B extends StyleableBuilder<B>, const C extends ReadonlyArray<StyleArg | string>>(
  builder: B,
  ...styles: C
): B => {
  const names: Array<string> = [];
  const compiled: Array<StyleArg> = [];
  for (const style of styles) {
    if (typeof style === "string") names.push(style);
    else compiled.push(style);
  }
  const result = stylex.props(...compiled);
  if (result.className !== undefined && result.className.length > 0) names.push(result.className);
  const styled = names.length > 0 ? builder.class(...names) : builder;
  if (result.style === undefined) return styled;
  const inline: Record<string, string> = {};
  for (const [key, value] of Object.entries(result.style)) {
    if (value !== undefined) inline[key] = String(value);
  }
  return Object.keys(inline).length > 0 ? styled.style(inline) : styled;
};
