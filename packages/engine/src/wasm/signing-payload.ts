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

export const payloadWriter = (): PayloadWriter => {
  let buffer = new Uint8Array(256);
  let view = inputDataView(buffer);
  let length = 0;
  const ensure = (extra: number): void => {
    const needed = length + extra;
    let capacity = inputLength(buffer);
    if (needed <= capacity) return;
    while (capacity < needed) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(buffer.subarray(0, length));
    buffer = next;
    view = inputDataView(buffer);
  };
  const u32 = (value: number): void => {
    ensure(4);
    view.setUint32(length, value >>> 0, true);
    length += 4;
  };
  return {
    u32,
    u64: (value) => {
      ensure(8);
      writeU64(view, length, value);
      length += 8;
    },
    f64: (value) => {
      ensure(8);
      view.setFloat64(length, value, true);
      length += 8;
    },
    bytes: (value) => {
      const size = inputLength(value);
      ensure(4 + size);
      view.setUint32(length, size >>> 0, true);
      buffer.set(inputView(value), length + 4);
      length += 4 + size;
    },
    text: (value) => {
      ensure(4 + value.length * 3);
      const { written } = utf8Encoder.encodeInto(value, buffer.subarray(length + 4));
      view.setUint32(length, written >>> 0, true);
      length += 4 + written;
    },
    finish: () => buffer.subarray(0, length),
  };
};

const REQUEST_MAGIC = 0x52505350;
const SIGNATURE_FIELDS_MAGIC = 0x46435350;
const PREPARED_SIGNATURE_MAGIC = 0x4f505350;
const REVISION_CHANGES_MAGIC = 0x48435350;
const PREPARED_UPDATE_MAGIC = 0x55505350;
const REQUEST_VERSION = 1;
const SIGNING_RESULT_VERSION = 1;
const absentPage = 0xffffffff;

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
    return start === undefined ? 0 : readU64(this.view, start);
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
    for (let i = 0; i < length && !this.failed; i += 1) items.push(read());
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
    const rect =
      reader.u32() === 0 ? undefined : [reader.f64(), reader.f64(), reader.f64(), reader.f64()];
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
          byteRange:
            reader.u32() === 0
              ? undefined
              : [reader.f64(), reader.f64(), reader.f64(), reader.f64()],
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
    const stamped = reader.u32() !== 0;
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
  const sha256 = reader.raw(32);
  const sha512 = reader.raw(reader.u32());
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
  const pageContentChanged = reader.u32() === 1;
  const fromRevisionIndex = reader.u32();
  const changes = reader.list(24, () => {
    const ref = reader.ref();
    const kind = PdfCoreRevisionChangeKindSchema.literals[reader.u32()];
    const status = reader.u32();
    const change = status === 1 ? "added" : status === 2 ? "removed" : "modified";
    const revisionEnd = reader.u32();
    const fieldNames = reader.list(4, () => reader.text());
    return { ref, kind, change, revisionEnd, fieldNames };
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
  return reader.done() ? { changes, pageContentChanged, fromRevisionIndex, policies } : undefined;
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
  const certificates = reader.list(4, () => reader.raw(reader.u32()));
  const ocsp = reader.list(4, () => reader.raw(reader.u32()));
  const crls = reader.list(4, () => reader.raw(reader.u32()));
  return reader.done() ? { certificates, ocsp, crls } : undefined;
};
