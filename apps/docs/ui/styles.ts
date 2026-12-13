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

export const cx = (...styles: ReadonlyArray<StyleArg | string>): string => {
  const names: Array<string> = [];
  const compiled: Array<StyleArg> = [];
  for (const style of styles) {
    if (typeof style === "string") names.push(style);
    else compiled.push(style);
  }
  const result = stylex.props(...compiled);
  if (result.className !== undefined && result.className.length > 0) names.push(result.className);
  return names.join(" ");
};
