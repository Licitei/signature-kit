import {
  Duration,
  Effect,
  Equal,
  Exit,
  Hash,
  Metric,
  Option,
  RcMap,
  Schema,
  Semaphore,
} from "effect";
import type { Scope } from "effect";
import { Digest } from "effect/crypto";
import { fitScale } from "./bitmap-limits.js";
import { buildOffscreenCanvas, scopedOffscreenCanvas } from "./offscreen-canvas.js";
import type { OffscreenCanvasStep } from "./offscreen-canvas.js";

import {
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreOperationValue,
  PdfCoreSchemaNameValue,
  PDF_CORE_DEFAULT_PAGE_IMAGE_TYPE,
  PdfCorePaintOptionsSchema,
  displayListViewport,
} from "@signature-kit/engine/rpc";
import type { PdfCoreDisplayList, PdfCorePaintOptions, Matrix } from "@signature-kit/engine/rpc";

export type PdfCoreCanvasContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type PdfCoreImageSource = ImageBitmap | OffscreenCanvas;
export type PdfCoreDisplayListImages = ReadonlyMap<number, PdfCoreImageSource>;
export type PdfCorePageImage = {
  readonly pageIndex: number;
  readonly width: number;
  readonly height: number;
  readonly image: Blob;
  readonly diagnostics: PdfCoreDisplayList["diagnostics"];
};
export const DisplayListImageCacheOptionsSchema = Schema.Struct({
  maxEntries: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  maxBytes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type DisplayListImageCacheOptions = typeof DisplayListImageCacheOptionsSchema.Type;
export type DisplayListImageCacheStats = {
  readonly entries: number;
  readonly bytes: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
};
export type DisplayListImageCache = {
  readonly acquire: (
    image: ImageOp,
    bytes: Uint8Array,
    maskBytes: Uint8Array | undefined,
    decode: Effect.Effect<Option.Option<PdfCoreImageSource>, PdfCoreError>,
  ) => Effect.Effect<Option.Option<PdfCoreImageSource>, PdfCoreError, Scope.Scope>;
  readonly clear: Effect.Effect<void>;
  readonly stats: Effect.Effect<DisplayListImageCacheStats>;
};

type GradientSpec = {
  readonly radial: boolean;
  readonly extendStart: boolean;
  readonly extendEnd: boolean;
  readonly coords: readonly [number, number, number, number, number, number];
  readonly stops: ReadonlyArray<readonly [number, string]>;
};
type PatternPaint = { readonly gradient: GradientSpec; readonly matrix: Matrix };
type PaintState = {
  ctm: Matrix;
  lineWidth: number;
  fillPattern: PatternPaint | undefined;
  strokePattern: PatternPaint | undefined;
  fillColor: string;
};
type ImageOp = {
  readonly jpeg: boolean;
  readonly maskJpeg: boolean;
  readonly interpolate: boolean;
  readonly matte: readonly [number, number, number] | undefined;
  readonly blob: number;
  readonly width: number;
  readonly height: number;
  readonly mask: number;
  readonly maskWidth: number;
  readonly maskHeight: number;
};

const OP_SAVE = 1;
const OP_RESTORE = 2;
const OP_TRANSFORM = 3;
const OP_PATH = 4;
const OP_FILL = 5;
const OP_STROKE = 6;
const OP_CLIP = 7;
const OP_FILL_COLOR = 8;
const OP_STROKE_COLOR = 9;
const OP_LINE_WIDTH = 10;
const OP_LINE_CAP = 11;
const OP_LINE_JOIN = 12;
const OP_MITER = 13;
const OP_DASH = 14;
const OP_BLEND = 15;
const OP_GLYPH_DEFINE = 16;
const OP_GLYPH = 17;
const OP_TEXT_CLIP = 18;
const OP_TEXT = 19;
const OP_IMAGE = 20;
const OP_SHADE = 21;
const OP_FILL_GRADIENT = 22;
const OP_STROKE_GRADIENT = 23;

const VERB_MOVE = 0;
const VERB_LINE = 1;
const VERB_CUBIC = 2;
const VERB_CLOSE = 3;
const VERB_QUAD = 4;

const NO_BLOB = 0xffff_ffff;
const GLYPH_FILL = 1;
const GLYPH_STROKE = 2;
const GLYPH_CLIP = 4;
const TEXT_SERIF = 1;
const TEXT_MONO = 2;
const TEXT_BOLD = 4;
const TEXT_ITALIC = 8;
const TEXT_FILL = 16;
const TEXT_STROKE = 32;
const TEXT_SIZE = 100;
const MAX_CANVAS_SIDE = 16_384;
const MAX_CANVAS_AREA = 16_384 * 16_384;
const DEFAULT_IMAGE_CACHE_MAX_ENTRIES = 64;
const DEFAULT_IMAGE_CACHE_MAX_BYTES = 16 * 1024 * 1024;

const CAPS: ReadonlyArray<CanvasLineCap> = ["butt", "round", "square"];
const JOINS: ReadonlyArray<CanvasLineJoin> = ["miter", "round", "bevel"];
const BLENDS: ReadonlyArray<GlobalCompositeOperation> = [
  "source-over",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "color-dodge",
  "color-burn",
  "hard-light",
  "soft-light",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
];
const FAMILIES = [
  '"Helvetica Neue", Helvetica, Arial, "Liberation Sans", sans-serif',
  '"Times New Roman", Times, "Liberation Serif", serif',
  '"Courier New", Courier, "Liberation Mono", monospace',
];

const utf8 = new TextDecoder();

const multiply = (first: Matrix, second: Matrix): Matrix => [
  first[0] * second[0] + first[1] * second[2],
  first[0] * second[1] + first[1] * second[3],
  first[2] * second[0] + first[3] * second[2],
  first[2] * second[1] + first[3] * second[3],
  first[4] * second[0] + first[5] * second[2] + second[4],
  first[4] * second[1] + first[5] * second[3] + second[5],
];

const invert = (matrix: Matrix): Matrix | undefined => {
  const [a, b, c, d, e, f] = matrix;
  const determinant = a * d - b * c;
  if (determinant === 0 || !Number.isFinite(determinant)) return undefined;
  return [
    d / determinant,
    -b / determinant,
    -c / determinant,
    a / determinant,
    (c * f - d * e) / determinant,
    (b * e - a * f) / determinant,
  ];
};

const deviceScale = (matrix: Matrix): number =>
  Math.sqrt(Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]));

const rgba = (red: number, green: number, blue: number, alpha: number): string =>
  `rgba(${red},${green},${blue},${alpha / 255})`;

const VERB_COORDS = [2, 2, 6, 0, 4];

class OpReader {
  readonly view: DataView;
  offset = 0;
  failed = false;
  private verbCursor = 0;
  private coordCursor = 0;

  constructor(readonly ops: Uint8Array) {
    this.view = new DataView(ops.buffer, ops.byteOffset, ops.byteLength);
  }

  get done(): boolean {
    return this.failed || this.offset >= this.ops.byteLength;
  }

  claim(length: number): number | undefined {
    const at = this.offset;
    if (this.failed || length < 0 || at + length > this.ops.byteLength) {
      this.failed = true;
      this.offset = this.ops.byteLength;
      return undefined;
    }
    this.offset = at + length;
    return at;
  }

  u8(): number {
    const at = this.claim(1);
    return at === undefined ? 0 : this.view.getUint8(at);
  }

  u32(): number {
    const at = this.claim(4);
    return at === undefined ? 0 : this.view.getUint32(at, true);
  }

  f32(): number {
    const at = this.claim(4);
    return at === undefined ? 0 : this.view.getFloat32(at, true);
  }

  matrix(): Matrix {
    return [this.f32(), this.f32(), this.f32(), this.f32(), this.f32(), this.f32()];
  }

  private coord(): number {
    const at = this.coordCursor;
    this.coordCursor = at + 4;
    return this.view.getFloat32(at, true);
  }

  path(target: CanvasPath | undefined): void {
    const verbCount = this.u32();
    const verbsAt = this.claim(verbCount);
    const coordCount = this.u32();
    const coordsAt = this.claim(coordCount * 4);
    if (verbsAt === undefined || coordsAt === undefined) return;
    const verbEnd = verbsAt + verbCount;
    const coordEnd = coordsAt + coordCount * 4;
    this.verbCursor = verbsAt;
    this.coordCursor = coordsAt;
    while (this.verbCursor < verbEnd) {
      const verb = this.view.getUint8(this.verbCursor);
      this.verbCursor += 1;
      const needed = VERB_COORDS[verb];
      if (needed === undefined || this.coordCursor + needed * 4 > coordEnd) {
        this.failed = true;
        return;
      }
      if (target === undefined) {
        this.coordCursor += needed * 4;
        continue;
      }
      switch (verb) {
        case VERB_MOVE:
          target.moveTo(this.coord(), this.coord());
          break;
        case VERB_LINE:
          target.lineTo(this.coord(), this.coord());
          break;
        case VERB_CUBIC:
          target.bezierCurveTo(
            this.coord(),
            this.coord(),
            this.coord(),
            this.coord(),
            this.coord(),
            this.coord(),
          );
          break;
        case VERB_QUAD:
          target.quadraticCurveTo(this.coord(), this.coord(), this.coord(), this.coord());
          break;
        case VERB_CLOSE:
          target.closePath();
          break;
      }
    }
  }

  skipPath(): void {
    this.path(undefined);
  }

  gradient(withMatrix: boolean): PatternPaint {
    const flags = this.u8();
    const coords: GradientSpec["coords"] = [
      this.f32(),
      this.f32(),
      this.f32(),
      this.f32(),
      this.f32(),
      this.f32(),
    ];
    const matrix: Matrix = withMatrix ? this.matrix() : [1, 0, 0, 1, 0, 0];
    const count = this.u32();
    const stops = Array.from({ length: count }, (): readonly [number, string] => {
      const offset = this.f32();
      const red = this.u8();
      const green = this.u8();
      const blue = this.u8();
      const alpha = this.u8();
      return [
        Number.isFinite(offset) ? Math.min(1, Math.max(0, offset)) : 0,
        rgba(red, green, blue, alpha),
      ];
    });
    return {
      gradient: {
        radial: (flags & 1) !== 0,
        extendStart: (flags & 2) !== 0,
        extendEnd: (flags & 4) !== 0,
        coords,
        stops,
      },
      matrix,
    };
  }

  image(): ImageOp & { readonly alpha: number } {
    const flags = this.u8();
    const alpha = this.u8();
    const blob = this.u32();
    const width = this.u32();
    const height = this.u32();
    const mask = this.u32();
    const maskWidth = this.u32();
    const maskHeight = this.u32();
    const matte: readonly [number, number, number] = [this.u8(), this.u8(), this.u8()];
    this.claim(1);
    return {
      jpeg: (flags & 1) !== 0,
      maskJpeg: (flags & 2) !== 0,
      matte: (flags & 4) !== 0 ? matte : undefined,
      interpolate: (flags & 8) !== 0,
      alpha,
      blob,
      width,
      height,
      mask,
      maskWidth,
      maskHeight,
    };
  }

  skipText(): void {
    this.claim(1 + 24 + 4);
    this.claim(this.u32());
  }
}

const canvasGradient = (
  context: PdfCoreCanvasContext,
  spec: GradientSpec,
): CanvasGradient | undefined => {
  const [first, second, third, fourth, fifth, sixth] = spec.coords;
  if (!spec.coords.every(Number.isFinite)) return undefined;
  const gradient = spec.radial
    ? context.createRadialGradient(
        first,
        second,
        Math.max(0, third),
        fourth,
        fifth,
        Math.max(0, sixth),
      )
    : context.createLinearGradient(first, second, third, fourth);
  if (!spec.extendStart) gradient.addColorStop(0, "rgba(0,0,0,0)");
  for (const [offset, color] of spec.stops) gradient.addColorStop(offset, color);
  if (!spec.extendEnd) gradient.addColorStop(1, "rgba(0,0,0,0)");
  return gradient;
};

const middleColor = (spec: GradientSpec): string =>
  spec.stops[Math.floor(spec.stops.length / 2)]?.[1] ?? "rgba(0,0,0,1)";

export const displayListImageBlobs = (list: PdfCoreDisplayList): ReadonlyArray<ImageOp> => {
  const reader = new OpReader(list.ops);
  const images: Array<ImageOp> = [];
  while (!reader.done) {
    const code = reader.u8();
    switch (code) {
      case OP_SAVE:
      case OP_RESTORE:
      case OP_STROKE:
      case OP_TEXT_CLIP:
        break;
      case OP_FILL:
      case OP_CLIP:
      case OP_LINE_CAP:
      case OP_LINE_JOIN:
      case OP_BLEND:
        reader.claim(1);
        break;
      case OP_FILL_COLOR:
      case OP_STROKE_COLOR:
      case OP_LINE_WIDTH:
      case OP_MITER:
        reader.claim(4);
        break;
      case OP_TRANSFORM:
        reader.claim(24);
        break;
      case OP_PATH:
        reader.skipPath();
        break;
      case OP_GLYPH_DEFINE:
        reader.claim(4);
        reader.skipPath();
        break;
      case OP_GLYPH:
        reader.claim(1 + 4 + 24);
        break;
      case OP_DASH:
        reader.claim(reader.u32() * 4 + 4);
        break;
      case OP_TEXT:
        reader.skipText();
        break;
      case OP_IMAGE:
        images.push(reader.image());
        break;
      case OP_SHADE:
        reader.gradient(false);
        break;
      case OP_FILL_GRADIENT:
      case OP_STROKE_GRADIENT:
        reader.gradient(true);
        break;
      default:
        return images;
    }
  }
  return images;
};

export const paintDisplayList = (
  context: PdfCoreCanvasContext,
  list: PdfCoreDisplayList,
  images: PdfCoreDisplayListImages,
  scale: number = list.scale,
): Effect.Effect<PdfCoreDisplayList["diagnostics"], PdfCoreError> =>
  Effect.try({
    try: () => paintOps(context, list, images, scale),
    catch: () =>
      new PdfCoreError({
        code: PdfCoreErrorCodeValue.paintFailed,
        operation: PdfCoreOperationValue.paint,
        reason: "The page display list could not be painted.",
      }),
  }).pipe(
    Effect.filterOrFail(
      (diagnostics) => diagnostics !== undefined,
      () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.paintFailed,
          operation: PdfCoreOperationValue.paint,
          reason: "The page display list is malformed.",
        }),
    ),
  );

class PaintSession {
  state: PaintState = {
    ctm: [1, 0, 0, 1, 0, 0],
    lineWidth: 1,
    fillPattern: undefined,
    strokePattern: undefined,
    fillColor: "rgba(0,0,0,1)",
  };
  device: Matrix;
  transformDirty = false;
  textClip: Path2D | undefined = undefined;
  substitutedImages: number;

  constructor(
    readonly context: PdfCoreCanvasContext,
    base: Matrix,
    substitutedImages: number,
  ) {
    this.device = base;
    this.substitutedImages = substitutedImages;
  }

  applyTransform(): void {
    if (!this.transformDirty) return;
    const device = this.device;
    this.context.setTransform(device[0], device[1], device[2], device[3], device[4], device[5]);
    this.transformDirty = false;
  }

  setDevice(matrix: Matrix): void {
    this.context.setTransform(matrix[0], matrix[1], matrix[2], matrix[3], matrix[4], matrix[5]);
    this.transformDirty = true;
  }
}

const paintOps = (
  context: PdfCoreCanvasContext,
  list: PdfCoreDisplayList,
  images: PdfCoreDisplayListImages,
  scale: number,
): PdfCoreDisplayList["diagnostics"] | undefined => {
  const base = displayListViewport(list, scale).transform;
  const session = new PaintSession(context, base, list.diagnostics.substitutedImages);
  const reader = new OpReader(list.ops);
  const glyphs = new Map<number, Path2D>();
  const stack: Array<PaintState> = [];
  const strokeWidth = (matrix: Matrix, width: number): number => {
    const factor = deviceScale(matrix);
    if (factor === 0) return width;
    return Math.max(width, 1 / factor);
  };
  const withPattern = (pattern: PatternPaint, paint: (gradient: CanvasGradient) => void): void => {
    const gradient = canvasGradient(context, pattern.gradient);
    if (gradient === undefined) return;
    context.save();
    const matrix = multiply(pattern.matrix, base);
    context.setTransform(matrix[0], matrix[1], matrix[2], matrix[3], matrix[4], matrix[5]);
    paint(gradient);
    context.restore();
  };
  context.setTransform(base[0], base[1], base[2], base[3], base[4], base[5]);
  context.lineWidth = 1;
  context.fillStyle = session.state.fillColor;
  context.strokeStyle = "rgba(0,0,0,1)";
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "medium";
  while (!reader.done) {
    const code = reader.u8();
    switch (code) {
      case OP_SAVE:
        session.applyTransform();
        context.save();
        stack.push({ ...session.state });
        break;
      case OP_RESTORE: {
        context.restore();
        const previous = stack.pop();
        if (previous !== undefined) session.state = previous;
        session.device = multiply(session.state.ctm, base);
        session.transformDirty = false;
        break;
      }
      case OP_TRANSFORM:
        session.state.ctm = reader.matrix();
        session.device = multiply(session.state.ctm, base);
        session.transformDirty = true;
        break;
      case OP_PATH:
        session.applyTransform();
        context.beginPath();
        reader.path(context);
        break;
      case OP_FILL: {
        const rule: CanvasFillRule = reader.u8() === 1 ? "evenodd" : "nonzero";
        session.applyTransform();
        const pattern = session.state.fillPattern;
        if (pattern === undefined) {
          context.fill(rule);
        } else {
          withPattern(pattern, (gradient) => {
            context.fillStyle = gradient;
            context.fill(rule);
          });
        }
        break;
      }
      case OP_STROKE: {
        session.applyTransform();
        context.lineWidth = strokeWidth(session.device, session.state.lineWidth);
        const pattern = session.state.strokePattern;
        if (pattern === undefined) {
          context.stroke();
        } else {
          const width = session.state.lineWidth * deviceScale(session.device);
          withPattern(pattern, (gradient) => {
            context.strokeStyle = gradient;
            const patternScale = deviceScale(multiply(pattern.matrix, base));
            context.lineWidth = patternScale === 0 ? width : Math.max(1, width) / patternScale;
            context.stroke();
          });
        }
        break;
      }
      case OP_CLIP: {
        const rule: CanvasFillRule = reader.u8() === 1 ? "evenodd" : "nonzero";
        session.applyTransform();
        context.clip(rule);
        break;
      }
      case OP_FILL_COLOR: {
        const color = rgba(reader.u8(), reader.u8(), reader.u8(), reader.u8());
        context.fillStyle = color;
        session.state.fillColor = color;
        session.state.fillPattern = undefined;
        break;
      }
      case OP_STROKE_COLOR:
        context.strokeStyle = rgba(reader.u8(), reader.u8(), reader.u8(), reader.u8());
        session.state.strokePattern = undefined;
        break;
      case OP_LINE_WIDTH:
        session.state.lineWidth = reader.f32();
        break;
      case OP_LINE_CAP:
        context.lineCap = CAPS[reader.u8()] ?? "butt";
        break;
      case OP_LINE_JOIN:
        context.lineJoin = JOINS[reader.u8()] ?? "miter";
        break;
      case OP_MITER:
        context.miterLimit = Math.max(1, reader.f32());
        break;
      case OP_DASH: {
        const count = reader.u32();
        const lengths = Array.from({ length: count }, () => Math.max(0, reader.f32()));
        const phase = reader.f32();
        const visible = lengths.some((length) => length > 0) && lengths.every(Number.isFinite);
        context.setLineDash(visible ? lengths : []);
        context.lineDashOffset = Number.isFinite(phase) ? phase : 0;
        break;
      }
      case OP_BLEND:
        context.globalCompositeOperation = BLENDS[reader.u8()] ?? "source-over";
        break;
      case OP_GLYPH_DEFINE: {
        const id = reader.u32();
        const path = new Path2D();
        reader.path(path);
        glyphs.set(id, path);
        break;
      }
      case OP_GLYPH: {
        const modes = reader.u8();
        const path = glyphs.get(reader.u32());
        const local = reader.matrix();
        if (path === undefined) break;
        const matrix = multiply(local, session.device);

        session.setDevice(matrix);
        if ((modes & GLYPH_FILL) !== 0) {
          if (session.state.fillPattern !== undefined) {
            context.fillStyle = middleColor(session.state.fillPattern.gradient);
          }
          context.fill(path);
          if (session.state.fillPattern !== undefined) context.fillStyle = session.state.fillColor;
        }
        if ((modes & GLYPH_STROKE) !== 0) {
          const glyphScale = deviceScale(local);
          context.lineWidth =
            glyphScale === 0
              ? 1
              : strokeWidth(session.device, session.state.lineWidth) / glyphScale;
          context.stroke(path);
        }
        if ((modes & GLYPH_CLIP) !== 0) {
          session.textClip ??= new Path2D();
          session.textClip.addPath(path, {
            a: matrix[0],
            b: matrix[1],
            c: matrix[2],
            d: matrix[3],
            e: matrix[4],
            f: matrix[5],
          });
        }
        break;
      }
      case OP_TEXT_CLIP:
        if (session.textClip !== undefined) {
          context.setTransform(1, 0, 0, 1, 0, 0);
          context.clip(session.textClip);
          session.transformDirty = true;
          session.textClip = undefined;
        }
        break;
      case OP_TEXT: {
        const flags = reader.u8();
        const local = reader.matrix();
        const width = reader.f32();
        const length = reader.u32();
        const at = reader.claim(length);
        if (at === undefined) break;
        const text = utf8.decode(reader.ops.subarray(at, at + length));
        const family =
          FAMILIES[(flags & TEXT_MONO) !== 0 ? 2 : (flags & TEXT_SERIF) !== 0 ? 1 : 0] ??
          "sans-serif";
        const italic = (flags & TEXT_ITALIC) !== 0 ? "italic " : "";
        const bold = (flags & TEXT_BOLD) !== 0 ? "bold " : "";
        context.font = `${italic}${bold}${TEXT_SIZE}px ${family}`;
        const measured = context.measureText(text).width;
        const target = width * TEXT_SIZE;
        const stretch =
          measured > 0 && target > 0 ? Math.min(4, Math.max(0.25, target / measured)) : 1;
        const matrix = multiply(
          [stretch / TEXT_SIZE, 0, 0, -1 / TEXT_SIZE, 0, 0],
          multiply(local, session.device),
        );
        session.setDevice(matrix);
        if ((flags & TEXT_FILL) !== 0) {
          if (session.state.fillPattern !== undefined) {
            context.fillStyle = middleColor(session.state.fillPattern.gradient);
          }
          context.fillText(text, 0, 0);
          if (session.state.fillPattern !== undefined) context.fillStyle = session.state.fillColor;
        }
        if ((flags & TEXT_STROKE) !== 0) {
          const textScale = deviceScale(matrix);
          context.lineWidth =
            textScale === 0
              ? 1
              : Math.max(1, session.state.lineWidth * deviceScale(session.device)) / textScale;
          context.strokeText(text, 0, 0);
        }
        break;
      }
      case OP_IMAGE: {
        const image = reader.image();
        const source = images.get(image.blob);
        if (source === undefined) {
          session.substitutedImages += 1;
          break;
        }
        session.applyTransform();
        context.save();
        context.globalAlpha *= image.alpha / 255;
        context.imageSmoothingEnabled =
          image.interpolate ||
          (Math.hypot(session.device[0], session.device[1]) <= image.width &&
            Math.hypot(session.device[2], session.device[3]) <= image.height);
        context.transform(1, 0, 0, -1, 0, 1);
        context.drawImage(source, 0, 0, 1, 1);
        context.restore();
        break;
      }
      case OP_SHADE: {
        const pattern = reader.gradient(false);
        const gradient = canvasGradient(context, pattern.gradient);
        const inverse = invert(session.device);
        if (gradient === undefined || inverse === undefined) break;
        session.applyTransform();
        const canvas = context.canvas;
        const corners: ReadonlyArray<readonly [number, number]> = [
          [0, 0],
          [canvas.width, 0],
          [canvas.width, canvas.height],
          [0, canvas.height],
        ];
        context.save();
        context.beginPath();
        for (const [x, y] of corners) {
          context.lineTo(
            x * inverse[0] + y * inverse[2] + inverse[4],
            x * inverse[1] + y * inverse[3] + inverse[5],
          );
        }
        context.closePath();
        context.fillStyle = gradient;
        context.fill();
        context.restore();
        break;
      }
      case OP_FILL_GRADIENT:
        session.state.fillPattern = reader.gradient(true);
        break;
      case OP_STROKE_GRADIENT:
        session.state.strokePattern = reader.gradient(true);
        break;
      default:
        return undefined;
    }
  }
  return reader.failed
    ? undefined
    : { ...list.diagnostics, substitutedImages: session.substitutedImages };
};

const objectTag = (value: unknown) => Object.prototype.toString.call(value);

const isArrayBufferBytes = (bytes: Uint8Array): bytes is Uint8Array<ArrayBuffer> =>
  objectTag(bytes.buffer) === "[object ArrayBuffer]";

const blobBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  isArrayBufferBytes(bytes) ? bytes : new Uint8Array(bytes);

const clampedBytes = (bytes: Uint8Array): Uint8ClampedArray<ArrayBuffer> =>
  isArrayBufferBytes(bytes)
    ? new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8ClampedArray(bytes);

const closeImageSource = (source: PdfCoreImageSource): void => {
  if ("close" in source) {
    source.close();
  } else {
    source.width = 0;
    source.height = 0;
  }
};

const releaseImageSource = (source: Option.Option<PdfCoreImageSource>): Effect.Effect<void> =>
  Effect.sync(() => {
    if (Option.isSome(source)) closeImageSource(source.value);
  });

type ImageDecode = Effect.Effect<Option.Option<PdfCoreImageSource>, PdfCoreError>;

const releaseWithScope = (
  source: Option.Option<PdfCoreImageSource>,
): Effect.Effect<Option.Option<PdfCoreImageSource>, never, Scope.Scope> =>
  Effect.as(
    Effect.addFinalizer(() => releaseImageSource(source)),
    source,
  );

class ImageCacheKey implements Equal.Equal {
  private pending: ImageDecode | undefined;

  constructor(
    readonly id: string,
    decode: ImageDecode | undefined,
  ) {
    this.pending = decode;
  }

  get consumed(): boolean {
    return this.pending === undefined;
  }

  take(): ImageDecode | undefined {
    const decode = this.pending;
    this.pending = undefined;
    return decode;
  }

  [Equal.symbol](other: Equal.Equal): boolean {
    return "id" in other && other.id === this.id;
  }

  [Hash.symbol](): number {
    return Hash.string(this.id);
  }
}

const CanvasMetricNameValue = {
  imageCacheLookups: "signature_kit.canvas.image_cache.lookups",
  imageCacheEvictions: "signature_kit.canvas.image_cache.evictions",
} as const;

const imageCacheLookups = Metric.counter(CanvasMetricNameValue.imageCacheLookups, {
  description: "Display-list image cache lookups by result",
  incremental: true,
});
const imageCacheHits = Metric.withAttributes(imageCacheLookups, { result: "hit" });
const imageCacheMisses = Metric.withAttributes(imageCacheLookups, { result: "miss" });
const imageCacheEvictions = Metric.counter(CanvasMetricNameValue.imageCacheEvictions, {
  description: "Display-list image cache entries evicted by the entry or byte budget",
  incremental: true,
});

const sourceBytes = (source: PdfCoreImageSource): number => source.width * source.height * 4;

export const makeDisplayListImageCache = (
  rawOptions: DisplayListImageCacheOptions = {},
): Effect.Effect<DisplayListImageCache, PdfCoreError, Scope.Scope | Digest.Digest> =>
  Effect.gen(function* () {
    const options = yield* Schema.decodeUnknownEffect(DisplayListImageCacheOptionsSchema)(
      rawOptions,
    ).pipe(
      Effect.mapError(
        (issue) =>
          new PdfCoreError({
            code: PdfCoreErrorCodeValue.invalidOptions,
            operation: PdfCoreOperationValue.paint,
            schemaName: PdfCoreSchemaNameValue.paintOptions,
            issueMessage: String(issue),
          }),
      ),
    );
    const digest = yield* Digest.Digest;
    const scope = yield* Effect.scope;
    const maxEntries = options.maxEntries ?? DEFAULT_IMAGE_CACHE_MAX_ENTRIES;
    const maxBytes = options.maxBytes ?? DEFAULT_IMAGE_CACHE_MAX_BYTES;
    const images = yield* RcMap.make({
      lookup: (key: ImageCacheKey) => {
        const decode = key.take();
        return decode === undefined
          ? Effect.die("An image cache entry was decoded twice.")
          : Effect.uninterruptible(Effect.flatMap(decode, releaseWithScope));
      },
      idleTimeToLive: Duration.infinity,
    });
    const permit = yield* Semaphore.make(1);
    const resident = new Map<string, number>();
    const totals = { closed: false, bytes: 0, hits: 0, misses: 0, evictions: 0 };
    const exclusive = <A>(effect: Effect.Effect<A>): Effect.Effect<A> =>
      Effect.uninterruptible(permit.withPermits(1)(effect));
    const invalidate = (id: string) => RcMap.invalidate(images, new ImageCacheKey(id, undefined));

    const evictAll = (close: boolean) =>
      exclusive(
        Effect.suspend(() => {
          const ids = Array.from(resident.keys());
          resident.clear();
          totals.bytes = 0;
          if (close) totals.closed = true;
          return Effect.forEach(ids, invalidate, { discard: true });
        }),
      );

    yield* Effect.addFinalizer(() => evictAll(true));

    const hashBytes = (bytes: Uint8Array): Effect.Effect<string, PdfCoreError> =>
      digest.digestHex(Digest.sha256, bytes).pipe(
        Effect.mapError(
          () =>
            new PdfCoreError({
              code: PdfCoreErrorCodeValue.paintFailed,
              operation: PdfCoreOperationValue.paint,
              reason: "An image cache key could not be hashed.",
            }),
        ),
      );

    const cacheKey = Effect.fnUntraced(function* (
      image: ImageOp,
      bytes: Uint8Array,
      maskBytes: Uint8Array | undefined,
    ) {
      const imageHash = yield* hashBytes(bytes);
      const maskHash = maskBytes === undefined ? "" : yield* hashBytes(maskBytes);
      const matteKey = image.matte === undefined ? "" : image.matte.join(",");
      return `${image.jpeg ? 1 : 0}:${image.width}x${image.height}:${imageHash}:${image.maskJpeg ? 1 : 0}:${image.maskWidth}x${image.maskHeight}:${matteKey}:${maskHash}`;
    });

    const admit = (id: string, bytes: number): Effect.Effect<void> => {
      const previous = resident.get(id);
      resident.delete(id);
      resident.set(id, bytes);
      totals.bytes += bytes - (previous ?? 0);
      const evicted: Array<string> = [];
      for (const [candidate, candidateBytes] of resident) {
        if (resident.size <= maxEntries && totals.bytes <= maxBytes) break;
        if (candidate === id) continue;
        resident.delete(candidate);
        totals.bytes -= candidateBytes;
        evicted.push(candidate);
      }
      if (evicted.length === 0) return Effect.void;
      totals.evictions += evicted.length;
      return Effect.andThen(
        Effect.forEach(evicted, invalidate, { discard: true }),
        Metric.update(imageCacheEvictions, evicted.length),
      );
    };

    const settle = (
      id: string,
      leased: Exit.Exit<Option.Option<PdfCoreImageSource>, PdfCoreError>,
    ) =>
      Effect.suspend(() => {
        if (totals.closed) return Effect.void;
        if (Exit.isSuccess(leased) && Option.isSome(leased.value)) {
          const bytes = sourceBytes(leased.value.value);
          if (bytes <= maxBytes) return admit(id, bytes);
        }
        return resident.has(id) ? Effect.void : invalidate(id);
      });

    const adopt = (id: string) =>
      Effect.forkIn(
        Effect.scoped(
          RcMap.getOption(images, new ImageCacheKey(id, undefined)).pipe(
            Effect.exit,
            Effect.flatMap((leased) =>
              Exit.isSuccess(leased) && Option.isNone(leased.value)
                ? Effect.void
                : exclusive(settle(id, Exit.map(leased, Option.flatten))),
            ),
          ),
        ),
        scope,
      );

    const count = (missed: boolean) => {
      if (missed) totals.misses += 1;
      else totals.hits += 1;
      return Metric.update(missed ? imageCacheMisses : imageCacheHits, 1);
    };

    return {
      acquire: Effect.fnUntraced(function* (image, bytes, maskBytes, decode) {
        const id = yield* cacheKey(image, bytes, maskBytes);
        if (totals.closed) {
          yield* count(true);
          return yield* Effect.acquireRelease(decode, releaseImageSource);
        }
        const key = new ImageCacheKey(id, decode);
        const leased = yield* Effect.exit(RcMap.get(images, key)).pipe(
          Effect.onInterrupt(() => adopt(id)),
        );
        const missed = key.consumed;
        key.take();
        yield* exclusive(Effect.andThen(count(missed), settle(id, leased)));
        return yield* leased;
      }),
      clear: evictAll(false),
      stats: Effect.sync(() => ({
        entries: resident.size,
        bytes: totals.bytes,
        hits: totals.hits,
        misses: totals.misses,
        evictions: totals.evictions,
      })),
    };
  });

const decodeJpeg = (bytes: Uint8Array): Effect.Effect<ImageBitmap, PdfCoreError> =>
  Effect.tryPromise({
    try: () => createImageBitmap(new Blob([blobBytes(bytes)], { type: "image/jpeg" })),
    catch: () =>
      new PdfCoreError({
        code: PdfCoreErrorCodeValue.paintFailed,
        operation: PdfCoreOperationValue.paint,
        reason: "A JPEG image could not be decoded.",
      }),
  });

const canvasFailure =
  (subject: "An image" | "The page") =>
  (step: OffscreenCanvasStep): PdfCoreError =>
    new PdfCoreError({
      code: PdfCoreErrorCodeValue.paintFailed,
      operation: PdfCoreOperationValue.paint,
      reason:
        step === "create"
          ? `${subject} canvas could not be created.`
          : `${subject} canvas has no 2D context.`,
    });
const imageCanvasFailure = canvasFailure("An image");
const pageCanvasFailure = canvasFailure("The page");

const releaseBitmap = (bitmap: Option.Option<ImageBitmap>): Effect.Effect<void> =>
  Effect.sync(() => {
    if (Option.isSome(bitmap)) bitmap.value.close();
  });

const maskAlpha = (
  image: ImageOp,
  bytes: Uint8Array,
): Effect.Effect<Uint8Array | undefined, PdfCoreError> =>
  image.maskJpeg
    ? Effect.acquireUseRelease(
        decodeJpeg(bytes).pipe(Effect.option),
        (bitmap) =>
          Option.isNone(bitmap)
            ? Effect.succeed(undefined)
            : Effect.scoped(
                scopedOffscreenCanvas(
                  bitmap.value.width,
                  bitmap.value.height,
                  imageCanvasFailure,
                ).pipe(
                  Effect.map(({ context }) => {
                    context.drawImage(bitmap.value, 0, 0);
                    const pixels = context.getImageData(
                      0,
                      0,
                      image.maskWidth,
                      image.maskHeight,
                    ).data;
                    return Uint8Array.from(
                      { length: image.maskWidth * image.maskHeight },
                      (_, index) => pixels[index * 4] ?? 255,
                    );
                  }),
                ),
              ),
        releaseBitmap,
      )
    : Effect.succeed(bytes);

const maskedImage = (
  bitmap: ImageBitmap,
  image: ImageOp,
  mask: Uint8Array,
): Effect.Effect<PdfCoreImageSource, PdfCoreError> =>
  buildOffscreenCanvas(bitmap.width, bitmap.height, imageCanvasFailure, ({ canvas, context }) =>
    Effect.sync(() => {
      context.drawImage(bitmap, 0, 0);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
      const data = pixels.data;
      const matte = image.matte;
      const maskRows = Array.from(
        { length: canvas.height },
        (_, y) => Math.floor((y * image.maskHeight) / canvas.height) * image.maskWidth,
      );
      const maskColumns = Array.from({ length: canvas.width }, (_, x) =>
        Math.floor((x * image.maskWidth) / canvas.width),
      );
      const rows = Array.from({ length: canvas.height }, (_, y) => y);
      const columns = Array.from({ length: canvas.width }, (_, x) => x);
      const unmatte = (at: number, base: number, alpha: number): void => {
        data[at] = base + (((data[at] ?? 0) - base) * 255) / alpha;
      };
      for (const y of rows) {
        const row = maskRows[y] ?? 0;
        for (const x of columns) {
          const alpha = mask[row + (maskColumns[x] ?? 0)] ?? 255;
          const at = (y * canvas.width + x) * 4;
          if (matte !== undefined && alpha > 0 && alpha < 255) {
            unmatte(at, matte[0], alpha);
            unmatte(at + 1, matte[1], alpha);
            unmatte(at + 2, matte[2], alpha);
          }
          data[at + 3] = ((data[at + 3] ?? 255) * alpha) / 255;
        }
      }
      context.putImageData(pixels, 0, 0);
    }),
  );

const decodeImage = (
  image: ImageOp,
  bytes: Uint8Array,
): Effect.Effect<Option.Option<ImageBitmap>, PdfCoreError> =>
  image.jpeg
    ? decodeJpeg(bytes).pipe(Effect.option)
    : Effect.tryPromise({
        try: () => createImageBitmap(new ImageData(clampedBytes(bytes), image.width, image.height)),
        catch: () =>
          new PdfCoreError({
            code: PdfCoreErrorCodeValue.paintFailed,
            operation: PdfCoreOperationValue.paint,
            reason: "A decoded image could not be uploaded.",
          }),
      }).pipe(Effect.asSome);

const decodeImageSource = (
  image: ImageOp,
  bytes: Uint8Array,
  maskBytes: Uint8Array | undefined,
): Effect.Effect<Option.Option<PdfCoreImageSource>, PdfCoreError> =>
  Effect.gen(function* () {
    const alpha = maskBytes === undefined ? undefined : yield* maskAlpha(image, maskBytes);
    if (alpha === undefined || alpha.byteLength < image.maskWidth * image.maskHeight) {
      return yield* decodeImage(image, bytes);
    }
    return yield* Effect.acquireUseRelease(
      decodeImage(image, bytes),
      (bitmap) =>
        Option.isNone(bitmap)
          ? Effect.succeed(Option.none<PdfCoreImageSource>())
          : maskedImage(bitmap.value, image, alpha).pipe(Effect.asSome),
      releaseBitmap,
    );
  });

export const prepareDisplayListImages = (
  list: PdfCoreDisplayList,
  cache?: DisplayListImageCache,
): Effect.Effect<ReadonlyMap<number, PdfCoreImageSource>, PdfCoreError, Scope.Scope> =>
  Effect.gen(function* () {
    const prepared = new Map<number, PdfCoreImageSource>();
    for (const image of displayListImageBlobs(list)) {
      if (prepared.has(image.blob)) continue;
      const bytes = list.blobs[image.blob];
      if (bytes === undefined || image.width === 0 || image.height === 0) continue;
      if (!image.jpeg && bytes.byteLength !== image.width * image.height * 4) continue;
      const maskBytes = image.mask === NO_BLOB ? undefined : list.blobs[image.mask];
      const decoded =
        cache === undefined
          ? yield* Effect.acquireRelease(
              decodeImageSource(image, bytes, maskBytes),
              releaseImageSource,
            )
          : yield* cache.acquire(
              image,
              bytes,
              maskBytes,
              decodeImageSource(image, bytes, maskBytes),
            );
      if (Option.isSome(decoded)) prepared.set(image.blob, decoded.value);
    }
    return prepared;
  });

export const renderDisplayListImage = (
  list: PdfCoreDisplayList,
  rawOptions: PdfCorePaintOptions = {},
): Effect.Effect<PdfCorePageImage, PdfCoreError> =>
  Effect.gen(function* () {
    const options = yield* Schema.decodeUnknownEffect(PdfCorePaintOptionsSchema)(rawOptions).pipe(
      Effect.mapError(
        (issue) =>
          new PdfCoreError({
            code: PdfCoreErrorCodeValue.invalidOptions,
            operation: PdfCoreOperationValue.paint,
            schemaName: PdfCoreSchemaNameValue.paintOptions,
            issueMessage: String(issue),
          }),
      ),
    );
    const scale = fitScale(
      { ...list, scale: options.scale ?? list.scale },
      { side: MAX_CANVAS_SIDE, area: MAX_CANVAS_AREA },
    );
    const viewport = displayListViewport(list, scale);
    const images = yield* prepareDisplayListImages(list);
    const { canvas, context } = yield* scopedOffscreenCanvas(
      viewport.width,
      viewport.height,
      pageCanvasFailure,
    );
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, viewport.width, viewport.height);
    const diagnostics = yield* paintDisplayList(context, list, images, scale);
    const type = options.type ?? PDF_CORE_DEFAULT_PAGE_IMAGE_TYPE;
    const image = yield* Effect.tryPromise({
      try: () =>
        canvas.convertToBlob(
          options.quality === undefined ? { type } : { type, quality: options.quality },
        ),
      catch: () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.paintFailed,
          operation: PdfCoreOperationValue.paint,
          reason: "The page image could not be encoded.",
        }),
    });
    return {
      pageIndex: list.pageIndex,
      width: viewport.width,
      height: viewport.height,
      image,
      diagnostics,
    };
  }).pipe(Effect.scoped);
