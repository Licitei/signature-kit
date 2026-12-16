import { absurd } from "effect";
import type {
  ComposeNode,
  Gradient,
  Matrix,
  PathSegment,
  ShapePaint,
  VectorShape,
} from "./schemas.js";
import { color } from "./wire.js";
import type { Wire } from "./wire.js";

type Colors = ReadonlyMap<string, number>;
type Ink = NonNullable<ShapePaint["fill"]>;
type Radii = number | readonly [number, number];

const fits = ["contain", "cover", "stretch"];
const caps = ["butt", "round", "square"];
const joins = ["miter", "round", "bevel"];
const blends = ["normal", "multiply", "screen", "overlay", "darken", "lighten"];

const numbers = (wire: Wire, values: readonly number[]): void => {
  for (const value of values) wire.number(value);
};
const radii = (value: Radii): readonly [number, number] =>
  typeof value === "number" ? [value, value] : value;

function segment(wire: Wire, value: PathSegment): void {
  switch (value.kind) {
    case "move":
    case "line":
      wire.byte(value.kind === "move" ? 0 : 1);
      numbers(wire, value.to);
      break;
    case "cubic":
      wire.byte(2);
      numbers(wire, [...value.control1, ...value.control2, ...value.to]);
      break;
    case "close":
      wire.byte(3);
      break;
    case "quadratic":
      wire.byte(4);
      numbers(wire, [...value.control, ...value.to]);
      break;
    case "arc":
      wire.byte(5);
      numbers(wire, [...radii(value.radius), value.rotation ?? 0, ...value.to]);
      wire.byte((value.largeArc === true ? 1 : 0) | (value.sweep === true ? 2 : 0));
      break;
    default:
      absurd(value);
  }
}

export function segments(wire: Wire, values: readonly PathSegment[]): void {
  wire.word(values.length);
  for (const value of values) segment(wire, value);
}

function gradient(wire: Wire, value: Gradient, colors: Colors): void {
  wire.byte(value.kind === "linear" ? 1 : 2);
  wire.byte((value.units === "user" ? 1 : 0) | (value.transform === undefined ? 0 : 2));
  if (value.transform !== undefined) numbers(wire, value.transform);
  if (value.kind === "linear") numbers(wire, [...value.from, ...value.to, 0, 0]);
  else
    numbers(wire, [
      ...value.center,
      value.radius,
      ...(value.focus ?? value.center),
      value.focusRadius ?? 0,
    ]);
  wire.word(value.stops.length);
  for (const stop of value.stops) {
    wire.number(stop.offset);
    wire.word(color(colors, stop.color));
    wire.number(stop.opacity ?? 1);
  }
}

function ink(wire: Wire, value: Ink, opacity: number, colors: Colors): void {
  if (typeof value === "string") {
    wire.byte(0);
    wire.word(color(colors, value));
  } else gradient(wire, value, colors);
  wire.number(opacity);
}

function paint(wire: Wire, value: ShapePaint, colors: Colors): void {
  const dash = value.dash !== undefined && value.dash.some((length) => length > 0);
  const blend = blends.indexOf(value.blend ?? "normal");
  wire.byte(
    (value.fill === undefined ? 0 : 1) |
      (value.stroke === undefined ? 0 : 2) |
      (value.fillRule === "evenodd" ? 4 : 0) |
      (dash ? 8 : 0) |
      (blend === 0 ? 0 : 16),
  );
  if (value.fill !== undefined) ink(wire, value.fill, value.fillOpacity ?? 1, colors);
  if (value.stroke !== undefined) {
    ink(wire, value.stroke, value.strokeOpacity ?? 1, colors);
    wire.number(value.strokeWidth ?? 1);
    wire.byte(caps.indexOf(value.lineCap ?? "butt"));
    wire.byte(joins.indexOf(value.lineJoin ?? "miter"));
    wire.number(value.miterLimit ?? 10);
  }
  if (dash) {
    wire.word(value.dash.length);
    numbers(wire, value.dash);
    wire.number(value.dashPhase ?? 0);
  }
  if (blend !== 0) wire.byte(blend);
}

function matrix(wire: Wire, value: Matrix): void {
  numbers(wire, value);
}

function shapes(wire: Wire, values: readonly VectorShape[], colors: Colors): void {
  wire.word(values.length);
  for (const value of values) {
    switch (value.kind) {
      case "path":
        wire.byte(0);
        paint(wire, value.paint, colors);
        segments(wire, value.segments);
        break;
      case "rect":
        wire.byte(1);
        paint(wire, value.paint, colors);
        numbers(wire, [...value.origin, ...value.size, ...radii(value.radius ?? 0)]);
        break;
      case "ellipse":
        wire.byte(2);
        paint(wire, value.paint, colors);
        numbers(wire, [...value.center, ...radii(value.radius)]);
        break;
      case "group":
        wire.byte(3);
        wire.byte(
          (value.transform === undefined ? 0 : 1) |
            (value.clip === undefined ? 0 : 2) |
            (value.opacity === undefined ? 0 : 4),
        );
        if (value.transform !== undefined) matrix(wire, value.transform);
        if (value.clip !== undefined) {
          wire.byte(value.clip.rule === "evenodd" ? 1 : 0);
          segments(wire, value.clip.segments);
        }
        if (value.opacity !== undefined) wire.number(value.opacity);
        shapes(wire, value.children, colors);
        break;
      default:
        absurd(value);
    }
  }
}

export function drawing(
  wire: Wire,
  node: Extract<ComposeNode, { kind: "drawing" }>,
  colors: Colors,
): void {
  wire.byte((node.viewBox === undefined ? 0 : 1) | (fits.indexOf(node.fit ?? "contain") << 1));
  if (node.viewBox !== undefined) numbers(wire, node.viewBox);
  shapes(wire, node.shapes, colors);
}
