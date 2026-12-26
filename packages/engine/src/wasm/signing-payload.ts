import { inputDataView, inputLength, inputView } from "../byte-input.js";
import { readU64, writeU64 } from "./integers.js";
import { PdfCoreRevisionChangeKindSchema } from "./config.js";
import type {
  PdfCoreNewSignatureFields,
  PdfCorePrepareSignatureRequest,
  PdfCoreValidationData,
} from "./config.js";

const utf8Encoder = new TextEncoder();
const utf8 = new TextDecoder();

export type PayloadWriter = {
  readonly f64: (value: number) => void;
  readonly u32: (value: number) => void;
  readonly u64: (value: number) => void;
  readonly bytes: (value: Uint8Array) => void;
  readonly text: (value: string) => void;
  readonly finish: () => Uint8Array;
};

class GrowableWriter implements PayloadWriter {
  #buffer = new Uint8Array(256);
  #view = inputDataView(this.#buffer);
  #length = 0;

  #ensure(extra: number): void {
    const needed = this.#length + extra;
    const capacity = inputLength(this.#buffer);
    if (needed <= capacity) return;
    const next = new Uint8Array(Math.max(needed, capacity * 2));
    next.set(this.#buffer.subarray(0, this.#length));
    this.#buffer = next;
    this.#view = inputDataView(next);
  }

  readonly u32 = (value: number): void => {
    this.#ensure(4);
    this.#view.setUint32(this.#length, value >>> 0, true);
    this.#length += 4;
  };

  readonly u64 = (value: number): void => {
    this.#ensure(8);
    writeU64(this.#view, this.#length, value);
    this.#length += 8;
  };

  readonly f64 = (value: number): void => {
    this.#ensure(8);
    this.#view.setFloat64(this.#length, value, true);
    this.#length += 8;
  };

  readonly bytes = (value: Uint8Array): void => {
    const size = inputLength(value);
    this.#ensure(4 + size);
    this.#view.setUint32(this.#length, size >>> 0, true);
    this.#buffer.set(inputView(value), this.#length + 4);
    this.#length += 4 + size;
  };

  readonly text = (value: string): void => {
    this.#ensure(4 + value.length * 3);
    const { written } = utf8Encoder.encodeInto(value, this.#buffer.subarray(this.#length + 4));
    this.#view.setUint32(this.#length, written >>> 0, true);
    this.#length += 4 + written;
  };

  readonly finish = (): Uint8Array => this.#buffer.subarray(0, this.#length);
}

export const payloadWriter = (): PayloadWriter => new GrowableWriter();

const REQUEST_MAGIC = 0x52505350;
const SIGNATURE_FIELDS_MAGIC = 0x46435350;
const PREPARED_SIGNATURE_MAGIC = 0x4f505350;
const REVISION_CHANGES_MAGIC = 0x48435350;
const PREPARED_UPDATE_MAGIC = 0x55505350;
const REQUEST_VERSION = 1;
const SIGNING_RESULT_VERSION = 1;
const absentPage = 0xffffffff;
const MAX_SAFE_HIGH_WORD = 0x1f_ffff;

const writeLock = (writer: PayloadWriter, lock: PdfCorePrepareSignatureRequest["lock"]) => {
  const lockActions = { All: 1, Include: 2, Exclude: 3 };
  writer.u32(lock === undefined ? 0 : lockActions[lock.action]);
  if (lock !== undefined) {
    const fields = lock.action === "All" ? [] : lock.fields;
    writer.u32(fields.length);
    fields.forEach(writer.text);
  }
};

export const encodeNewSignatureFields = (fields: PdfCoreNewSignatureFields) => {
  const writer = payloadWriter();
  writer.u32(fields.length);
  for (const { name, page, rect, lock } of fields) {
    writer.text(name);
    writer.u32(page);
    rect.forEach(writer.f64);
    writeLock(writer, lock);
  }
  return writer.finish();
};

export const encodePrepareSignature = (request: PdfCorePrepareSignatureRequest): Uint8Array => {
  const writer = payloadWriter();
  writer.u32(REQUEST_MAGIC);
  writer.u32(REQUEST_VERSION);
  const { field, appearance, lock } = request;
  writer.u32(field.kind === "create" ? 1 : 0);
  writer.text(field.name);
  if (field.kind === "create") {
    writer.u32(field.page);
    field.rect.forEach(writer.f64);
  }
  writer.u32(request.contentsCapacity);
  writer.u32(request.subFilter === "adbe.pkcs7.detached" ? 1 : 0);
  writer.u32(request.sha512 === true ? 1 : 0);
  writer.u32(request.docMdp ?? 0);
  writer.text(request.date);
  for (const value of [request.reason, request.location, request.contactInfo]) {
    writer.u32(value === undefined ? 0 : 1);
    if (value !== undefined) writer.text(value);
  }
  writeLock(writer, lock);
  writer.u32(appearance.kind === "vector" ? 2 : appearance.kind === "visible" ? 1 : 0);
  if (appearance.kind === "vector") writer.bytes(appearance.pdf);
  if (appearance.kind === "visible") {
    writer.u32(appearance.lines.length);
    for (const line of appearance.lines) {
      writer.u32(line.font === "Helvetica-Bold" ? 1 : 0);
      writer.f64(line.size);
      line.position.forEach(writer.f64);
      writer.u32(line.color.length);
      line.color.forEach(writer.f64);
      writer.text(line.text);
    }
    writer.u32(appearance.border === undefined ? 0 : 1);
    if (appearance.border !== undefined) {
      writer.f64(appearance.border.width);
      writer.u32(appearance.border.color.length);
      appearance.border.color.forEach(writer.f64);
    }
    writer.u32(appearance.image === undefined ? 0 : 1);
    if (appearance.image !== undefined) {
      appearance.image.rect.forEach(writer.f64);
      writer.bytes(appearance.image.png);
    }
  }
  writer.u32(request.rubric === undefined ? 0 : 1);
  if (request.rubric !== undefined) {
    writer.text(request.rubric.name);
    writer.text(request.rubric.caption);
    writer.u32(request.rubric.marks.length);
    for (const mark of request.rubric.marks) {
      [0, 0, mark.width, mark.height].forEach(writer.f64);
      writer.bytes(mark.pdf);
    }
  }
  return writer.finish();
};

export class PayloadReader {
  private offset = 0;
  private failed = false;
  private readonly view: DataView;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private consume(length: number): number | undefined {
    const start = this.offset;
    const end = start + length;
    if (this.failed || end > this.bytes.byteLength) {
      this.failed = true;
      return undefined;
    }
    this.offset = end;
    return start;
  }

  u32(): number {
    const start = this.consume(4);
    return start === undefined ? 0 : this.view.getUint32(start, true);
  }

  u64(): number {
    const start = this.consume(8);
    if (start === undefined) return 0;
    if (this.view.getUint32(start + 4, true) > MAX_SAFE_HIGH_WORD) {
      this.failed = true;
      return 0;
    }
    return readU64(this.view, start);
  }

  flag(): boolean {
    const value = this.u32();
    if (value > 1) this.failed = true;
    return value === 1;
  }

  require(condition: boolean): void {
    if (!condition) this.failed = true;
  }

  f64(): number {
    const start = this.consume(8);
    return start === undefined ? 0 : this.view.getFloat64(start, true);
  }

  raw(length: number): Uint8Array {
    const start = this.consume(length);
    return start === undefined ? new Uint8Array() : this.bytes.subarray(start, this.offset);
  }

  text(): string {
    return utf8.decode(this.raw(this.u32()));
  }

  list<A>(minimumItemBytes: number, read: () => A): Array<A> {
    const length = this.u32();
    if (length * minimumItemBytes > this.bytes.byteLength - this.offset) {
      this.failed = true;
      return [];
    }
    const items: Array<A> = [];
    while (items.length < length && !this.failed) items.push(read());
    return items;
  }

  ref() {
    const number = this.u32();
    const generation = this.u32();
    return number === 0 ? undefined : { number, generation };
  }

  header(magic: number): boolean {
    return this.u32() === magic && this.u32() === SIGNING_RESULT_VERSION;
  }

  done(): boolean {
    return !this.failed && this.offset === this.bytes.byteLength;
  }
}

const readWidgets = (reader: PayloadReader) =>
  reader.list(16, () => {
    const widgetRef = reader.ref();
    const page = reader.u32();
    const rect = reader.flag()
      ? [reader.f64(), reader.f64(), reader.f64(), reader.f64()]
      : undefined;
    return {
      ref: widgetRef,
      page: page === absentPage ? undefined : page,
      rect,
    };
  });

const readField = (reader: PayloadReader) => {
  const name = reader.text();
  const ref = reader.ref();
  const flags = reader.u32();
  const signature =
    (flags & 2) === 0
      ? undefined
      : {
          byteRange: reader.flag()
            ? [reader.f64(), reader.f64(), reader.f64(), reader.f64()]
            : undefined,
          revisionEnd: reader.u32() || undefined,
          subFilter: reader.text() || undefined,
        };
  const lock =
    (flags & 4) === 0
      ? undefined
      : {
          action: reader.text() || undefined,
          fields: reader.list(4, () => reader.text()),
        };
  return { name, ref, signed: (flags & 1) !== 0, signature, lock, widgets: readWidgets(reader) };
};

export const decodeSignatureFields = (bytes: Uint8Array) => {
  const reader = new PayloadReader(bytes);
  if (!reader.header(SIGNATURE_FIELDS_MAGIC)) return undefined;
  const docMdp = reader.u32() || undefined;
  const revisions = reader.list(4, () => reader.u32());
  const fields = reader.list(20, () => readField(reader));
  const rubrics = reader.list(16, () => {
    const name = reader.text();
    const stamped = reader.flag();
    const revisionEnd = reader.u32() || undefined;
    return { name, stamped, revisionEnd, widgets: readWidgets(reader) };
  });
  const rotatedPages = reader.list(8, () => ({ page: reader.u32(), rotate: reader.u32() }));
  const otherNames = reader.list(4, () => reader.text());
  return reader.done()
    ? { docMdp, revisions, fields, rubrics, rotatedPages, otherNames }
    : undefined;
};

export const decodePreparedSignature = (bytes: Uint8Array) => {
  const reader = new PayloadReader(bytes);
  if (!reader.header(PREPARED_SIGNATURE_MAGIC)) return undefined;
  const byteRange = [reader.u32(), reader.u32(), reader.u32(), reader.u32()];
  const contentsStart = reader.u32();
  const contentsEnd = reader.u32();
  const sha256 = reader.raw(32).slice();
  const sha512 = reader.raw(reader.u32()).slice();
  const pdf = reader.raw(reader.u32());
  return reader.done() && (sha512.byteLength === 0 || sha512.byteLength === 64)
    ? {
        pdf,
        byteRange,
        contentsStart,
        contentsEnd,
        sha256,
        sha512: sha512.byteLength === 0 ? undefined : sha512,
      }
    : undefined;
};

export const decodePreparedUpdate = (bytes: Uint8Array) => {
  const reader = new PayloadReader(bytes);
  if (!reader.header(PREPARED_UPDATE_MAGIC)) return undefined;
  const byteRange = [reader.u32(), reader.u32(), reader.u32(), reader.u32()];
  const contentsStart = reader.u32();
  const contentsEnd = reader.u32();
  const appendix = reader.raw(reader.u32());
  return reader.done() ? { byteRange, contentsStart, contentsEnd, appendix } : undefined;
};

export const decodeRevisionChanges = (bytes: Uint8Array) => {
  const reader = new PayloadReader(bytes);
  if (!reader.header(REVISION_CHANGES_MAGIC)) return undefined;
  const flags = reader.u32();
  reader.require(flags <= 3);
  const fromRevisionIndex = reader.u32();
  const changes = reader.list(24, () => {
    const ref = reader.ref();
    const kind = PdfCoreRevisionChangeKindSchema.literals[reader.u32()];
    const status = reader.u32();
    reader.require(status <= 7 && (status & 3) !== 3);
    const change = (status & 1) !== 0 ? "added" : (status & 2) !== 0 ? "removed" : "modified";
    const revisionEnd = reader.u32();
    const fieldNames = reader.list(4, () => reader.text());
    return {
      ref,
      kind,
      change,
      revisionEnd,
      fieldNames,
      ...((status & 4) === 0 ? {} : { coversSignedText: true }),
    };
  });
  const policies = reader.list(44, () => ({
    byteRange: [reader.f64(), reader.f64(), reader.f64(), reader.f64()],
    docMdp: reader.u32() || undefined,
    fieldName: reader.text(),
    fieldLocks: reader.list(8, () => ({
      action: reader.text() || undefined,
      fields: reader.list(4, () => reader.text()),
    })),
  }));
  return reader.done()
    ? {
        changes,
        pageContentChanged: (flags & 1) !== 0,
        ...((flags & 2) === 0 ? {} : { signedTextNotChecked: true }),
        fromRevisionIndex,
        policies,
      }
    : undefined;
};

export const encodeValidationData = ({ certificates, ocsp, crls }: PdfCoreValidationData) => {
  const writer = payloadWriter();
  for (const list of [certificates, ocsp, crls]) {
    writer.u32(list.length);
    list.forEach(writer.bytes);
  }
  return writer.finish();
};

export const decodeValidationData = (bytes: Uint8Array) => {
  const reader = new PayloadReader(bytes);
  const entries = () => reader.list(4, () => reader.raw(reader.u32()).slice());
  const certificates = entries();
  const ocsp = entries();
  const crls = entries();
  return reader.done() ? { certificates, ocsp, crls } : undefined;
};
