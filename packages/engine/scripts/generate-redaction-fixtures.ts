import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const OUTPUT = join(import.meta.dirname, "../../../crates/redact/tests/fixtures/redaction");

type PdfObject = readonly [number, string];

type Case = {
  readonly name: string;
  readonly finding: string;
  readonly rects: ReadonlyArray<readonly [number, number, number, number]>;
  readonly secondPageRects?: ReadonlyArray<readonly [number, number, number, number]>;
  readonly expect: "ok" | "invalidPdf" | "limitExceeded" | "unsupportedFeature";
  readonly secrets: ReadonlyArray<string>;
  readonly keeps: ReadonlyArray<string>;
  readonly pdf: string;
};

const TARGET = [60, 690, 300, 730] as const;
const SECRET_AT = "1 0 0 1 72 700 Tm";
const PUBLIC_AT = "1 0 0 1 72 300 Tm";
const FONT = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";

const stream = (entries: string, data: string): string =>
  `<< ${entries} /Length ${data.length} >>\nstream\n${data}\nendstream`;

const flate = (entries: string, data: string): string =>
  stream(
    `${entries} /Filter /FlateDecode`,
    deflateSync(Buffer.from(data, "latin1")).toString("latin1"),
  );

const text = (position: string, value: string): string =>
  `BT /F1 12 Tf ${position} (${value}) Tj ET\n`;

const file = (objects: ReadonlyArray<PdfObject>, head = "%PDF-1.7\n", trailer = ""): string => {
  const body = objects.reduce<{
    readonly out: string;
    readonly offsets: ReadonlyMap<number, number>;
  }>(
    ({ out, offsets }, [number, value]) => ({
      out: `${out}${number} 0 obj\n${value}\nendobj\n`,
      offsets: new Map([...offsets, [number, out.length]]),
    }),
    { out: head, offsets: new Map() },
  );
  const size = Math.max(...objects.map(([number]) => number)) + 1;
  const rows = Array.from({ length: size }, (_, number) => {
    const offset = body.offsets.get(number);
    return offset === undefined
      ? "0000000000 65535 f \n"
      : `${String(offset).padStart(10, "0")} 00000 n \n`;
  }).join("");
  return `${body.out}xref\n0 ${size}\n${rows}trailer\n<< /Size ${size} /Root 1 0 R ${trailer}>>\nstartxref\n${body.out.length}\n%%EOF\n`;
};

const append = (base: string, [number, value]: PdfObject, size: number): string => {
  const previous = /startxref\n(\d+)\n%%EOF\n$/.exec(base)?.[1] ?? "0";
  const xref = `${base}${number} 0 obj\n${value}\nendobj\n`;
  return `${xref}xref\n${number} 1\n${String(base.length).padStart(10, "0")} 00000 n \ntrailer\n<< /Size ${size} /Root 1 0 R /Prev ${previous} >>\nstartxref\n${xref.length}\n%%EOF\n`;
};

type PageOptions = {
  readonly catalog?: string;
  readonly page?: string;
  readonly pages?: string;
  readonly resources?: string;
  readonly inherits?: boolean;
};

const document = (
  content: string,
  extra: ReadonlyArray<PdfObject> = [],
  options: PageOptions = {},
): ReadonlyArray<PdfObject> => [
  [1, `<< /Type /Catalog /Pages 2 0 R ${options.catalog ?? ""} >>`],
  [2, `<< /Type /Pages /Kids [4 0 R] /Count 1 ${options.pages ?? ""} >>`],
  [3, FONT],
  [
    4,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 5 0 R ${
      options.inherits === true
        ? ""
        : `/Resources << /Font << /F1 3 0 R >> ${options.resources ?? ""} >>`
    } ${options.page ?? ""} >>`,
  ],
  [5, stream("", content)],
  ...extra,
];

const repeated = (value: string, length: number): string =>
  value.repeat(Math.ceil(length / value.length)).slice(0, length);

const IMAGE = "/Type /XObject /Subtype /Image /Width 40 /Height 10 /BitsPerComponent 8";
const rows = (inside: string, outside: string): string =>
  Array.from(
    { length: 10 },
    (_, row) => `${repeated(inside, 20)}${repeated(row === 0 ? outside : "o", 20)}`,
  ).join("");
const gray = (value: string): string => repeated(value, 400);
const rgb = repeated("\x10", 1200);
const HALF_IMAGE = "q 480 0 0 40 60 690 cm /Im1 Do Q\n";
const CONTROL = text(PUBLIC_AT, "PublicText");

const secret = (value: string): string => text(SECRET_AT, value);

const annotation = (
  name: string,
  finding: string,
  annots: ReadonlyArray<PdfObject>,
  secrets: ReadonlyArray<string>,
  options: PageOptions = {},
  keeps: ReadonlyArray<string> = ["PublicText"],
): Case => ({
  name,
  finding,
  rects: [TARGET],
  expect: "ok",
  secrets,
  keeps,
  pdf: file(
    document(CONTROL, annots, {
      ...options,
      page:
        options.page?.startsWith("/Annots") === true
          ? options.page
          : `/Annots [${annots
              .filter(([, value]) => value.includes("/Subtype /") && value.includes("/Rect"))
              .map(([number]) => `${number} 0 R`)
              .join(" ")}] ${options.page ?? ""}`,
    }),
  ),
});

const content = (
  name: string,
  finding: string,
  body: string,
  secrets: ReadonlyArray<string>,
  extra: ReadonlyArray<PdfObject> = [],
  options: PageOptions = {},
  expect: Case["expect"] = "ok",
  keeps: ReadonlyArray<string> = ["PublicText"],
): Case => ({
  name,
  finding,
  rects: [TARGET],
  expect,
  secrets,
  keeps: expect === "ok" ? keeps : [],
  pdf: file(document(`${body}${CONTROL}`, extra, options)),
});

const FORM = "/Type /XObject /Subtype /Form /BBox [0 0 600 800]";
const FORM_FONT = "/Resources << /Font << /F1 3 0 R >> >>";
const AT_TARGET = "/Rect [70 695 280 725]";

const nestedForms = (depth: number): ReadonlyArray<PdfObject> =>
  Array.from({ length: depth }, (_, index): PdfObject => {
    const number = 20 + index;
    return [
      number,
      index === depth - 1
        ? stream(`${FORM} ${FORM_FONT}`, secret("DeepFormSecret"))
        : stream(
            `${FORM} /Resources << /XObject << /Fm 21 0 R >> >>`.replace("21", String(number + 1)),
            "/Fm Do\n",
          ),
    ];
  });

const TYPE3_FONT = (procs: string, resources = ""): string =>
  `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << ${procs} >> /Encoding << /Type /Encoding /Differences [97 /a /b] >> /FirstChar 97 /LastChar 98 /Widths [1000 1000] /Resources << /Font << /F1 3 0 R >> ${resources} >> >>`;

const OUTLINE =
  "100.125 700.5 m 111.375 722.25 123.625 701.75 131.875 719.5 c 140.625 703.25 l h f\n";

const twoPages = (
  name: string,
  finding: string,
  [first, second]: readonly [string, string],
  secrets: ReadonlyArray<string>,
  extra: ReadonlyArray<PdfObject>,
  options: PageOptions & { readonly second?: string } = {},
  expect: Case["expect"] = "ok",
  keeps: ReadonlyArray<string> = ["PublicText"],
): Case => ({
  name,
  finding,
  rects: [TARGET],
  expect,
  secrets,
  keeps: expect === "ok" ? keeps : [],
  pdf: file([
    [1, `<< /Type /Catalog /Pages 2 0 R ${options.catalog ?? ""} >>`],
    [
      2,
      `<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R ${options.pages ?? ""} >> ${options.resources ?? ""} >> >>`,
    ],
    [3, FONT],
    [4, `<< /Type /Page /Parent 2 0 R /Contents 5 0 R ${options.page ?? ""} >>`],
    [5, stream("", `${first}${CONTROL}`)],
    [6, `<< /Type /Page /Parent 2 0 R /Contents 7 0 R ${options.second ?? ""} >>`],
    [7, stream("", second)],
    ...extra,
  ]),
});

const LOW_CLIP = "0 0 600 400 re W n";
const clipped = (clip: string, body: string): string => `q ${clip} ${body} Q\n`;

const cipher = (data: string, key: number): string =>
  Array.from(data).reduce(
    ({ out, state }, character) => {
      const value = character.charCodeAt(0) ^ (state >> 8);
      return {
        out: `${out}${String.fromCharCode(value)}`,
        state: ((value + state) * 52845 + 22719) & 0xffff,
      };
    },
    { out: "", state: key },
  ).out;

const type1Program = (glyphs: ReadonlyArray<string>): string => {
  const draw = cipher("\0\0\0\0\x8b\xf8\x88\x0d\x8b\x8b\x15\xfa\x18\x06\xf7\x8c\x07\x09\x0e", 4330);
  const entries = [".notdef", ...glyphs].map((name) => `/${name} ${draw.length} RD ${draw} ND\n`);
  const hidden = `\0\0\0\0dup /Private 4 dict dup begin /lenIV 4 def /CharStrings ${entries.length} dict dup begin\n${entries.join("")}end end mark currentfile closefile\n`;
  const names = glyphs.map((name, index) => `dup ${97 + index} /${name} put\n`).join("");
  return `%!PS-AdobeFont-1.0: Tiny\n/FontMatrix [0.001 0 0 0.001 0 0] readonly def\n/Encoding 256 array 0 1 255 {1 index exch /.notdef put} for\n${names}readonly def\ncurrentfile eexec\n${cipher(hidden, 55665)}\n${`${"0".repeat(64)}\n`.repeat(8)}cleartomark\n`;
};

const bfchars = (rows: ReadonlyArray<readonly [string, string]>): string =>
  stream(
    "",
    `begincmap 1 begincodespacerange <00> <FF> endcodespacerange ${rows.length} beginbfchar ${rows
      .map(
        ([code, value]) => `<${code}> <${Buffer.from(value, "utf16le").swap16().toString("hex")}>`,
      )
      .join(" ")} endbfchar endcmap`,
  );
const utf16Hex = (value: string): string => Buffer.from(value, "utf16le").swap16().toString("hex");
const SPELLING = [
  ["61", "HiddenA"],
  ["62", "HiddenB"],
  ["63", "Kept"],
] as const;
const SPELLED = ["HiddenA", "HiddenB"].map(utf16Hex);
const KEPT_SPELLING = utf16Hex("Kept").toUpperCase();
const MAPPED_FONT =
  "<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+Tiny /FirstChar 97 /LastChar 99 /Widths [600 600 600] /ToUnicode 9 0 R /Encoding << /Type /Encoding /Differences [97 /HiddenGlyphA /HiddenGlyphB /KeptGlyph] >> >>";
const mapped = (position: string, codes: string): string =>
  `BT /F2 12 Tf ${position} (${codes}) Tj ET\n`;
const WIDE_FONT =
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [105 /W] >> >>";
const ITALIC =
  "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Italic /Encoding /WinAnsiEncoding >>";
const DESCRIBED = "/Span << /ActualText (HiddenActual) /Alt (HiddenAlternate) >> BDC\n";
const DESCRIPTIONS = ["HiddenActual", "HiddenAlternate"];

const nestedKids = (
  depth: number,
  node: (kids: string, number: number) => string,
): ReadonlyArray<PdfObject> =>
  Array.from({ length: depth }, (_, index): PdfObject => {
    const number = 20 + index;
    return [number, node(index === depth - 1 ? "" : `[${number + 1} 0 R]`, number)];
  });

const REUSE_RESOURCES =
  "/XObject << /Fm 8 0 R /Off 10 0 R /Grouped 11 0 R >> /Properties << /Hidden 9 0 R /Member << /Type 15 0 R /OCGs [9 0 R] >> >> /ColorSpace << /Inkless [/Separation /None /DeviceGray << /FunctionType 2 /Domain [0 1] /N 1 /C0 [1] /C1 [0] >>] >> /ExtGState << /Clear << /ca 0 /CA 0 >> /Faint << /ca 0.01 /CA 0.01 >> /Dashed << /D [[1 1000] 2] >> /Multiplied << /BM /Multiply >> /Masked << /SMask << /S /Luminosity /G 12 0 R >> >> /Shaped << /SMask << /S /Luminosity /G 11 0 R >> >> >> /Pattern << /Tile 14 0 R >>";

const reused = (
  name: string,
  second: string,
  expect: Case["expect"] | "visible" = "ok",
  value = "ReusedSecret",
): Case =>
  twoPages(
    name,
    "review-9",
    ["/Fm Do\n", second],
    [expect === "visible" ? "PageSecret" : value],
    [
      [8, stream(`${FORM} ${FORM_FONT}`, `${secret(value)}${text(PUBLIC_AT, "PublicForm")}`)],
      [9, "<< /Type /OCG /Name (Hidden) >>"],
      [10, stream(`${FORM} /OC 9 0 R /Resources << /XObject << /Fm 8 0 R >> >>`, "/Fm Do")],
      [
        11,
        stream(
          `${FORM} /Group << /S /Transparency >> /Resources << /XObject << /Fm 8 0 R >> /ExtGState << /Full << /ca 1 /CA 1 >> >> >>`,
          "/Full gs /Fm Do",
        ),
      ],
      [12, stream(`${FORM} /Group << /S /Transparency /CS /DeviceGray >>`, "0 0 600 800 re f")],
      [13, "(PageSecret)"],
      [
        14,
        stream(
          "/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 600 800] /XStep 600 /YStep 800 /Resources << /XObject << /Fm 8 0 R >> >>",
          "/Fm Do",
        ),
      ],
      [15, "/OCMD"],
    ],
    {
      catalog: "/OCProperties << /OCGs [9 0 R] /D << /OFF [9 0 R] >> >>",
      page: "/PieceInfo << /A 13 0 R >>",
      resources: REUSE_RESOURCES,
    },
    expect === "visible" ? "ok" : expect,
    expect === "visible" ? ["PublicText", value] : ["PublicText"],
  );

const sharedPart = (
  name: string,
  parts: {
    readonly firstStart?: string;
    readonly firstEnd?: string;
    readonly secondStart?: string;
    readonly secondEnd?: string;
    readonly secondFont?: string;
    readonly extra?: ReadonlyArray<PdfObject>;
  },
  options: Partial<Case> = {},
  part = secret("SharedPartSecret"),
): Case => ({
  name,
  finding: "review-9",
  rects: [TARGET],
  expect: "ok",
  secrets: ["SharedPartSecret"],
  keeps: options.expect === undefined ? ["PublicText"] : [],
  ...options,
  pdf: file([
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [
      2,
      "<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> >>",
    ],
    [3, FONT],
    [4, "<< /Type /Page /Parent 2 0 R /Contents [8 0 R 5 0 R 9 0 R] >>"],
    [5, stream("", part)],
    [
      6,
      `<< /Type /Page /Parent 2 0 R /Contents [10 0 R 5 0 R 11 0 R] ${
        parts.secondFont === undefined ? "" : `/Resources << /Font << /F1 ${parts.secondFont} >> >>`
      } >>`,
    ],
    [8, stream("", parts.firstStart ?? "1 w")],
    [9, stream("", `${parts.firstEnd ?? ""}${CONTROL}`)],
    [10, stream("", parts.secondStart ?? "1 w")],
    [11, stream("", parts.secondEnd ?? "")],
    ...(parts.extra ?? []),
  ]),
});

const SHARED_CODES = Array.from("SharedPtc", (value) => value.charCodeAt(0));
const encoded = (glyph: (code: number) => string): string =>
  `/Encoding << /Type /Encoding /Differences [${SHARED_CODES.map(
    (code) => `${code} /${glyph(code)}`,
  ).join(" ")}] >>`;
const secondType3 = (body: string): ReadonlyArray<PdfObject> => [
  [
    12,
    `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << ${SHARED_CODES.map(
      (code) => `/g${code} 13 0 R`,
    ).join(
      " ",
    )} >> ${encoded((code) => `g${code}`)} /FirstChar 0 /LastChar 255 /Widths [${repeated("600 ", 1024)}] /Resources << >> >>`,
  ],
  [13, stream("", `600 0 0 0 600 700 d1 ${body}`)],
];

const checkbox = (
  name: string,
  entries: string,
  extra: ReadonlyArray<PdfObject>,
  keeps: boolean,
): Case =>
  twoPages(
    name,
    "review-10",
    ["/Fm Do\n", ""],
    [keeps ? "PageSecret" : "AppearanceSecret"],
    [
      [8, stream(`${FORM} ${FORM_FONT}`, secret("AppearanceSecret"))],
      [
        9,
        `<< /Type /Annot /Subtype /Widget /T (box) /Rect [0 0 600 800] /AS /Off /AP << /N << /Off 10 0 R /Yes 8 0 R >> >> ${entries} >>`,
      ],
      [10, stream(FORM, "")],
      [11, "(PageSecret)"],
      ...extra,
    ],
    {
      catalog: `/AcroForm << /Fields [${extra.length === 0 ? "9 0 R" : "12 0 R"}] >>`,
      page: "/PieceInfo << /A 11 0 R >>",
      resources: "/XObject << /Fm 8 0 R >>",
      second: "/Annots [9 0 R]",
    },
    "ok",
    keeps ? ["PublicText", "AppearanceSecret"] : ["PublicText"],
  );

const STRETCHED = flate(
  "/Type /XObject /Subtype /Image /Width 7 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray",
  "PRIVATE",
);

const GRAY_RAMP = Array.from({ length: 128 }, (_, index) =>
  (index * 2).toString(16).padStart(2, "0"),
).join("");

const nestedArrays = (depth: number, last: string): ReadonlyArray<PdfObject> =>
  Array.from({ length: depth }, (_, index) => [
    20 + index,
    index + 1 === depth ? last : `[${21 + index} 0 R]`,
  ]);

const THIN_IMAGE =
  "/Type /XObject /Subtype /Image /Width 16 /Height 2000 /BitsPerComponent 8 /ColorSpace /DeviceGray";
const THIN_ROWS = `ThinImageSecret!${"PublicPixelsRow1".repeat(1999)}`;

const sampled = (name: string, edge: number, removed: string, kept: string): Case => ({
  ...content(
    name,
    "review-11",
    "q 140 0 0 20 100 200 cm /Im1 Do Q\n",
    [removed],
    [[6, STRETCHED]],
    { resources: "/XObject << /Im1 6 0 R >>" },
    "ok",
    ["PublicText", kept],
  ),
  rects: [[90, 190, edge, 240]],
});

const named = (name: string, removed: string, rect: Case["rects"][number]): Case => ({
  ...content(
    name,
    "review-12",
    `q 480 0 0 40 60 690 cm BI /W 40 /H 10 /BPC 8 /CS /I ID ${rows("NamedSpaceSecret", "NamedSpacePublic")}\nEI Q\n${text("1 0 0 1 402 100 Tm", "BesideSecret")}`,
    [removed],
    [],
    { resources: "/ColorSpace << /I /DeviceGray >>" },
    "ok",
    ["PublicText", "NamedSpacePublic"],
  ),
  rects: [rect],
});

const EIGHT_MILLION = 1 << 23;

const marked = (marks: ReadonlyArray<readonly [number, string]>): string => {
  const data = Buffer.alloc(EIGHT_MILLION, 0x80);
  for (const [offset, mark] of marks) data.write(mark, offset, "latin1");
  return data.toString("latin1");
};

const large = (
  name: string,
  size: readonly [number, number],
  rect: Case["rects"][number],
  marks: { readonly removed: readonly [number, string]; readonly kept: readonly [number, string] },
): Case => ({
  ...content(
    name,
    "review-12",
    "q 140 0 0 20 100 200 cm /Im1 Do Q\n",
    [marks.removed[1]],
    [
      [
        6,
        flate(
          `/Type /XObject /Subtype /Image /Width ${size[0]} /Height ${size[1]} /BitsPerComponent 8 /ColorSpace /DeviceGray`,
          marked([marks.removed, marks.kept]),
        ),
      ],
    ],
    { resources: "/XObject << /Im1 6 0 R >>" },
    "ok",
    ["PublicText", marks.kept[1]],
  ),
  rects: [rect],
});

const CASES: ReadonlyArray<Case> = [
  content(
    "image-smask-flate",
    "R07-001",
    HALF_IMAGE,
    ["SmaskSecretFlate"],
    [
      [6, flate(`${IMAGE} /ColorSpace /DeviceRGB /SMask 7 0 R`, rgb)],
      [7, flate(`${IMAGE} /ColorSpace /DeviceGray`, rows("SmaskSecretFlate", "SmaskPublicPixel"))],
    ],
    { resources: "/XObject << /Im1 6 0 R >>" },
    "ok",
    ["PublicText", "SmaskPublicPixel"],
  ),
  content(
    "image-smask-larger-than-image",
    "R07-001",
    HALF_IMAGE,
    ["SmaskSecretLarge"],
    [
      [
        6,
        flate(
          "/Type /XObject /Subtype /Image /Width 2 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /SMask 7 0 R",
          "\x10\x10",
        ),
      ],
      [7, flate(`${IMAGE} /ColorSpace /DeviceGray`, rows("SmaskSecretLarge", "SmaskPublicPixel"))],
    ],
    { resources: "/XObject << /Im1 6 0 R >>" },
    "ok",
    ["PublicText", "SmaskPublicPixel"],
  ),
  content(
    "image-explicit-mask",
    "R07-001",
    HALF_IMAGE,
    ["MaskSecret"],
    [
      [6, flate(`${IMAGE} /ColorSpace /DeviceRGB /Mask 7 0 R`, rgb)],
      [
        7,
        flate(
          "/Type /XObject /Subtype /Image /ImageMask true /Width 160 /Height 10 /BitsPerComponent 1",
          Array.from({ length: 10 }, () => "MaskSecretoooooooooo").join(""),
        ),
      ],
    ],
    { resources: "/XObject << /Im1 6 0 R >>" },
  ),
  content(
    "image-alternates-metadata",
    "sibling",
    HALF_IMAGE,
    ["AlternateSecret", "ImageXmpSecret"],
    [
      [
        6,
        flate(
          `${IMAGE} /ColorSpace /DeviceRGB /Metadata 8 0 R /Alternates [<< /Image 7 0 R /DefaultForPrinting true >>]`,
          rgb,
        ),
      ],
      [7, flate(`${IMAGE} /ColorSpace /DeviceGray`, gray("AlternateSecret"))],
      [8, stream("/Type /Metadata /Subtype /XML", "<x>ImageXmpSecret</x>")],
    ],
    { resources: "/XObject << /Im1 6 0 R >>" },
  ),
  content(
    "inline-image",
    "sibling",
    `q 480 0 0 40 60 690 cm BI /W 40 /H 10 /BPC 8 /CS /G ID ${rows("InlineImageSecret", "InlinePublicPixel")}\nEI Q\n`,
    ["InlineImageSecret"],
    [],
    {},
    "ok",
    ["PublicText", "InlinePublicPixel"],
  ),
  content(
    "inline-image-with-short-names",
    "review-11",
    `q 480 0 0 40 60 690 cm BI /W 40 /H 10 /BPC 8 /CS [/I /G 127 <${GRAY_RAMP}>] /I true ID ${rows("ShortNameSecret", "ShortNamePublic")}\nEI Q\n`,
    ["ShortNameSecret"],
    [],
    {},
    "ok",
    ["PublicText", "ShortNamePublic", "/Interpolate", "/Indexed"],
  ),
  content(
    "inline-stencil",
    "review-11",
    `q 0.2 g 480 0 0 40 60 690 cm BI /W 320 /H 10 /IM true ID ${rows("StencilSecret", "StencilPublic")}\nEI Q\n`,
    ["StencilSecret"],
    [],
    {},
    "ok",
    ["PublicText", "StencilPublic"],
  ),
  content(
    "page-thumbnail",
    "R07-002",
    secret("PageSecret"),
    ["PageSecret", "ThumbnailSecret"],
    [
      [
        6,
        flate(
          "/Width 20 /Height 20 /BitsPerComponent 8 /ColorSpace /DeviceGray",
          gray("ThumbnailSecret"),
        ),
      ],
    ],
    { page: "/Thumb 6 0 R" },
  ),
  content(
    "page-private-data",
    "sibling",
    secret("PageSecret"),
    [
      "PageSecret",
      "PagePieceSecret",
      "CatalogPieceSecret",
      "PageXmpSecret",
      "PageAfSecret",
      "XmpThumbnailSecret",
    ],
    [
      [6, stream("", "PagePieceSecret")],
      [7, stream("", "CatalogPieceSecret")],
      [8, stream("/Type /Metadata /Subtype /XML", "<x>PageXmpSecret</x>")],
      [9, "<< /Type /Filespec /F (a.txt) /EF << /F 10 0 R >> >>"],
      [10, stream("/Type /EmbeddedFile", "PageAfSecret")],
      [
        11,
        stream(
          "/Type /Metadata /Subtype /XML",
          '<x xmlns:g="http://ns.adobe.com/xap/1.0/g/img/"><g:image>XmpThumbnailSecret</g:image></x>',
        ),
      ],
    ],
    {
      page: "/PieceInfo << /App << /LastModified (D:2026) /Private 6 0 R >> >> /Metadata 8 0 R /AF [9 0 R]",
      catalog: "/Metadata 11 0 R /PieceInfo << /App << /LastModified (D:2026) /Private 7 0 R >> >>",
    },
  ),
  annotation(
    "annotation-link-action",
    "R07-003",
    [
      [
        6,
        `<< /Type /Annot /Subtype /Link ${AT_TARGET} /A 7 0 R /AA << /E << /S /JavaScript /JS (LinkScriptSecret) >> >> >>`,
      ],
      [
        7,
        "<< /S /URI /URI (mailto:LinkUriSecret@example.test) /Next << /S /URI /URI (NextActionSecret) >> >>",
      ],
      [
        8,
        "<< /Type /Annot /Subtype /Link /Rect [70 100 280 120] /A << /S /URI /URI (https://example.test/PublicLink) >> >>",
      ],
    ],
    ["LinkUriSecret", "LinkScriptSecret", "NextActionSecret"],
    {},
    ["PublicText", "PublicLink"],
  ),
  annotation(
    "annotation-replies-and-popup",
    "R07-003",
    [
      [
        6,
        `<< /Type /Annot /Subtype /Text ${AT_TARGET} /T (AuthorSecret) /Contents (NoteSecret) /Popup 7 0 R >>`,
      ],
      [
        7,
        "<< /Type /Annot /Subtype /Popup /Rect [400 100 500 200] /Parent 6 0 R /Contents (PopupSecret) >>",
      ],
      [
        8,
        "<< /Type /Annot /Subtype /Text /Rect [400 300 420 320] /IRT 6 0 R /T (ReplierSecret) /Contents (ReplySecret) >>",
      ],
      [
        9,
        "<< /Type /Annot /Subtype /Text /Rect [400 300 420 320] /IRT 8 0 R /Contents (NestedReplySecret) >>",
      ],
      [10, "<< /Type /Annot /Subtype /Text /Rect [400 400 420 420] /Contents (PublicNote) >>"],
    ],
    [
      "AuthorSecret",
      "NoteSecret",
      "PopupSecret",
      "ReplierSecret",
      "ReplySecret",
      "NestedReplySecret",
    ],
    {},
    ["PublicText", "PublicNote"],
  ),
  annotation(
    "annotation-file-attachment",
    "R07-003",
    [
      [
        6,
        `<< /Type /Annot /Subtype /FileAttachment ${AT_TARGET} /FS 7 0 R /Contents (AttachmentNoteSecret) >>`,
      ],
      [7, "<< /Type /Filespec /F (AttachmentNameSecret.txt) /EF << /F 8 0 R >> >>"],
      [8, stream("/Type /EmbeddedFile", "AttachmentBodySecret")],
      [9, "<< /Type /Filespec /F (PublicFile.txt) /EF << /F 10 0 R >> >>"],
      [10, stream("/Type /EmbeddedFile", "PublicFileBody")],
    ],
    ["AttachmentNoteSecret", "AttachmentNameSecret", "AttachmentBodySecret"],
    {
      catalog:
        "/AF [7 0 R] /Names << /EmbeddedFiles << /Names [(AttachmentNameSecret.txt) 7 0 R (PublicFile.txt) 9 0 R] >> >>",
    },
    ["PublicText", "PublicFileBody"],
  ),
  annotation("annotation-direct-dictionary", "R07-003", [], ["DirectAnnotationSecret"], {
    page: `/Annots [<< /Type /Annot /Subtype /Link ${AT_TARGET} /A << /S /URI /URI (DirectAnnotationSecret) >> >>]`,
  }),
  annotation(
    "annotation-duplicate-key",
    "sibling",
    [
      [
        6,
        "<< /Type /Annot /Subtype /Link /Rect [70 100 280 120] /A << /S /URI /URI (PublicLink) >> >>",
      ],
    ],
    ["DuplicateKeySecret"],
    {
      page: `/Annots [6 0 R] /Annots [<< /Type /Annot /Subtype /Link ${AT_TARGET} /A << /S /URI /URI (DuplicateKeySecret) >> >>]`,
    },
    ["PublicText", "PublicLink"],
  ),
  annotation("annotation-without-rect", "R07-003", [], ["UnplacedAnnotationSecret"], {
    page: "/Annots [<< /Type /Annot /Subtype /Text /Contents (UnplacedAnnotationSecret) >>]",
  }),
  annotation(
    "widget-choice-and-button",
    "R07-003",
    [
      [
        6,
        `<< /Type /Annot /Subtype /Widget /FT /Ch /T (choice) /V (ValueSecret) /I [0] /TU (TooltipSecret) /Opt [(OptionSecret) (OtherSecret)] /A << /S /URI /URI (WidgetActionSecret) >> /AA << /K << /S /JavaScript /JS (FormatSecret) >> >> ${AT_TARGET} /P 4 0 R >>`,
      ],
      [
        7,
        `<< /Type /Annot /Subtype /Widget /FT /Btn /Ff 65536 /T (button) /MK << /CA (CaptionSecret) /RC (RolloverSecret) /I 8 0 R >> ${AT_TARGET} /P 4 0 R >>`,
      ],
      [8, stream(`${FORM} ${FORM_FONT}`, secret("IconSecret"))],
      [
        9,
        "<< /Type /Annot /Subtype /Widget /FT /Tx /T (city) /V (PublicCity) /Rect [70 100 280 120] /P 4 0 R >>",
      ],
    ],
    [
      "ValueSecret",
      "TooltipSecret",
      "OptionSecret",
      "OtherSecret",
      "WidgetActionSecret",
      "FormatSecret",
      "CaptionSecret",
      "RolloverSecret",
      "IconSecret",
    ],
    { catalog: "/AcroForm << /Fields [6 0 R 7 0 R 9 0 R] >>" },
    ["PublicText", "PublicCity"],
  ),
  annotation(
    "widget-inline-field-and-parent",
    "R07-003",
    [
      [6, `<< /Type /Annot /Subtype /Widget ${AT_TARGET} /P 4 0 R /Parent 7 0 R >>`],
      [
        7,
        "<< /FT /Tx /T (parent) /V (ParentValueSecret) /DV (ParentDefaultSecret) /TU (ParentTooltipSecret) /Kids [6 0 R] >>",
      ],
    ],
    [
      "ParentValueSecret",
      "ParentDefaultSecret",
      "ParentTooltipSecret",
      "InlineFieldSecret",
      "InlineKidSecret",
    ],
    {
      catalog: `/AcroForm << /Fields [7 0 R << /FT /Tx /T (inline) /V (InlineFieldSecret) /P 4 0 R ${AT_TARGET} >> << /T (group) /TU (InlineFieldSecret) /Kids [<< /FT /Tx /V (InlineKidSecret) /P 4 0 R ${AT_TARGET} >>] >>] >>`,
    },
  ),
  content(
    "acroform-xfa",
    "R07-003",
    secret("PageSecret"),
    ["PageSecret", "XfaDatasetSecret", "XfaTemplateSecret"],
    [
      [6, stream("", "<template>XfaTemplateSecret</template>")],
      [7, flate("", "<data>XfaDatasetSecret</data>")],
    ],
    { catalog: "/AcroForm << /Fields [] /XFA [(template) 6 0 R (datasets) 7 0 R] >>" },
  ),
  content(
    "marked-content-named-properties",
    "R07-004",
    `/Span /MC0 BDC ${secret("PageSecret")}EMC\n/Span /MC1 BDC ${text("1 0 0 1 72 500 Tm", "PublicSpan")}EMC\n`,
    [
      "PageSecret",
      "PropertyActualSecret",
      "PropertyAltSecret",
      "StructActualSecret",
      "StructAltSecret",
      "StructExpansionSecret",
      "StructTitleSecret",
    ],
    [
      [6, "<< /MCID 0 /ActualText (PropertyActualSecret) /Alt (PropertyAltSecret) >>"],
      [7, "<< /Type /StructTreeRoot /K [8 0 R 9 0 R] >>"],
      [
        8,
        "<< /Type /StructElem /S /Span /P 7 0 R /Pg 4 0 R /K 0 /ActualText (StructActualSecret) /Alt (StructAltSecret) /E (StructExpansionSecret) /T (StructTitleSecret) >>",
      ],
      [9, "<< /Type /StructElem /S /Span /P 7 0 R /Pg 4 0 R /K 1 /ActualText (PublicActual) >>"],
    ],
    {
      catalog: "/StructTreeRoot 7 0 R",
      resources: "/Properties << /MC0 6 0 R /MC1 << /MCID 1 >> >>",
    },
    "ok",
    ["PublicText", "PublicSpan", "PublicActual"],
  ),
  content(
    "marked-content-inline-alternates",
    "R07-004",
    `/Span << /MCID 0 /Alt (InlineAltSecret) /E (InlineExpansionSecret) >> BDC ${secret("PageSecret")}EMC\n/Tag << /ActualText (PointSecret) >> DP\n`,
    ["PageSecret", "InlineAltSecret", "InlineExpansionSecret", "PointSecret"],
  ),
  content(
    "marked-content-shared-properties",
    "R07-004",
    `/Span /MC0 BDC ${secret("PageSecret")}EMC\n`,
    ["PageSecret", "SharedPropertySecret"],
    [
      [
        6,
        "<< /Font << /F1 3 0 R >> /Properties << /MC0 << /MCID 0 /ActualText (SharedPropertySecret) >> >> >>",
      ],
    ],
    { inherits: true, pages: "/Resources 6 0 R" },
  ),
  content(
    "structure-form-marked-content",
    "R07-004",
    "/Fm1 Do\n",
    ["PageSecret", "StreamStructSecret"],
    [
      [
        6,
        stream(
          `${FORM} ${FORM_FONT} /StructParents 1`,
          `/Span << /MCID 7 >> BDC ${secret("PageSecret")}EMC\n`,
        ),
      ],
      [7, "<< /Type /StructTreeRoot /K 8 0 R >>"],
      [
        8,
        "<< /Type /StructElem /S /Span /P 7 0 R /K << /Type /MCR /Stm 6 0 R /MCID 7 >> /ActualText (StreamStructSecret) >>",
      ],
    ],
    { catalog: "/StructTreeRoot 7 0 R", resources: "/XObject << /Fm1 6 0 R >>" },
  ),
  content(
    "form-inherits-page-resources",
    "R07-005",
    "/Fm1 Do\n",
    ["InheritedImageSecret"],
    [
      [6, stream(FORM, "q 200 0 0 30 70 695 cm /Im1 Do Q\n")],
      [7, flate(`${IMAGE} /ColorSpace /DeviceGray`, gray("InheritedImageSecret"))],
    ],
    { resources: "/XObject << /Fm1 6 0 R /Im1 7 0 R >>" },
  ),
  content(
    "resources-inherited-from-page-tree",
    "R07-005",
    "q 200 0 0 30 70 695 cm /Im1 Do Q\n/Fm1 Do\n",
    ["TreeImageSecret"],
    [
      [6, "<< /Font << /F1 3 0 R >> /XObject << /Im1 7 0 R /Fm1 8 0 R >> >>"],
      [7, flate(`${IMAGE} /ColorSpace /DeviceGray`, gray("TreeImageSecret"))],
      [8, stream(`${FORM} /Resources 6 0 R`, text("1 0 0 1 72 200 Tm", "PublicForm"))],
    ],
    { inherits: true, pages: "/Resources 6 0 R" },
    "ok",
    ["PublicText", "PublicForm"],
  ),
  content(
    "font-unloadable",
    "R07-006",
    `BT /F2 12 Tf 1 0 0 1 40 700 Tm (xxxx FontSecret) Tj ET\n`,
    ["FontSecret"],
    [[6, "<< /Type /Font /Subtype /Type0 /BaseFont /Broken /Encoding /Identity-H >>"]],
    { resources: "", page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
    "unsupportedFeature",
  ),
  content(
    "font-unknown-cmap",
    "R07-006",
    `BT /F2 12 Tf 1 0 0 1 40 700 Tm (xxxx CmapSecret) Tj ET\n`,
    ["CmapSecret"],
    [
      [
        6,
        "<< /Type /Font /Subtype /Type0 /BaseFont /Ryumin /Encoding /90ms-RKSJ-H /DescendantFonts [7 0 R] >>",
      ],
      [
        7,
        "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Ryumin /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> >>",
      ],
    ],
    { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
    "unsupportedFeature",
  ),
  content(
    "font-from-graphics-state",
    "R07-006",
    `BT /GS1 gs 1 0 0 1 40 700 Tm (xxxx GraphicsStateSecret) Tj ET\n`,
    ["GraphicsStateSecret"],
    [],
    { resources: "/ExtGState << /GS1 << /Font [3 0 R 12] >> >>" },
  ),
  content(
    "form-depth-limit",
    "R07-006",
    "/Fm1 Do\n",
    ["DeepFormSecret"],
    nestedForms(30),
    { resources: "/XObject << /Fm1 20 0 R >>" },
    "limitExceeded",
  ),
  content(
    "form-undecodable",
    "R07-006",
    "/Fm1 Do\n",
    ["UndecodableSecret"],
    [[6, stream(`${FORM} ${FORM_FONT} /Filter /UnknownDecode`, secret("UndecodableSecret"))]],
    { resources: "/XObject << /Fm1 6 0 R >>" },
    "unsupportedFeature",
  ),
  content(
    "form-indirect-matrix",
    "R07-006",
    "/Fm1 Do\n",
    ["IndirectMatrixSecret"],
    [
      [
        6,
        stream(
          `${FORM} /Matrix 7 0 R ${FORM_FONT}`,
          text("1 0 0 1 2 2 Tm", "IndirectMatrixSecret"),
        ),
      ],
      [7, "[1 0 0 1 70 698]"],
    ],
    { resources: "/XObject << /Fm1 6 0 R >>" },
  ),
  content(
    "form-malformed-matrix",
    "R07-006",
    "/Fm1 Do\n",
    ["MalformedMatrixSecret"],
    [
      [
        6,
        stream(
          `${FORM} /Matrix [1 0 0 1] ${FORM_FONT}`,
          text("1 0 0 1 2 2 Tm", "MalformedMatrixSecret"),
        ),
      ],
    ],
    { resources: "/XObject << /Fm1 6 0 R >>" },
    "invalidPdf",
  ),
  content(
    "form-self-reference",
    "R07-006",
    "/Fm1 Do\n",
    ["RecursiveSecret"],
    [
      [
        6,
        stream(
          `${FORM} /Resources << /Font << /F1 3 0 R >> /XObject << /Fm1 6 0 R >> >>`,
          `${secret("RecursiveSecret")}/Fm1 Do\n`,
        ),
      ],
    ],
    { resources: "/XObject << /Fm1 6 0 R >>" },
  ),
  content(
    "tiling-pattern",
    "R07-006",
    "/Pattern cs /P1 scn 0 0 600 800 re f\n",
    ["PatternSecret"],
    [
      [
        6,
        stream(
          `/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 600 800] /XStep 600 /YStep 800 ${FORM_FONT}`,
          secret("PatternSecret"),
        ),
      ],
    ],
    { resources: "/Pattern << /P1 6 0 R >>" },
    "unsupportedFeature",
  ),
  content(
    "tiling-pattern-outside-target",
    "R07-006",
    `${secret("PageSecret")}q /Pattern cs /P1 scn 10 10 100 100 re f Q\n`,
    ["PageSecret"],
    [
      [
        6,
        stream(
          "/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 600 800] /XStep 600 /YStep 800 /Resources << >>",
          "1 0 0 rg 0 0 77.125 5 re f",
        ),
      ],
    ],
    { resources: "/Pattern << /P1 6 0 R >>" },
    "ok",
    ["PublicText", "77.125"],
  ),
  content(
    "mesh-shading",
    "sibling",
    "/Sh1 sh\n",
    ["MeshSecret"],
    [
      [
        6,
        stream(
          "/ShadingType 5 /ColorSpace /DeviceGray /BitsPerCoordinate 8 /BitsPerComponent 8 /VerticesPerRow 2 /Decode [0 600 0 800 0 1]",
          repeated("MeshSecret", 30),
        ),
      ],
    ],
    { resources: "/Shading << /Sh1 6 0 R >>" },
    "unsupportedFeature",
  ),
  content(
    "soft-mask-group",
    "sibling",
    "/GS1 gs 0 0 600 800 re f\n",
    ["SoftMaskSecret"],
    [
      [6, "<< /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G 7 0 R >> >>"],
      [
        7,
        stream(
          `${FORM} ${FORM_FONT} /Group << /S /Transparency /CS /DeviceGray >>`,
          `1 g ${secret("SoftMaskSecret")}${text("1 0 0 1 72 100 Tm", "PublicMaskText")}`,
        ),
      ],
    ],
    { resources: "/ExtGState << /GS1 6 0 R >>" },
    "ok",
    ["PublicText", "PublicMaskText"],
  ),
  content(
    "type3-glyph",
    "sibling",
    `BT /T3 24 Tf ${SECRET_AT} (a) Tj 1 0 0 1 72 200 Tm (b) Tj ET\n`,
    ["GlyphProcedureSecret", "GlyphImageSecret"],
    [
      [6, TYPE3_FONT("/a 7 0 R /b 8 0 R", "/XObject << /Im1 9 0 R >>")],
      [
        7,
        stream(
          "",
          "1000 0 d0 BT /F1 100 Tf (GlyphProcedureSecret) Tj ET q 900 0 0 900 0 0 cm /Im1 Do Q",
        ),
      ],
      [8, stream("", "1000 0 d0 BT /F1 100 Tf (PublicGlyph) Tj ET")],
      [9, flate(`${IMAGE} /ColorSpace /DeviceGray`, gray("GlyphImageSecret"))],
    ],
    { page: "/Resources << /Font << /F1 3 0 R /T3 6 0 R >> >>", inherits: true },
    "ok",
    ["PublicText", "PublicGlyph"],
  ),
  content(
    "optional-content-hidden",
    "sibling",
    `/OC /OC0 BDC ${secret("HiddenLayerSecret")}EMC\n`,
    ["HiddenLayerSecret"],
    [[6, "<< /Type /OCG /Name (PublicLayer) >>"]],
    {
      catalog: "/OCProperties << /OCGs [6 0 R] /D << /OFF [6 0 R] >> >>",
      resources: "/Properties << /OC0 6 0 R >>",
    },
    "ok",
    ["PublicText", "PublicLayer"],
  ),
  content(
    "vector-outlines",
    "sibling",
    `${OUTLINE}20 710 m 500 710 l S\n60.5 740 m 111 700 222 700 299 740 c S\n0 0 600 800 re W n\n`,
    ["111.375", "131.875", "140.625"],
    [],
    {},
    "ok",
    ["PublicText", "20 710 m", "500 710 l"],
  ),
  content(
    "unreferenced-and-shared-names",
    "R07-005",
    "q 200 0 0 30 70 695 cm /Im1 Do Q\n",
    ["AliasImageSecret", "OrphanSecret"],
    [
      [6, flate(`${IMAGE} /ColorSpace /DeviceGray`, gray("AliasImageSecret"))],
      [7, stream("", "OrphanSecret")],
      [
        8,
        "<< /Type /StructTreeRoot /K << /Type /StructElem /S /Figure /K << /Type /OBJR /Obj 6 0 R >> >> >>",
      ],
    ],
    { resources: "/XObject << /Im1 6 0 R /Alias 6 0 R >>", catalog: "/StructTreeRoot 8 0 R" },
  ),
  content(
    "font-mixed-length-codes",
    "R07-006",
    "BT /F2 12 Tf 1 0 0 1 20 700 Tm (KeepIt\\201\\101\\201\\101MixedLengthSecret) Tj ET\n",
    ["MixedLengthSecret"],
    [
      [
        6,
        "<< /Type /Font /Subtype /Type0 /BaseFont /Mixed /Encoding 7 0 R /DescendantFonts [8 0 R] >>",
      ],
      [
        7,
        stream(
          "/Type /CMap /CMapName /Mixed",
          "begincmap 2 begincodespacerange <00> <7F> <8140> <9FFC> endcodespacerange 2 begincidrange <00> <7F> 0 <8140> <8150> 200 endcidrange endcmap",
        ),
      ],
      [
        8,
        "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Mixed /DW 500 /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>",
      ],
    ],
    { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
    "ok",
    ["PublicText", "KeepIt"],
  ),
  {
    name: "content-part-undecodable",
    finding: "R07-006",
    rects: [TARGET],
    expect: "unsupportedFeature",
    secrets: ["UndecodablePartSecret"],
    keeps: [],
    pdf: file([
      ...document("").filter(([number]) => number !== 4),
      [
        4,
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents [5 0 R 6 0 R] /Resources << /Font << /F1 3 0 R >> >> >>",
      ],
      [6, stream("/Filter /JBIG2Decode", secret("UndecodablePartSecret"))],
    ]),
  },
  content(
    "structure-parent-tree-orphan",
    "R07-004",
    `/P << /MCID 0 >> BDC\n${secret("PageSecret")}EMC\n`,
    ["PageSecret", "OrphanElementSecret"],
    [
      [6, "<< /Type /StructTreeRoot /ParentTree << /Nums [0 [7 0 R]] >> >>"],
      [
        7,
        "<< /Type /StructElem /S /P /P 6 0 R /Pg 4 0 R /K 0 /ActualText (OrphanElementSecret) >>",
      ],
    ],
    { catalog: "/StructTreeRoot 6 0 R", page: "/StructParents 0" },
  ),
  content(
    "unreferenced-name-collision",
    "R07-005",
    `${secret("PageSecret")}/Fm1 Do\n`,
    ["PageSecret", "UnpaintedSecret"],
    [
      [6, flate(`${IMAGE} /ColorSpace /DeviceGray`, gray("UnpaintedSecret"))],
      [
        7,
        stream(
          `${FORM} /Resources << /XObject << /Im9 8 0 R >> >>`,
          "q 50 0 0 50 10 10 cm /Im9 Do Q\n",
        ),
      ],
      [8, flate(`${IMAGE} /ColorSpace /DeviceGray`, gray("PublicPixels"))],
    ],
    { resources: "/XObject << /Im9 6 0 R /Fm1 7 0 R >>" },
    "ok",
    ["PublicText", "PublicPixels"],
  ),
  content(
    "tiling-pattern-stroke",
    "R07-006",
    "/Pattern CS /P1 SCN 80 w 70 660 m 290 660 l S\n",
    ["StrokePatternSecret"],
    [
      [
        6,
        stream(
          "/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 600 800] /XStep 600 /YStep 800 /Resources << /Font << /F1 3 0 R >> >>",
          secret("StrokePatternSecret"),
        ),
      ],
    ],
    { resources: "/Pattern << /P1 6 0 R >>" },
    "unsupportedFeature",
  ),
  {
    name: "earlier-revision",
    finding: "sibling",
    rects: [TARGET],
    expect: "ok",
    secrets: ["EarlierRevisionSecret", "LatestRevisionSecret"],
    keeps: ["PublicText"],
    pdf: append(
      file(document(`${secret("EarlierRevisionSecret")}${CONTROL}`)),
      [5, stream("", `${secret("LatestRevisionSecret")}${CONTROL}`)],
      6,
    ),
  },
  {
    name: "shared-with-untouched-page",
    finding: "R07-005",
    rects: [TARGET],
    expect: "ok",
    secrets: ["FirstPageSecret", "UnpaintedSecret"],
    keeps: ["PublicText", "SharedLogoPixels", "SecondPageText"],
    pdf: file([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [
        2,
        "<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 /MediaBox [0 0 600 800] /Resources 8 0 R >>",
      ],
      [3, FONT],
      [4, "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>"],
      [
        5,
        stream(
          "",
          `${secret("FirstPageSecret")}q 200 0 0 30 70 695 cm /Logo Do /Unpainted Do Q\n${CONTROL}`,
        ),
      ],
      [6, "<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>"],
      [
        7,
        stream(
          "",
          `${text("1 0 0 1 72 700 Tm", "SecondPageText")}q 50 0 0 50 10 10 cm /Logo Do Q\n`,
        ),
      ],
      [8, "<< /Font << /F1 3 0 R >> /XObject << /Logo 9 0 R /Unpainted 10 0 R >> >>"],
      [9, flate(`${IMAGE} /ColorSpace /DeviceGray`, gray("SharedLogoPixels"))],
      [10, flate(`${IMAGE} /ColorSpace /DeviceGray`, gray("UnpaintedSecret"))],
    ]),
  },
  twoPages(
    "shared-form-clipped-away",
    "review-1",
    ["/Fm Do\n", clipped(LOW_CLIP, "/Fm Do")],
    ["SharedFormSecret"],
    [
      [
        8,
        stream(
          `${FORM} ${FORM_FONT}`,
          `${secret("SharedFormSecret")}${text(PUBLIC_AT, "PublicForm")}`,
        ),
      ],
    ],
    { resources: "/XObject << /Fm 8 0 R >>" },
    "ok",
    ["PublicText", "PublicForm"],
  ),
  twoPages(
    "shared-form-visible",
    "review-1",
    ["/Fm Do\n", clipped("50 680 300 60 re W n", "/Fm Do")],
    ["PageSecret"],
    [
      [8, stream(`${FORM} ${FORM_FONT}`, text(SECRET_AT, "VisibleElsewhere"))],
      [9, "(PageSecret)"],
    ],
    { page: "/PieceInfo << /A 9 0 R >>", resources: "/XObject << /Fm 8 0 R >>" },
    "ok",
    ["PublicText", "VisibleElsewhere"],
  ),
  twoPages(
    "shared-form-clipped-by-several-outlines",
    "review-1",
    ["/Fm Do\n", clipped("0 0 20 800 re 400 0 20 800 re W n", "/Fm Do")],
    ["SharedFormSecret"],
    [[8, stream(`${FORM} ${FORM_FONT}`, secret("SharedFormSecret"))]],
    { resources: "/XObject << /Fm 8 0 R >>" },
    "unsupportedFeature",
  ),
  twoPages(
    "shared-form-clipped-by-its-own-path",
    "review-1",
    ["/Fm Do\n", "/Fm Do\n"],
    ["SelfClippedSecret"],
    [
      [
        8,
        stream(
          `${FORM} ${FORM_FONT}`,
          `${clipped(LOW_CLIP, secret("SelfClippedSecret"))}${text(PUBLIC_AT, "PublicForm")}`,
        ),
      ],
    ],
    { resources: "/XObject << /Fm 8 0 R >>" },
    "ok",
    ["PublicText", "PublicForm"],
  ),
  twoPages(
    "shared-form-outside-the-crop-box",
    "review-1",
    ["/Fm Do\n", "/Fm Do\n"],
    ["CroppedFormSecret"],
    [[8, stream(`${FORM} ${FORM_FONT}`, secret("CroppedFormSecret"))]],
    { resources: "/XObject << /Fm 8 0 R >>", second: "/CropBox [0 0 600 400]" },
  ),
  {
    ...twoPages(
      "shared-content-outside-the-crop-box",
      "review-1",
      [secret("CroppedPageSecret"), ""],
      ["CroppedPageSecret"],
      [],
      {
        second: "/CropBox [0 0 600 400]",
      },
    ),
    pdf: file([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [
        2,
        "<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> >>",
      ],
      [3, FONT],
      [4, "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>"],
      [5, stream("", `${secret("CroppedPageSecret")}${CONTROL}`)],
      [6, "<< /Type /Page /Parent 2 0 R /Contents 5 0 R /CropBox [0 0 600 400] >>"],
    ]),
  },
  twoPages(
    "shared-image-clipped-away",
    "review-1",
    [HALF_IMAGE, clipped("300 690 240 40 re W n 480 0 0 40 60 690 cm", "/Im1 Do")],
    ["SharedImageSecret"],
    [
      [
        8,
        flate(`${IMAGE} /ColorSpace /DeviceGray`, rows("SharedImageSecret", "PublicPixelsOutside")),
      ],
    ],
    { resources: "/XObject << /Im1 8 0 R >>" },
    "ok",
    ["PublicText", "PublicPixelsOutside"],
  ),
  twoPages(
    "shared-image-in-an-ordinary-clip",
    "review-1",
    [HALF_IMAGE, clipped("60 90 480 40 re W n 480 0 0 40 60 90 cm", "/Im1 Do")],
    ["PageSecret"],
    [
      [8, flate(`${IMAGE} /ColorSpace /DeviceGray`, rows("VisibleImage", "PublicPixelsOutside"))],
      [9, "(PageSecret)"],
    ],
    { page: "/PieceInfo << /A 9 0 R >>", resources: "/XObject << /Im1 8 0 R >>" },
    "ok",
    ["PublicText", "VisibleImage"],
  ),
  twoPages(
    "shared-image-mask-clipped-away",
    "review-1",
    [HALF_IMAGE, clipped("300 690 240 40 re W n 480 0 0 40 60 690 cm", "/Im1 Do")],
    ["SharedMaskSecret"],
    [
      [8, flate(`${IMAGE} /ColorSpace /DeviceRGB /SMask 9 0 R`, rgb)],
      [9, flate(`${IMAGE} /ColorSpace /DeviceGray`, rows("SharedMaskSecret", "PublicMaskOutside"))],
    ],
    { resources: "/XObject << /Im1 8 0 R >>" },
    "ok",
    ["PublicText", "PublicMaskOutside"],
  ),
  twoPages(
    "shared-type3-glyph-clipped-away",
    "review-1",
    [
      "BT /F2 200 Tf 1 0 0 1 80 600 Tm (a) Tj ET\n",
      clipped(LOW_CLIP, "BT /F2 200 Tf 1 0 0 1 80 600 Tm (a) Tj ET"),
    ],
    ["Type3GlyphSecret"],
    [
      [8, TYPE3_FONT("/a 9 0 R")],
      [9, stream("", `1000 0 0 0 1000 1000 d1\nBT /F1 100 Tf 0 0 Td (Type3GlyphSecret) Tj ET\n`)],
    ],
    { pages: "/F2 8 0 R" },
  ),
  twoPages(
    "shared-soft-mask-clipped-away",
    "review-1",
    ["/G1 gs 0 0 600 800 re f\n", clipped(LOW_CLIP, "/G1 gs 0 0 600 800 re f")],
    ["SharedGroupSecret"],
    [
      [8, "<< /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G 9 0 R >> >>"],
      [
        9,
        stream(
          `${FORM} /Group << /S /Transparency /CS /DeviceGray >> ${FORM_FONT}`,
          secret("SharedGroupSecret"),
        ),
      ],
    ],
    { resources: "/ExtGState << /G1 8 0 R >>" },
  ),
  twoPages(
    "removed-appearance-clipped-elsewhere",
    "review-1",
    ["", clipped(LOW_CLIP, "/Fm Do")],
    ["AppearanceFormSecret"],
    [
      [8, stream(`${FORM} ${FORM_FONT}`, secret("AppearanceFormSecret"))],
      [9, `<< /Type /Annot /Subtype /Stamp ${AT_TARGET} /AP << /N 8 0 R >> >>`],
    ],
    { page: "/Annots [9 0 R]", resources: "/XObject << /Fm 8 0 R >>" },
  ),
  content(
    "font-widths-from-differences",
    "review-2",
    `BT /F2 12 Tf 1 0 0 1 -200 700 Tm (${"i".repeat(36)}) Tj (HiddenByWidths) Tj ET\n`,
    ["HiddenByWidths"],
    [[6, WIDE_FONT]],
    { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
  ),
  content(
    "font-widths-unknown",
    "review-2",
    "BT /F2 12 Tf 1 0 0 1 20 700 Tm (i) Tj (HiddenByWidths) Tj ET\n",
    ["HiddenByWidths"],
    [[6, "<< /Type /Font /Subtype /Type1 /BaseFont /Unlisted /Encoding /WinAnsiEncoding >>"]],
    { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
    "unsupportedFeature",
  ),
  content(
    "font-widths-unknown-on-another-line",
    "review-2",
    `${secret("PageSecret")}BT /F2 12 Tf 1 0 0 1 20 500 Tm (UnmeasuredLine) Tj ET\n`,
    ["PageSecret"],
    [[6, "<< /Type /Font /Subtype /Type1 /BaseFont /Unlisted /Encoding /WinAnsiEncoding >>"]],
    { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
    "ok",
    ["PublicText", "UnmeasuredLine"],
  ),
  content(
    "font-map-of-removed-text",
    "review-3",
    mapped(SECRET_AT, "ab"),
    [...SPELLED, "HiddenGlyphA", "HiddenGlyphB"],
    [
      [6, MAPPED_FONT],
      [9, bfchars(SPELLING)],
    ],
    { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
  ),
  content(
    "font-map-still-in-use",
    "review-3",
    `${mapped(SECRET_AT, "ab")}${mapped("1 0 0 1 72 500 Tm", "c")}`,
    [...SPELLED, "HiddenGlyphA", "HiddenGlyphB"],
    [
      [6, MAPPED_FONT],
      [9, bfchars(SPELLING)],
    ],
    { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
    "ok",
    ["PublicText", KEPT_SPELLING, "KeptGlyph"],
  ),
  content(
    "font-map-of-an-inline-font",
    "review-3",
    `${mapped(SECRET_AT, "ab")}${mapped("1 0 0 1 72 500 Tm", "c")}`,
    [...SPELLED, "HiddenGlyphA", "HiddenGlyphB"],
    [[9, bfchars(SPELLING)]],
    { page: `/Resources << /Font << /F1 3 0 R /F2 ${MAPPED_FONT} >> >>`, inherits: true },
    "ok",
    ["PublicText", KEPT_SPELLING],
  ),
  twoPages(
    "font-map-shared-between-fonts",
    "review-3",
    [mapped(SECRET_AT, "ab"), `${mapped("1 0 0 1 72 500 Tm", "c").replace("/F2", "/F3")}`],
    SPELLED,
    [
      [8, MAPPED_FONT],
      [9, bfchars(SPELLING)],
      [10, MAPPED_FONT.replace("ABCDEF", "GHIJKL")],
    ],
    { pages: "/F2 8 0 R /F3 10 0 R" },
    "ok",
    ["PublicText", KEPT_SPELLING],
  ),
  twoPages(
    "font-map-used-on-another-page",
    "review-3",
    [mapped(SECRET_AT, "ab"), mapped("1 0 0 1 72 500 Tm", "abc")],
    ["PageSecret"],
    [
      [8, MAPPED_FONT],
      [9, bfchars(SPELLING)],
      [10, "(PageSecret)"],
    ],
    { page: "/PieceInfo << /A 10 0 R >>", pages: "/F2 8 0 R" },
    "ok",
    ["PublicText", ...SPELLED],
  ),
  content(
    "font-map-in-a-form",
    "review-3",
    "/Fm Do\n",
    [...SPELLED, "HiddenGlyphA"],
    [
      [6, MAPPED_FONT],
      [
        7,
        stream(
          `${FORM} /Resources << /Font << /F2 6 0 R >> >>`,
          `${mapped(SECRET_AT, "ab")}${mapped("1 0 0 1 72 500 Tm", "c")}`,
        ),
      ],
      [9, bfchars(SPELLING)],
    ],
    { resources: "/XObject << /Fm 7 0 R >>" },
    "ok",
    ["PublicText", KEPT_SPELLING],
  ),
  annotation(
    "font-map-in-an-appearance",
    "review-3",
    [
      [
        6,
        `<< /Type /Annot /Subtype /Widget /FT /Tx /T (field) /V (FieldSecret) ${AT_TARGET} /AP << /N 7 0 R >> >>`,
      ],
      [7, stream(`${FORM} /Resources << /Font << /F2 8 0 R >> >>`, mapped(SECRET_AT, "ab"))],
      [8, MAPPED_FONT],
      [9, bfchars(SPELLING)],
    ],
    ["FieldSecret", ...SPELLED, "HiddenGlyphA"],
    {
      catalog:
        "/AcroForm << /Fields [6 0 R] /DR << /Font << /F2 8 0 R >> >> /DA (/F2 12 Tf 0 g) >>",
    },
  ),
  content(
    "font-program-glyph-names",
    "review-3",
    `${mapped(SECRET_AT, "ab")}${mapped("1 0 0 1 72 500 Tm", "c")}`,
    ["HiddenGlyphA", "HiddenGlyphB"],
    [
      [
        6,
        "<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+Tiny /FirstChar 97 /LastChar 99 /Widths [500 500 500] /FontDescriptor 7 0 R >>",
      ],
      [
        7,
        "<< /Type /FontDescriptor /FontName /ABCDEF+Tiny /Flags 4 /Ascent 800 /Descent -200 /CharSet (/HiddenGlyphA/HiddenGlyphB/KeptGlyph) /FontFile 8 0 R >>",
      ],
      [8, flate("", type1Program(["HiddenGlyphA", "HiddenGlyphB", "KeptGlyph"]))],
    ],
    { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
    "ok",
    ["PublicText", "KeptGlyph"],
  ),
  content(
    "font-type3-glyph-names",
    "review-3",
    "BT /F2 20 Tf 1 0 0 1 80 700 Tm (a) Tj ET\nBT /F2 20 Tf 1 0 0 1 80 500 Tm (b) Tj ET\n",
    ["HiddenProcedure"],
    [
      [
        6,
        TYPE3_FONT("/HiddenProcedure 7 0 R /KeptProcedure 8 0 R").replace(
          "/a /b",
          "/HiddenProcedure /KeptProcedure",
        ),
      ],
      [7, stream("", "1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f\n")],
      [8, stream("", "1000 0 0 0 1000 1000 d1 0 0 500 1000 re f\n")],
    ],
    { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
    "ok",
    ["PublicText", "KeptProcedure"],
  ),
  content(
    "described-rectangle-matching-the-target",
    "review-4",
    `${DESCRIBED}60 690 240 40 re f\nEMC\n`,
    DESCRIPTIONS,
  ),
  content(
    "described-strokes-crossing-the-target",
    "review-4",
    `${DESCRIBED}110 680 m 110 740 l 140 680 m 140 740 l S\nEMC\n`,
    DESCRIPTIONS,
  ),
  content(
    "described-wide-stroke-beside-the-target",
    "review-4",
    `${DESCRIBED}40 w 50 680 m 50 740 l S\nEMC\n`,
    DESCRIPTIONS,
  ),
  content(
    "described-gradient",
    "review-4",
    `${DESCRIBED}q 60 690 240 40 re W n /Sh1 sh Q\nEMC\n`,
    DESCRIPTIONS,
    [
      [
        6,
        "<< /ShadingType 2 /ColorSpace /DeviceGray /Coords [60 0 300 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [0] /C1 [1] /N 1 >> >>",
      ],
    ],
    { resources: "/Shading << /Sh1 6 0 R >>" },
  ),
  content(
    "described-image",
    "review-4",
    `${DESCRIBED}${HALF_IMAGE}EMC\n`,
    DESCRIPTIONS,
    [[6, flate(`${IMAGE} /ColorSpace /DeviceGray`, gray("PublicPixels"))]],
    { resources: "/XObject << /Im1 6 0 R >>" },
  ),
  content(
    "described-form-around-the-target",
    "review-4",
    `${DESCRIBED}/Fm Do\nEMC\n`,
    DESCRIPTIONS,
    [[6, stream(FORM, "60 690 240 40 re f\n")]],
    { resources: "/XObject << /Fm 6 0 R >>" },
  ),
  content(
    "described-type3-glyph",
    "review-4",
    `${DESCRIBED}BT /F2 20 Tf 1 0 0 1 80 700 Tm (a) Tj ET\nEMC\n`,
    DESCRIPTIONS,
    [
      [6, TYPE3_FONT("/a 7 0 R")],
      [7, stream("", "1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f\n")],
    ],
    { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
  ),
  content("described-without-any-paint", "review-4", `${DESCRIBED}EMC\n`, DESCRIPTIONS),
  content(
    "described-away-from-the-target",
    "review-4",
    `${secret("PageSecret")}/Span << /ActualText (KeptDescription) >> BDC\n60 90 240 40 re f\nEMC\n`,
    ["PageSecret"],
    [],
    {},
    "ok",
    ["PublicText", "KeptDescription"],
  ),
  {
    ...content(
      "italic-ink-past-the-advance",
      "review-5",
      "BT /F2 80 Tf 1 0 0 1 277 660 Tm <66> Tj ET\n",
      ["<66>"],
      [[6, ITALIC]],
      { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
    ),
    rects: [[300, 695, 314, 720]],
  },
  {
    ...content(
      "italic-ink-before-the-origin",
      "review-5",
      "BT /F2 80 Tf 1 0 0 1 100 700 Tm <6A> Tj ET\n",
      ["<6A>"],
      [[6, ITALIC]],
      { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
    ),
    rects: [[83, 680, 99.9, 705]],
  },
  content(
    "embedded-ink-past-the-advance",
    "review-5",
    "BT /F2 20 Tf 1 0 0 1 50 700 Tm <61> Tj ET\nBT /F2 20 Tf 1 0 0 1 40 700 Tm <63> Tj ET\n",
    ["<61>"],
    [
      [
        6,
        "<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+Tiny /FirstChar 97 /LastChar 99 /Widths [250 250 250] /FontDescriptor 7 0 R >>",
      ],
      [
        7,
        "<< /Type /FontDescriptor /FontName /ABCDEF+Tiny /Flags 4 /Ascent 800 /Descent -200 /FontFile 8 0 R >>",
      ],
      [8, flate("", type1Program(["a", "b", "c"]))],
    ],
    { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
    "ok",
    ["PublicText", "<63>"],
  ),
  content(
    "unreadable-font-beside-the-target",
    "review-5",
    "BT /F2 20 Tf 1 0 0 1 45 700 Tm (l) Tj ET\n",
    ["PageSecret"],
    [
      [
        6,
        "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Tiny /FirstChar 108 /LastChar 108 /Widths [250] /FontDescriptor 7 0 R >>",
      ],
      [
        7,
        "<< /Type /FontDescriptor /FontName /ABCDEF+Tiny /Flags 4 /Ascent 800 /Descent -200 /FontFile2 8 0 R >>",
      ],
      [8, stream("", "PageSecret")],
    ],
    { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
    "unsupportedFeature",
  ),
  twoPages(
    "widget-on-another-page",
    "review-6",
    [secret("PageSecret"), CONTROL],
    ["PageSecret"],
    [
      [
        8,
        `<< /Type /Annot /Subtype /Widget /FT /Tx /T (city) /V (PublicValue) ${AT_TARGET} /AP << /N 9 0 R >> >>`,
      ],
      [9, stream(`${FORM} ${FORM_FONT}`, secret("PublicAppearance"))],
    ],
    { catalog: "/AcroForm << /Fields [8 0 R] >>", second: "/Annots [8 0 R]" },
    "ok",
    ["PublicText", "PublicValue", "PublicAppearance"],
  ),
  {
    ...twoPages(
      "widget-on-both-pages",
      "review-6",
      ["", CONTROL],
      ["BothSecret"],
      [[8, `<< /Type /Annot /Subtype /Widget /FT /Tx /T (city) /V (BothSecret) ${AT_TARGET} >>`]],
      { catalog: "/AcroForm << /Fields [8 0 R] >>", second: "/Annots [8 0 R]" },
    ),
    rects: [[400, 100, 410, 110]],
    secondPageRects: [TARGET],
  },
  annotation(
    "markup-drawn-outside-its-rectangle",
    "sibling",
    [
      [
        6,
        "<< /Type /Annot /Subtype /Highlight /Rect [10 10 20 20] /QuadPoints [70 725 280 725 70 695 280 695] /Contents (QuadSecret) >>",
      ],
      [
        7,
        "<< /Type /Annot /Subtype /Ink /Rect [10 10 20 20] /InkList [[10 10 20 20] [70 700 90 720]] /Contents (InkSecret) >>",
      ],
      [
        8,
        "<< /Type /Annot /Subtype /Highlight /Rect [10 10 20 20] /QuadPoints [10 20 20 20 10 10 20 10] /Contents (PublicNote) >>",
      ],
    ],
    ["QuadSecret", "InkSecret"],
    {},
    ["PublicText", "PublicNote"],
  ),
  content(
    "structure-depth-limit",
    "review-8",
    secret("PageSecret"),
    ["PageSecret"],
    [
      [6, "<< /Type /StructTreeRoot /K 20 0 R >>"],
      ...nestedKids(
        400,
        (kids) => `<< /Type /StructElem /S /Div ${kids === "" ? "" : `/K ${kids}`} >>`,
      ),
    ],
    { catalog: "/StructTreeRoot 6 0 R" },
    "limitExceeded",
  ),
  content(
    "field-depth-limit",
    "review-8",
    secret("PageSecret"),
    ["PageSecret"],
    nestedKids(
      400,
      (kids, number) => `<< /T (f${number}) ${kids === "" ? "/FT /Tx" : `/Kids ${kids}`} >>`,
    ),
    { catalog: "/AcroForm << /Fields [20 0 R] >>" },
    "limitExceeded",
  ),
  reused("reused-in-invisible-text", "BT 3 Tr ET /Fm Do\n"),
  reused("reused-at-zero-opacity", "/Clear gs /Fm Do\n"),
  reused("reused-in-a-group-at-zero-opacity", "/Clear gs /Grouped Do\n"),
  reused("reused-without-a-colorant", "/Inkless cs 1 scn /Fm Do\n"),
  reused("reused-on-a-hidden-layer", "/OC /Hidden BDC /Fm Do EMC\n"),
  reused("reused-in-a-form-on-a-hidden-layer", "/Off Do\n"),
  reused("reused-off-the-page", "1 0 0 1 0 400 cm /Fm Do\n"),
  reused(
    "reused-where-only-empty-space-shows",
    clipped("0 702 600 100 re W n", "/Fm Do"),
    "ok",
    "............",
  ),
  reused("reused-partly-in-view", clipped("0 703 600 100 re W n", "/Fm Do"), "unsupportedFeature"),
  reused("reused-nearly-transparent", "/Faint gs /Fm Do\n", "unsupportedFeature"),
  reused("reused-under-a-soft-mask", "/Masked gs /Fm Do\n", "unsupportedFeature"),
  reused("reused-as-a-soft-mask", "/Shaped gs 0 0 600 800 re f\n", "unsupportedFeature"),
  reused(
    "reused-in-a-tiling-pattern",
    "/Pattern cs /Tile scn 0 0 600 800 re f\n",
    "unsupportedFeature",
  ),
  reused(
    "reused-in-a-tight-clip",
    clipped("72 700 200 9 re W n", "/Fm Do"),
    "visible",
    "Reused Secret",
  ),
  reused("reused-visibly", "/Fm Do\n", "visible"),
  reused("reused-visibly-in-a-group", "/Grouped Do\n", "visible"),
  reused("reused-visibly-and-hidden", `/Fm Do ${clipped(LOW_CLIP, "/Fm Do")}`, "visible"),
  reused("reused-behind-a-malformed-matrix", "1 0 0 1 1e30 0 cm /Fm Do\n", "invalidPdf"),
  content(
    "content-malformed-matrix",
    "sibling",
    `q 1 0 0 1 1e30 0 cm ${secret("PageSecret")} Q\n`,
    ["PageSecret"],
    [],
    {},
    "invalidPdf",
  ),
  sharedPart("shared-part-after-a-clip", { secondStart: LOW_CLIP }),
  sharedPart("shared-part-moved-off-the-page", { secondStart: "1 0 0 1 0 400 cm" }),
  sharedPart(
    "shared-part-after-a-clip-beside-another-target",
    { secondStart: LOW_CLIP },
    { secondPageRects: [[400, 100, 410, 110]] },
  ),
  sharedPart(
    "shared-part-clipped-on-an-earlier-page",
    { firstStart: `q ${LOW_CLIP}`, firstEnd: "Q\n" },
    { rects: [[400, 100, 410, 110]], secondPageRects: [TARGET] },
  ),
  sharedPart(
    "shared-part-ending-inside-an-operator",
    { firstEnd: "Tj ET\n", secondEnd: "pop ET\n" },
    { expect: "unsupportedFeature" },
    `BT /F1 12 Tf ${SECRET_AT} (SharedPartSecret)`,
  ),
  sharedPart(
    "shared-part-in-view",
    {},
    {
      rects: [[60, 290, 300, 330]],
      secrets: ["PublicText"],
      keeps: ["SharedPartSecret"],
    },
  ),
  twoPages(
    "stamp-partly-off-the-page",
    "review-9",
    ["/Fm Do\n", ""],
    ["StampSecret"],
    [
      [
        8,
        stream(
          `${FORM} ${FORM_FONT}`,
          `${secret("StampSecret")}${text("1 0 0 1 72 100 Tm", "PublicStamp")}`,
        ),
      ],
      [9, "<< /Type /Annot /Subtype /Stamp /Rect [0 600 600 1400] /AP << /N 8 0 R >> >>"],
    ],
    { resources: "/XObject << /Fm 8 0 R >>", second: "/Annots [9 0 R]" },
    "ok",
    ["PublicText", "PublicStamp"],
  ),
  twoPages(
    "stamp-turned-into-view",
    "review-9",
    ["/Fm Do\n", ""],
    ["PageSecret"],
    [
      [
        8,
        stream(
          `${FORM} /Matrix [0 1 -1 0 800 200] ${FORM_FONT}`,
          "BT /F1 12 Tf 0 -1 1 0 500 728 Tm (VisibleStamp) Tj ET",
        ),
      ],
      [9, "<< /Type /Annot /Subtype /Stamp /Rect [100 100 500 400] /AP << /N 8 0 R >> >>"],
      [10, "(PageSecret)"],
    ],
    {
      page: "/PieceInfo << /A 10 0 R >>",
      resources: "/XObject << /Fm 8 0 R >>",
      second: "/Annots [9 0 R]",
    },
    "ok",
    ["PublicText", "VisibleStamp"],
  ),
  twoPages(
    "shared-image-with-one-row-clipped-away",
    "review-9",
    [
      "q 200 0 0 100 60 620 cm /Im1 Do Q\n",
      clipped("0 0 600 719.95 re W n 200 0 0 100 60 620 cm", "/Im1 Do"),
    ],
    ["ThinImageSecret!"],
    [[8, flate(THIN_IMAGE, THIN_ROWS)]],
    { resources: "/XObject << /Im1 8 0 R >>" },
    "ok",
    ["PublicText", "PublicPixelsRow1"],
  ),
  twoPages(
    "shared-image-with-an-impossible-size",
    "review-9",
    [HALF_IMAGE, clipped("300 690 240 40 re W n 480 0 0 40 60 690 cm", "/Im1 Do")],
    ["ImpossibleSecret"],
    [
      [
        8,
        stream(
          "/Type /XObject /Subtype /Image /Width 2000000000 /Height 2000000000 /BitsPerComponent 8 /ColorSpace /DeviceGray",
          "ImpossibleSecret",
        ),
      ],
    ],
    { resources: "/XObject << /Im1 8 0 R >>" },
    "unsupportedFeature",
  ),
  content(
    "font-descending-into-itself",
    "review-9",
    `BT /F2 12 Tf ${SECRET_AT} <52656375727365> Tj ET\n`,
    ["Recurse"],
    [
      [
        6,
        "<< /Type /Font /Subtype /Type0 /BaseFont /Loop /Encoding /Identity-H /DescendantFonts [6 0 R] >>",
      ],
    ],
    { page: "/Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>", inherits: true },
  ),
  content(
    "structure-array-depth-limit",
    "review-9",
    secret("PageSecret"),
    ["PageSecret"],
    [
      [6, "<< /Type /StructTreeRoot /K 20 0 R >>"],
      ...nestedArrays(300, "<< /Type /StructElem /S /P >>"),
    ],
    { catalog: "/StructTreeRoot 6 0 R" },
    "limitExceeded",
  ),
  content(
    "field-array-depth-limit",
    "review-9",
    secret("PageSecret"),
    ["PageSecret"],
    nestedArrays(300, "<< /FT /Tx /T (deep) >>"),
    { catalog: "/AcroForm << /Fields 20 0 R >>" },
    "limitExceeded",
  ),
  reused("reused-in-a-dashed-outline", "BT 1 Tr ET [1 1000] 2 d /Fm Do\n", "unsupportedFeature"),
  reused(
    "reused-in-an-outline-dashed-by-a-state",
    "BT 1 Tr ET /Dashed gs /Fm Do\n",
    "unsupportedFeature",
  ),
  reused("reused-in-a-solid-outline", "BT 1 Tr ET 1 w /Fm Do\n", "visible"),
  reused("reused-filled-with-a-dash-set", "[1 1000] 2 d /Fm Do\n", "visible"),
  reused("reused-with-a-blend-mode", "/Multiplied gs /Fm Do\n", "unsupportedFeature"),
  reused(
    "reused-on-nearly-parallel-axes",
    "1 1 1 1.000001 -500 -500 cm /Fm Do\n",
    "unsupportedFeature",
  ),
  reused("reused-under-a-hidden-membership", "/OC /Member BDC /Fm Do EMC\n"),
  reused("reused-under-a-missing-layer", "/OC /Missing BDC /Fm Do EMC\n", "unsupportedFeature"),
  sharedPart(
    "shared-part-as-a-text-clip",
    { secondStart: "BT 7 Tr ET", secondEnd: "0 0 600 800 re f" },
    { finding: "review-10", expect: "unsupportedFeature" },
  ),
  sharedPart(
    "shared-part-in-a-blank-type3-font",
    { secondFont: "12 0 R", extra: secondType3("") },
    { finding: "review-10", expect: "unsupportedFeature" },
  ),
  sharedPart(
    "shared-part-in-a-font-of-spaces",
    {
      secondFont: `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica ${encoded(() => "space")} >>`,
    },
    { finding: "review-10", expect: "unsupportedFeature" },
  ),
  sharedPart(
    "shared-part-in-another-visible-font",
    { secondFont: ITALIC },
    {
      finding: "review-10",
      secrets: ["PublicText"],
      rects: [[60, 290, 300, 330]],
      keeps: ["SharedPartSecret"],
    },
  ),
  checkbox("read-only-checkbox-switched-off", "/FT /Btn /Ff 1 /V /Off", [], false),
  checkbox(
    "read-only-checkbox-by-its-parent",
    "/Parent 12 0 R",
    [[12, "<< /FT /Btn /Ff 1 /V /Off /Kids [9 0 R] >>"]],
    false,
  ),
  checkbox("live-checkbox-switched-off", "/FT /Btn /V /Off", [], true),
  {
    ...content(
      "image-row-taller-than-the-page",
      "review-10",
      "q 140 0 0 2000 90 399 cm /Im1 Do Q\n",
      ["PRIVATE"],
      [[6, STRETCHED]],
      { resources: "/XObject << /Im1 6 0 R >>" },
    ),
    rects: [[90, 380, 280, 400]],
  },
  {
    ...content(
      "image-target-thinner-than-a-sample",
      "review-10",
      "q 140 0 0 2000 90 399 cm /Im1 Do Q\n",
      ["PRIVATE"],
      [[6, STRETCHED]],
      { resources: "/XObject << /Im1 6 0 R >>" },
      "ok",
      ["PublicText", "RIVATE"],
    ),
    rects: [[95, 500, 95.01, 500.01]],
  },
  sampled("image-target-grazing-the-next-sample", 120.000001, "RIVATE", "IVATE"),
  sampled("image-target-touching-the-next-sample", 120, "PRIVATE", "RIVATE"),
  {
    ...content(
      "image-target-ending-at-a-decimal-edge",
      "review-12",
      "q 80 0 0 80 20.3 100 cm /Im1 Do Q\n",
      ["S#c"],
      [
        [
          6,
          flate(
            "/Type /XObject /Subtype /Image /Width 2 /Height 2 /BitsPerComponent 8 /ColorSpace /DeviceRGB",
            "S#cP#bS#cP#b",
          ),
        ],
      ],
      { resources: "/XObject << /Im1 6 0 R >>" },
      "ok",
      ["PublicText", "P#b"],
    ),
    rects: [[15.3, 95, 60.3, 185]],
  },
  {
    ...content(
      "image-sheared-target-touching-a-row",
      "review-12",
      "q 160 0 4 80 100 100 cm /Im1 Do Q\n",
      ["SECR"],
      [
        [
          6,
          flate(
            "/Type /XObject /Subtype /Image /Width 4 /Height 4 /BitsPerComponent 8 /ColorSpace /DeviceGray",
            "ROW1ROW2KEPTSECR",
          ),
        ],
      ],
      { resources: "/XObject << /Im1 6 0 R >>" },
      "ok",
      ["PublicText", "KEPT"],
    ),
    rects: [[75, 115, 141, 120]],
  },
  named("inline-image-beside-a-target-with-a-space-named-i", "BesideSecret", [395, 90, 520, 120]),
  named("inline-image-with-a-space-named-i", "NamedSpaceSecret", TARGET),
  large("tall-image", [1, EIGHT_MILLION], [99, 209, 160, 209.01], {
    removed: [4_611_000, "TallSecret"],
    kept: [0, "TallPublic"],
  }),
  large("wide-image", [65_536, 128], [95, 195, 205, 225], {
    removed: [10, "WideSecret"],
    kept: [60_000, "WidePublic"],
  }),
  content(
    "image-with-missing-samples",
    "review-10",
    HALF_IMAGE,
    ["ShortSecret"],
    [[8, stream(`${IMAGE} /ColorSpace /DeviceGray`, repeated("ShortSecret", 200))]],
    { resources: "/XObject << /Im1 8 0 R >>" },
  ),
];

const REMOVES_MORE = new Set([
  "annotation-duplicate-key",
  "annotation-replies-and-popup",
  "font-widths-from-differences",
  "image-row-taller-than-the-page",
  "image-sheared-target-touching-a-row",
  "image-target-grazing-the-next-sample",
  "image-target-thinner-than-a-sample",
  "image-with-missing-samples",
  "italic-ink-before-the-origin",
  "italic-ink-past-the-advance",
  "markup-drawn-outside-its-rectangle",
  "reused-under-a-hidden-membership",
  "shared-content-outside-the-crop-box",
  "shared-form-outside-the-crop-box",
  "shared-type3-glyph-clipped-away",
  "vector-outlines",
]);

const manifest = CASES.map(
  ({ name, finding, rects, secondPageRects = [], expect, secrets, keeps }) =>
    [
      `${name}.pdf`,
      finding,
      [
        ...rects.map((rect) => rect.join(" ")),
        ...secondPageRects.map((rect) => `1:${rect.join(" ")}`),
      ].join(";"),
      expect,
      secrets.join("|"),
      keeps.join("|"),
      expect !== "ok" ? "" : REMOVES_MORE.has(name) ? "changed" : "same",
    ].join("\t"),
);

mkdirSync(OUTPUT, { recursive: true });
for (const { name, pdf } of CASES) {
  writeFileSync(join(OUTPUT, `${name}.pdf`), Buffer.from(pdf, "latin1"));
}
writeFileSync(
  join(OUTPUT, "cases.tsv"),
  `${["file", "finding", "rects", "expect", "secrets", "keeps", "outside"].join("\t")}\n${manifest.join("\n")}\n`,
);
