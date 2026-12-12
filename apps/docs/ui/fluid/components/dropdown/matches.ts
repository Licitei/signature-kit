export const matches = <Item extends { readonly label: string }>(
  items: readonly Item[],
  query: string,
  filter = true,
): readonly Item[] =>
  !filter ? items : items.filter((item) => item.label.toLowerCase().includes(query.toLowerCase()));
