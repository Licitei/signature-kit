import { Effect, Schema } from "effect";
import { readFile } from "node:fs/promises";
import { ValidationCode } from "../../packages/engine/src/validation/report.js";

const CONTENTS_BYTES = 6144;
const RANGE_WIDTH = 10;
const OFFSET_BYTES = 4;
const latin1 = new TextDecoder("latin1");
const bytesOf = (text: string) =>
  Uint8Array.from(text, (character) => character.charCodeAt(0) & 0xff);

const PdfObject = Schema.Union([
  Schema.String,
  Schema.Struct({ dict: Schema.String, stream: Schema.String }),
  Schema.Null,
]);
const RevisionSource = Schema.Struct({
  objects: Schema.Record(Schema.String, PdfObject),
  unterminated: Schema.optional(Schema.Array(Schema.String)),
  compactEnd: Schema.optional(Schema.Boolean),
  trailer: Schema.optional(Schema.String),
  rows: Schema.optional(Schema.String),
  unlisted: Schema.optional(Schema.Array(Schema.Finite)),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  members: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ stream: Schema.Finite, index: Schema.Finite })),
  ),
});
const Expected = Schema.Struct({
  failure: Schema.optional(Schema.Boolean),
  signatures: Schema.optional(
    Schema.Array(
      Schema.Struct({
        field: Schema.NullOr(Schema.String),
        integrity: Schema.Literals(["valid", "invalid"]),
        docMdp: Schema.optional(Schema.Finite),
        forbidden: Schema.optional(Schema.Array(Schema.String)),
        pageContentViolation: Schema.optional(Schema.Boolean),
        modifications: Schema.optional(
          Schema.Struct({
            status: Schema.Literals(["none", "permitted", "forbidden"]),
            issue: Schema.optional(ValidationCode),
          }),
        ),
        warnings: Schema.optional(Schema.Array(ValidationCode)),
      }),
    ),
  ),
  compare: Schema.optional(Schema.Struct({ sentRevisions: Schema.Finite, verdict: Schema.String })),
  usageRights: Schema.optional(Schema.Finite),
  signing: Schema.optional(Schema.Literals(["allowed", "locked"])),
  rewrite: Schema.optional(Schema.Literals(["allowed", "protected"])),
});
const VerdictCase = Schema.Struct({
  id: Schema.String,
  finding: Schema.String,
  document: Schema.String,
  append: Schema.optional(Schema.Array(RevisionSource)),
  tail: Schema.optional(Schema.String),
  expect: Expected,
});
const Remark = Schema.Struct({
  id: Schema.String,
  covers: Schema.Boolean,
  annotation: Schema.String,
});
const VerdictFixtures = Schema.Struct({
  about: Schema.Array(Schema.String),
  documents: Schema.Record(Schema.String, Schema.Array(RevisionSource)),
  cases: Schema.Array(VerdictCase),
  remarks: Schema.Array(Remark),
});
export type VerdictCase = typeof VerdictCase.Type;
type RevisionSource = typeof RevisionSource.Type;

const remarkCase = ({ id, covers, annotation }: typeof Remark.Type): VerdictCase => ({
  id,
  finding: "remarks near signed text",
  document: "certified-p3",
  append: [
    {
      objects: {
        "3": "<< /Type /Page /Parent 2 0 R /MediaBox 12 0 R /Resources 10 0 R /Contents 4 0 R /Annots [6 0 R 7 0 R 34 0 R] >>",
        "34": `<< /Type /Annot /P 3 0 R ${annotation} >>`,
        "36": { dict: "/Type /XObject /Subtype /Form /BBox [0 0 160 34]", stream: "" },
      },
    },
  ],
  expect: {
    signatures: [
      {
        field: "Approval",
        integrity: "valid",
        forbidden: [],
        modifications: { status: "permitted" },
        warnings: covers ? ["signedTextCovered"] : [],
      },
    ],
  },
});

const decodedFixtures = await Effect.runPromise(
  Schema.decodeUnknownEffect(Schema.fromJsonString(VerdictFixtures))(
    await readFile(new URL("./fixtures/signature-verdicts/cases.json", import.meta.url), "utf8"),
  ),
);

export const verdictFixtures = {
  ...decodedFixtures,
  cases: [...decodedFixtures.cases, ...decodedFixtures.remarks.map(remarkCase)],
};

const binary = (value: number, width: number) =>
  String.fromCharCode(
    ...Array.from(
      { length: width },
      (_, position) => (value >>> (8 * (width - 1 - position))) & 0xff,
    ),
  );

const referenceStream = (
  { objects, unlisted }: RevisionSource,
  members: NonNullable<RevisionSource["members"]>,
  index: number,
  size: number,
  entries: string,
) => {
  const number = size - 1;
  const rows = [
    ...Object.keys(objects)
      .map(Number)
      .filter((listed) => unlisted?.includes(listed) !== true)
      .map((listed) => ({ listed, row: `\u0001{bytes:r${index}o${listed}}${binary(0, 2)}` })),
    ...Object.entries(members).map(([member, { stream, index: position }]) => ({
      listed: Number(member),
      row: `\u0002${binary(stream, OFFSET_BYTES)}${binary(position, 2)}`,
    })),
    { listed: number, row: `\u0001{bytes:x${index}}${binary(0, 2)}` },
  ];
  return `{mark:x${index}}${number} 0 obj\n<< /Type /XRef /Size ${size} /W [1 4 2] /Index [${rows.map(({ listed }) => `${listed} 1`).join(" ")}] /Length ${rows.length * (OFFSET_BYTES + 3)} ${entries} >>\nstream\n${rows.map(({ row }) => row).join("")}\nendstream\nendobj\n`;
};

const revisionTemplate = (revision: RevisionSource, index: number, size: number) => {
  const { objects, unterminated, compactEnd, trailer, rows, unlisted, headers } = revision;
  const numbers = Object.keys(objects).map(Number);
  const bodies = Object.entries(objects).map(([number, source]) => {
    if (source === null) return "";
    const body =
      typeof source === "string"
        ? source
        : `<< ${source.dict} /Length ${source.stream.length} >>\nstream\n${source.stream}\nendstream`;
    return `{mark:r${index}o${number}}${headers?.[number] ?? `${number} 0`} obj\n${body}\n${unterminated?.includes(number) === true ? "" : "endobj\n"}`;
  });
  const listed = numbers.flatMap((number) =>
    unlisted?.includes(number) === true
      ? []
      : objects[number] === null
        ? [`${number} 1\n0000000000 00001 f \n`]
        : [`${number} 1\n{at:r${index}o${number}} 00000 n \n`],
  );
  const entries = `/Root 1 0 R${index === 0 ? "" : ` /Prev {at:x${index - 1}}`}${trailer === undefined ? "" : ` ${trailer}`}`;
  const table = [
    `{mark:x${index}}xref\n`,
    ...(index === 0 ? ["0 1\n0000000000 65535 f \n"] : []),
    ...listed,
    rows ?? "",
    `trailer\n<< /Size ${size} ${entries} >>\n`,
  ];
  return [
    ...(index === 0 ? ["%PDF-1.7\n"] : []),
    ...bodies,
    ...(revision.members === undefined
      ? table
      : [referenceStream(revision, revision.members, index, size, entries)]),
    `startxref\n{at:x${index}}\n%%EOF${compactEnd === true ? "" : "\n"}`,
  ].join("");
};

const isMessage = (piece: string) =>
  piece === "{contents}" || piece === "{timestamp}" || piece === "{garbage}";

const layout = (template: string) => {
  const pieces = template.split(
    /(\{(?:mark|at|bytes):\w+\}|\{range\}|\{contents\}|\{timestamp\}|\{garbage\})/,
  );
  const width = (piece: string) =>
    piece.startsWith("{mark:")
      ? 0
      : piece.startsWith("{at:")
        ? RANGE_WIDTH
        : piece.startsWith("{bytes:")
          ? OFFSET_BYTES
          : piece === "{range}"
            ? RANGE_WIDTH * 4 + 3
            : isMessage(piece)
              ? CONTENTS_BYTES * 2
              : piece.length;
  const starts = pieces.reduce<ReadonlyArray<number>>(
    (all, piece) => [...all, (all.at(-1) ?? 0) + width(piece)],
    [0],
  );
  const marks = new Map(
    pieces.flatMap((piece, index): ReadonlyArray<readonly [string, number]> =>
      piece.startsWith("{mark:") ? [[piece.slice(6, -1), starts[index] ?? 0]] : [],
    ),
  );
  const holes = pieces.flatMap((piece, index) =>
    isMessage(piece)
      ? [
          {
            message: piece,
            range: starts[pieces.lastIndexOf("{range}", index)] ?? 0,
            start: (starts[index] ?? 0) - 1,
            end: (starts[index] ?? 0) + CONTENTS_BYTES * 2 + 1,
          },
        ]
      : [],
  );
  const text = pieces
    .map((piece) =>
      piece.startsWith("{mark:")
        ? ""
        : piece.startsWith("{at:")
          ? String(marks.get(piece.slice(4, -1))).padStart(RANGE_WIDTH, "0")
          : piece.startsWith("{bytes:")
            ? binary(marks.get(piece.slice(7, -1)) ?? 0, OFFSET_BYTES)
            : piece === "{range}"
              ? " ".repeat(RANGE_WIDTH * 4 + 3)
              : isMessage(piece)
                ? "0".repeat(CONTENTS_BYTES * 2)
                : piece,
    )
    .join("");
  return { bytes: bytesOf(text), holes };
};

const sizeOf = (revisions: ReadonlyArray<RevisionSource>) =>
  1 +
  Math.max(
    ...revisions.flatMap(({ objects, members }) =>
      [...Object.keys(objects), ...Object.keys(members ?? {})].map(Number),
    ),
  ) +
  revisions.filter(({ members }) => members !== undefined).length;

export const buildVerdictCase = <E, R>(
  { document, append, tail }: Pick<VerdictCase, "document" | "append" | "tail">,
  messages: {
    readonly sign: (content: Uint8Array) => Effect.Effect<Uint8Array, E, R>;
    readonly timestamp: (content: Uint8Array) => Effect.Effect<Uint8Array, E, R>;
  },
) =>
  Effect.gen(function* () {
    const revisions = [...(verdictFixtures.documents[document] ?? []), ...(append ?? [])];
    const templates = revisions.map(
      (revision, index) =>
        `${revisions[index - 1]?.compactEnd === true ? "\n" : ""}${revisionTemplate(revision, index, sizeOf(revisions.slice(0, index + 1)))}`,
    );
    const ends = templates.map(
      (_, index) => layout(templates.slice(0, index + 1).join("")).bytes.byteLength,
    );
    const { bytes, holes } = layout(templates.join("") + (tail ?? ""));
    yield* Effect.forEach(
      holes,
      ({ message, range, start, end }) =>
        Effect.gen(function* () {
          const revisionEnd = ends.find((candidate) => candidate > end) ?? bytes.byteLength;
          const values = [0, start, end, revisionEnd - end];
          bytes.set(
            bytesOf(values.map((value) => String(value).padStart(RANGE_WIDTH, "0")).join(" ")),
            range,
          );
          const content = new Uint8Array(start + revisionEnd - end);
          content.set(bytes.subarray(0, start));
          content.set(bytes.subarray(end, revisionEnd), start);
          const cms =
            message === "{contents}"
              ? yield* messages.sign(content)
              : message === "{timestamp}"
                ? yield* messages.timestamp(content)
                : bytesOf("not a message");
          bytes.set(bytesOf(Buffer.from(cms).toString("hex")), start + 1);
        }),
      { discard: true },
    );
    return { bytes, ends, text: latin1.decode(bytes) };
  });
