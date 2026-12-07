import type { Html } from '@effect/ui/html';
import { splitKeys } from './keys';
import { capClass, capsClass, type Tone } from './classes';
export { splitKeys };
export type { Tone };
export interface KeyCapProps {
  readonly tone?: Tone;
  readonly className?: string;
}

/** One key. A lone non-alphanumeric character renders as a glyph. */
export function KeyCap<Msg>(h: Html.H<Msg>, key: string, props: KeyCapProps = {}) {
  const glyph = !/[a-z0-9]/i.test(key);
  return h.kbd
    .class(capClass(props.tone ?? 'default', glyph, props.className))
    .attrs({ 'data-tone': props.tone ?? 'default', 'data-glyph': String(glyph) })
    .children(key);
}

/** A combo such as `mod+k`, or explicit key names with spaces as an array. */
export function KeyCaps<Msg>(
  h: Html.H<Msg>,
  props: KeyCapProps & { readonly keys: string | readonly string[] },
) {
  const keys = typeof props.keys === 'string' ? splitKeys(props.keys) : props.keys;
  return h.span
    .class(capsClass(props.className))
    .children(
      keys.map((key, index) => KeyCap(h, key, { tone: props.tone }).key(`${key}-${index}`)),
    );
}
