import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { constants, deflateRawSync, deflateSync } from "node:zlib";

import { concat, i64, text, u32 } from "./module.ts";
import type { ModuleName } from "./module.ts";
import type { Random } from "./random.ts";

export type Case = {
  readonly label: string;
  readonly operation: number;
  readonly request: Uint8Array;
};

const root = join(import.meta.dirname, "..", "..");
const UNLIMITED = 0xffff_ffff;

export const flateOps = {
  inflateRaw: 1,
  inflateZlib: 2,
  inflateZlibPrefix: 3,
  zlibFast: 4,
  zlibBest: 5,
  deflate: 6,
} as const;
export const csvOps = { parse: 1, write: 7 } as const;
export const derOps = {
  dump: 1,
  reencode: 2,
  encodeOid: 3,
  encodeTime: 4,
  count: 5,
  sink: 6,
} as const;

const tracked = (pattern: RegExp) =>
  execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8" })
    .split("\n")
    .filter((path) => pattern.test(path))
    .map((path) => ({ path, bytes: new Uint8Array(readFileSync(join(root, path))) }));

export const flateRequest = (limit: number, data: Uint8Array) => concat(u32(limit), text(data));

const plainTexts = (random: Random) => {
  const sources = tracked(/^(crates\/(flate|der|csv)\/src\/.*\.rs|docs\/.*\.md|bun\.lock)$/u);
  const lengths = [0, 1, 2, 3, 4, 7, 8, 31, 257, 258, 259, 1000, 32767, 32768, 32769, 65535, 65536];
  return [
    ...sources.map(({ path, bytes }) => ({ label: path, bytes })),
    ...lengths.flatMap((length) => [
      { label: `zeros ${length}`, bytes: new Uint8Array(length) },
      { label: `random ${length}`, bytes: random.bytes(length) },
      { label: `cycle ${length}`, bytes: Uint8Array.from({ length }, (_, i) => i % 251) },
      {
        label: `skewed ${length}`,
        bytes: Uint8Array.from({ length }, () => Math.clz32(random.next())),
      },
    ]),
  ];
};

const pdfStreams = () =>
  tracked(/\.pdf$/u).flatMap(({ path, bytes }) => {
    const source = Buffer.from(bytes);
    const marks = [...source.toString("latin1").matchAll(/stream\r?\n([\s\S]*?)endstream/gu)];
    return marks.slice(0, 40).map((mark) => ({
      label: `${path} stream at ${mark.index}`,
      bytes: new Uint8Array(Buffer.from(mark[1] ?? "", "latin1")),
    }));
  });

const flateCases = (random: Random, rounds: number): ReadonlyArray<Case> => {
  const plain = plainTexts(random);
  const strategies = [
    constants.Z_DEFAULT_STRATEGY,
    constants.Z_HUFFMAN_ONLY,
    constants.Z_FIXED,
    constants.Z_RLE,
  ];
  const packed = plain.flatMap(({ label, bytes }) =>
    [0, 1, 6, 9].flatMap((level) =>
      strategies.map((strategy) => ({
        label: `${label} level ${level} strategy ${strategy}`,
        length: bytes.length,
        zlib: new Uint8Array(deflateSync(bytes, { level, strategy })),
        raw: new Uint8Array(deflateRawSync(bytes, { level, strategy })),
      })),
    ),
  );
  const streams = pdfStreams();
  const inflating = [flateOps.inflateRaw, flateOps.inflateZlib, flateOps.inflateZlibPrefix];
  const small = packed.filter((entry) => entry.zlib.length < 20_000);
  return [
    ...plain.flatMap(({ label, bytes }) =>
      [flateOps.zlibFast, flateOps.zlibBest, flateOps.deflate].map((operation) => ({
        label: `compress ${label}`,
        operation,
        request: flateRequest(0, bytes),
      })),
    ),
    ...packed.flatMap(({ label, length, raw, zlib }) =>
      [UNLIMITED, length, Math.max(0, length - 1), 1 + (length >> 1)].flatMap((limit) =>
        inflating.map((operation) => ({
          label: `${label} limit ${limit}`,
          operation,
          request: flateRequest(limit, operation === flateOps.inflateRaw ? raw : zlib),
        })),
      ),
    ),
    ...streams.flatMap(({ bytes, label }) =>
      inflating.map((operation) => ({
        label,
        operation,
        request: flateRequest(1 << 26, bytes),
      })),
    ),
    ...Array.from({ length: rounds }, (_, round) => {
      const operation = random.pick(inflating);
      const entry = random.pick(small);
      const source = operation === flateOps.inflateRaw ? entry.raw : entry.zlib;
      const bytes = random.mutate(random.below(3) === 0 ? random.mutate(source) : source);
      const limit = random.pick([1 << 20, entry.length, random.below(entry.length + 2)]);
      return {
        label: `mutation ${round} of ${entry.label} limit ${limit}`,
        operation,
        request: flateRequest(limit, bytes),
      };
    }),
    ...Array.from({ length: rounds >> 2 }, (_, round) => ({
      label: `noise ${round}`,
      operation: random.pick(inflating),
      request: flateRequest(4096, random.bytes(random.below(300))),
    })),
  ];
};

type CsvOptions = {
  readonly delimiter: number;
  readonly header: number;
  readonly bytes: number;
  readonly rows: number;
  readonly columns: number;
};

export const csvRequest = (options: CsvOptions, data: Uint8Array) =>
  concat(
    u32(options.delimiter),
    u32(options.header),
    u32(options.bytes),
    u32(options.rows),
    u32(options.columns),
    text(data),
  );

export const openCsv: CsvOptions = {
  delimiter: 0,
  header: 1,
  bytes: UNLIMITED,
  rows: UNLIMITED,
  columns: UNLIMITED,
};

const csvPieces = [
  "a",
  "nome",
  "ação",
  "日本",
  " ",
  "1,5",
  "1.234,56",
  ",",
  ";",
  "\t",
  "|",
  '"',
  '""',
  '"a;b"',
  '"x\ny"',
  "\n",
  "\r\n",
  "\r",
  "\n\n",
  "\0",
  "\u{feff}",
  "",
];

const csvDocument = (random: Random) => {
  const body = Array.from({ length: random.below(60) }, () => random.pick(csvPieces)).join("");
  const bytes = new TextEncoder().encode((random.below(5) === 0 ? "\u{feff}" : "") + body);
  return random.below(4) === 0 ? random.mutate(bytes) : bytes;
};

const csvCases = (random: Random, rounds: number): ReadonlyArray<Case> => {
  const limit = () => random.pick([UNLIMITED, UNLIMITED, UNLIMITED, random.below(12)]);
  const written = Array.from({ length: rounds >> 2 }, (_, round) => {
    const rows = Array.from({ length: random.below(5) }, () =>
      Array.from({ length: random.below(5) }, () =>
        text(Array.from({ length: random.below(4) }, () => random.pick(csvPieces)).join("")),
      ),
    );
    const request = concat(
      u32(random.below(8) === 0 ? 2 : random.below(2)),
      u32(rows.length),
      ...rows.flatMap((fields) => [u32(fields.length), ...fields]),
    );
    return {
      label: `write ${round}`,
      operation: csvOps.write,
      request: random.below(4) === 0 ? random.mutate(request) : request,
    };
  });
  return [
    ...["", "\n", "\r\n", '"', '""', "a", "a\n", '"a"tail\n', "\u{feff}", 'a"b,c'].map((body) => ({
      label: `document ${JSON.stringify(body)}`,
      operation: csvOps.parse,
      request: csvRequest(openCsv, new TextEncoder().encode(body)),
    })),
    ...tracked(/\.(csv|tsv|md|json)$/u)
      .filter(({ bytes }) => bytes.length < 400_000)
      .map(({ bytes, path }) => ({
        label: path,
        operation: csvOps.parse,
        request: csvRequest(openCsv, bytes),
      })),
    ...Array.from({ length: rounds }, (_, round) => ({
      label: `document ${round}`,
      operation: csvOps.parse,
      request: csvRequest(
        {
          delimiter: random.pick([0, 0, 0, 44, 59, 9, 32]),
          header: random.below(2),
          bytes: limit(),
          rows: limit(),
          columns: limit(),
        },
        csvDocument(random),
      ),
    })),
    ...written,
  ];
};

export const derRequest = (mode: "der" | "ber", prefix: boolean, data: Uint8Array) =>
  concat(u32(mode === "der" ? 0 : 1), u32(prefix ? 1 : 0), text(data));

const derLength = (random: Random, length: number): Uint8Array => {
  const minimal =
    length < 0x80
      ? Uint8Array.of(length)
      : length < 0x100
        ? Uint8Array.of(0x81, length)
        : Uint8Array.of(0x82, length >> 8, length & 255);
  return random.below(40) === 0 ? Uint8Array.of(0x83, 0, length >> 8, length & 255) : minimal;
};

const encoder = new TextEncoder();
const derTimes = [
  "991231235959Z",
  "490101000000Z",
  "500101000000Z",
  "20260229120000Z",
  "20240229120000.5Z",
  "20240229120000.123Z",
  "2024022912Z",
  "20240229120000+0300",
  "240229120000-0330",
  "19700101000000Z",
  "00000101000000Z",
];

const derContent = (random: Random, tag: number): Uint8Array => {
  if (tag === 0x01) return Uint8Array.of(random.pick([0, 255, 1]));
  if (tag === 0x05) return new Uint8Array(random.below(20) === 0 ? 1 : 0);
  if (tag === 0x17 || tag === 0x18) return encoder.encode(random.pick(derTimes));
  if (tag === 0x02)
    return random.pick([
      Uint8Array.of(0),
      Uint8Array.of(0x7f),
      Uint8Array.of(0, 0x80),
      Uint8Array.of(0x80),
      Uint8Array.of(0, 0x7f),
      random.bytes(random.below(12)),
    ]);
  if (tag === 0x06)
    return random.pick([
      Uint8Array.of(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d),
      Uint8Array.of(0x2a, 0x80, 0x01),
      Uint8Array.of(random.pick([39, 40, 79, 80])),
      Uint8Array.of(0x88, 0x37, 0x81, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f),
      random.bytes(random.below(12)),
    ]);
  if (tag === 0x03) return concat(Uint8Array.of(random.below(10)), random.bytes(random.below(6)));
  if (tag === 0x1e)
    return random.pick([Uint8Array.of(0, 65), Uint8Array.of(0xd8, 0), Uint8Array.of(1)]);
  return random.pick([
    encoder.encode("Licitação"),
    encoder.encode("ABC 123"),
    random.bytes(random.below(9)),
  ]);
};

const primitiveTags = [
  0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x0c, 0x12, 0x13, 0x14, 0x16, 0x17, 0x18, 0x1a, 0x1b, 0x1c,
  0x1e, 0x80, 0x81,
];

const derValue = (random: Random, depth: number): Uint8Array => {
  if (depth === 0 || random.below(3) === 0) {
    const tag = random.pick(primitiveTags);
    const content = derContent(random, tag);
    return concat(Uint8Array.of(tag), derLength(random, content.length), content);
  }
  const tag = random.pick([0x30, 0x30, 0x31, 0xa0, 0x24, 0x23, 0x61]);
  const children = concat(
    ...Array.from({ length: random.below(5) }, () => derValue(random, depth - 1)),
  );
  const long =
    random.below(30) === 0
      ? random.pick([
          Uint8Array.of(0xbf, 0x81, 0x01),
          Uint8Array.of(0xbf, 0x80, 0x20),
          Uint8Array.of(0xbf, 0x82, 0x80, 0x20),
        ])
      : Uint8Array.of(tag);
  return random.below(6) === 0
    ? concat(long, Uint8Array.of(0x80), children, new Uint8Array(2))
    : concat(long, derLength(random, children.length), children);
};

export const derFixtures = () =>
  tracked(/\.(der|p12|pfx)$/u).map(({ bytes, path }) => ({ label: path, bytes }));

const derCases = (random: Random, rounds: number): ReadonlyArray<Case> => {
  const fixtures = derFixtures();
  const reading = [derOps.dump, derOps.reencode, derOps.count, derOps.sink];
  const modes = ["der", "ber"] as const;
  const nested = (depth: number) =>
    Array.from({ length: depth }).reduce<Uint8Array>(
      (inner) =>
        concat(
          Uint8Array.of(0x30),
          inner.length < 128
            ? Uint8Array.of(inner.length)
            : inner.length < 256
              ? Uint8Array.of(0x81, inner.length)
              : Uint8Array.of(0x82, inner.length >> 8, inner.length & 255),
          inner,
        ),
      new Uint8Array(0),
    );
  const oids = [
    "1.2.840.113549",
    "2.999.1",
    "0.39",
    "0.40",
    "3.1",
    "1",
    "",
    "1..2",
    "1.2.",
    "2.18446744073709551615",
    "2.18446744073709551616",
    "01.2",
    "1.02",
    "a.b",
  ];
  return [
    ...fixtures.flatMap(({ bytes, label }) =>
      reading.flatMap((operation) =>
        modes.map((mode) => ({ label, operation, request: derRequest(mode, false, bytes) })),
      ),
    ),
    ...[1, 15, 31, 32, 33, 63, 64, 65, 127, 128, 129, 2000].flatMap((depth) =>
      reading.flatMap((operation) =>
        modes.map((mode) => ({
          label: `nested ${depth}`,
          operation,
          request: derRequest(mode, false, nested(depth)),
        })),
      ),
    ),
    ...[50, 5000, 20000].map((depth) => ({
      label: `indefinite nested ${depth}`,
      operation: derOps.dump,
      request: derRequest(
        "ber",
        false,
        Uint8Array.from({ length: depth * 2 }, (_, i) => (i % 2 === 0 ? 0x30 : 0x80)),
      ),
    })),
    ...oids.map((oid) => ({
      label: `object identifier ${oid}`,
      operation: derOps.encodeOid,
      request: text(oid),
    })),
    ...Array.from({ length: rounds >> 3 }, (_, round) => ({
      label: `time ${round}`,
      operation: derOps.encodeTime,
      request: concat(
        i64(
          random.pick([
            BigInt(random.next()),
            -BigInt(random.next()),
            BigInt(random.next()) * 60n,
            253402300799n,
            253402300800n,
            -62167219200n,
            -62167219201n,
            2524607999n,
            2524608000n,
            -631152000n,
            -631152001n,
            9223372036854775807n,
            -9223372036854775808n,
          ]),
        ),
        u32(random.pick([0, 0, 5, 50, 500, 999, 1000, 70000, random.below(1000)])),
        u32(random.below(9) === 0 ? 2 : random.below(2)),
      ),
    })),
    ...Array.from({ length: rounds }, (_, round) => {
      const source =
        random.below(4) === 0 ? random.pick(fixtures).bytes : derValue(random, 1 + random.below(5));
      const bytes = random.below(2) === 0 ? random.mutate(source) : source;
      return {
        label: `value ${round}`,
        operation: random.pick(reading),
        request: derRequest(random.pick(modes), random.below(3) === 0, bytes),
      };
    }),
  ];
};

/** Requests that do not have the shape an operation expects. */
const malformedCases = (random: Random, rounds: number): ReadonlyArray<Case> =>
  Array.from({ length: rounds }, (_, round) => ({
    label: `request ${round}`,
    operation: random.below(10),
    request: random.bytes(random.below(40)),
  }));

const byModule = { flate: flateCases, der: derCases, csv: csvCases, probe: () => [] };

export const casesOf = (
  module: ModuleName,
  random: Random,
  rounds: number,
): ReadonlyArray<Case> => [
  ...byModule[module](random, rounds),
  ...malformedCases(random, rounds >> 3),
];
