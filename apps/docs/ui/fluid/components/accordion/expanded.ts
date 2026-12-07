export interface Item {
  readonly value: string;
  readonly label: string;
  readonly content?: string;
  readonly disabled?: boolean;
}
export interface Options {
  readonly items: readonly Item[];
  readonly type?: 'single' | 'multiple';
  readonly collapsible?: boolean;
  readonly defaultValue?: string | readonly string[];
}
export function initialExpanded(options: Options): readonly string[] {
  const defaults =
    options.defaultValue === undefined
      ? []
      : typeof options.defaultValue === 'string'
        ? [options.defaultValue]
        : options.defaultValue;
  const expanded = [...new Set(defaults)].filter((value) =>
    options.items.some((item) => item.value === value),
  );
  return options.type === 'multiple' ? expanded : expanded.slice(0, 1);
}
/** The expanded values after a press on `value`. */
export function toggleExpanded(
  expanded: readonly string[],
  value: string,
  options: Options,
): readonly string[] {
  const item = options.items.find((item) => item.value === value);
  if (!item || item.disabled) return expanded;
  const open = expanded.includes(item.value);
  if (open && options.type !== 'multiple' && options.collapsible === false) return expanded;
  return open
    ? expanded.filter((v) => v !== item.value)
    : options.type === 'multiple'
      ? [...expanded, item.value]
      : [item.value];
}
