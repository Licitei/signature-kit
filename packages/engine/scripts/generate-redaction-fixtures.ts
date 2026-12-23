import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const OUTPUT = join(import.meta.dirname, "../../../crates/pdf/tests/fixtures/redaction");

type PdfObject = readonly [number, string];

type Case = {
  readonly name: string;
  readonly finding: string;
  readonly rects: ReadonlyArray<readonly [number, number, number, number]>;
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
];

const manifest = CASES.map(({ name, finding, rects, expect, secrets, keeps }) =>
  [
    `${name}.pdf`,
    finding,
    rects.map((rect) => rect.join(" ")).join(";"),
    expect,
    secrets.join("|"),
    keeps.join("|"),
  ].join("\t"),
);

mkdirSync(OUTPUT, { recursive: true });
for (const { name, pdf } of CASES) {
  writeFileSync(join(OUTPUT, `${name}.pdf`), Buffer.from(pdf, "latin1"));
}
writeFileSync(
  join(OUTPUT, "cases.tsv"),
  `${["file", "finding", "page 0 rects", "expect", "secrets", "keeps"].join("\t")}\n${manifest.join("\n")}\n`,
);
