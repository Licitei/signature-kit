import type { Definitions, IconName } from './data';
import { iconDefinitions, untitled } from './catalog';
import { circle, ellipse, g, line, path, polygon, polyline, rect, svg } from '../svg';
export { iconLibraries, type IconLibrary, type IconName } from './catalog';

const shapes = { path, circle, rect, line, polyline, polygon, ellipse };
const geometry = <Msg>(nodes: Definitions[IconName]) =>
  nodes.map(([tag, attrs]) => shapes[tag]<Msg>().attrs(attrs));

/** A licensed source glyph. Returns the `<svg>` builder, so callers can add
 * classes or attributes. Trimmed to the Untitled UI and Lucide sets. */
export function Icon<Msg = never>(
  name: IconName,
  set?: string,
  options: { readonly className?: string } = {},
) {
  const definitions = iconDefinitions[set ?? 'Untitled UI'] ?? untitled;
  return svg<Msg>()
    .attrs({
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    })
    .class(options.className)
    .children(geometry<Msg>(definitions[name]));
}
