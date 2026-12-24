import type { ComposeNode, Style } from "./schemas.js";

type Break = NonNullable<Style["breakBefore"]>;

const empty = (value: unknown): boolean =>
  value === undefined || value === 0 || (Array.isArray(value) && value.every(empty));

const unframed = (style: Style): boolean => {
  const { background, borderColor, borderWidth, margin, opacity, padding } = style;
  const { borderTopWidth, borderRightWidth, borderBottomWidth, borderLeftWidth } = style;
  return (
    (opacity ?? 1) === 1 &&
    [background, borderColor, borderWidth, padding, style.width, style.minWidth, style.maxWidth]
      .concat([borderTopWidth, borderRightWidth, borderBottomWidth, borderLeftWidth])
      .concat(Array.isArray(margin) ? [margin[1], margin[3]] : [margin])
      .every(empty)
  );
};

export const flowing = ({ kind, style }: ComposeNode): boolean =>
  (kind !== "list" || unframed(style)) &&
  style.direction !== "row" &&
  style.keepTogether !== true &&
  (style.rotate ?? 0) === 0 &&
  (style.justify ?? "start") === "start" &&
  (style.align ?? "stretch") === "stretch" &&
  [style.height, style.minHeight, style.maxHeight].every(
    (value) => value === undefined || value === 0,
  );

const nestedIn = (node: ComposeNode): ReadonlyArray<ComposeNode> => {
  if ("children" in node) return node.children;
  if (node.kind === "table") return node.rows;
  return node.kind === "list" ? node.items : [];
};

const firstOf = (
  nodes: ReadonlyArray<ComposeNode>,
  find: (node: ComposeNode) => Break | undefined,
): Break | undefined => {
  for (const node of nodes) {
    const found = find(node);
    if (found !== undefined) return found;
  }
  return undefined;
};

const ownBreak = (node: ComposeNode): Break | undefined =>
  node.kind === "pageBreak" ? undefined : node.style.breakBefore;

const anyBreak = (node: ComposeNode): Break | undefined =>
  ownBreak(node) ?? firstOf(nestedIn(node), anyBreak);

const splits = (node: ComposeNode): boolean =>
  (node.kind === "columns" || node.kind === "table" || node.kind === "list") && flowing(node);

const movedBreak = (node: ComposeNode): Break | undefined =>
  ownBreak(node) ??
  (splits(node) || (node.kind === "view" && flowing(node))
    ? undefined
    : firstOf(nestedIn(node), anyBreak));

const partBreak = (node: ComposeNode) => (node.kind === "list" ? movedBreak : anyBreak);

const breaksPage = (node: ComposeNode): boolean =>
  ownBreak(node) !== undefined ||
  (splits(node) ? firstOf(nestedIn(node), partBreak(node)) : movedBreak(node)) !== undefined;

const withParts = (node: ComposeNode, start: number, end?: number): ComposeNode => {
  if (node.kind === "columns") return { ...node, children: node.children.slice(start, end) };
  if (node.kind === "table") return { ...node, rows: node.rows.slice(start, end) };
  return node.kind === "list"
    ? {
        ...node,
        items: node.items.slice(start, end),
        start: (node.start ?? 1) + start,
        ...(node.markers === undefined ? {} : { markers: node.markers.slice(start, end) }),
      }
    : node;
};

const pageBreak = (breakBefore: Break | undefined): ReadonlyArray<ComposeNode> =>
  breakBefore === undefined ? [] : [{ kind: "pageBreak", style: { breakBefore } }];

export const withPageBreaks = (nodes: ReadonlyArray<ComposeNode>): ReadonlyArray<ComposeNode> =>
  nodes.some(breaksPage)
    ? nodes.flatMap((node) => {
        if (!splits(node)) return [...pageBreak(movedBreak(node)), node];
        const breaks = nestedIn(node).map(partBreak(node));
        breaks[0] = ownBreak(node) ?? breaks[0];
        const starts = breaks.flatMap((found, index) =>
          index === 0 || found !== undefined ? [index] : [],
        );
        return starts.flatMap((start, index) => [
          ...pageBreak(breaks[start]),
          starts.length === 1 ? node : withParts(node, start, starts[index + 1]),
        ]);
      })
    : nodes;

export const enclosed = (node: ComposeNode): ComposeNode =>
  breaksPage(node) ? { kind: "view", style: { direction: "column" }, children: [node] } : node;

export const listItem = (item: ComposeNode): ComposeNode =>
  splits(item) ? enclosed({ ...item, style: { ...item.style, breakBefore: undefined } }) : item;
