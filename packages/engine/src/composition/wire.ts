import { inputLength, inputView } from "../wasm/input.js";
import { composeLimits } from "./config.js";

const utf8 = new TextEncoder();
export const noColor = 0xffffffff;

export const color = (colors: ReadonlyMap<string, number>, value: string): number =>
  value.startsWith("#") ? Number.parseInt(value.slice(1), 16) : (colors.get(value) ?? noColor);

export class Wire {
  private buffer: Uint8Array<ArrayBuffer>;
  private view: DataView<ArrayBuffer>;
  private offset = 0;
  private exceeded = false;

  constructor(
    private readonly limit: number = composeLimits.requestBytes,
    capacity = 4096,
  ) {
    this.buffer = new Uint8Array(Math.min(capacity, limit));
    this.view = new DataView(this.buffer.buffer);
  }

  get overflowed(): boolean {
    return this.exceeded;
  }

  get length(): number {
    return this.offset;
  }

  private grow(capacity: number): void {
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.offset));
    this.buffer = next;
    this.view = new DataView(next.buffer);
  }

  reserve(additional: number): void {
    const end = this.offset + additional;
    if (end > this.limit) {
      this.exceeded = true;
      return;
    }
    if (end > this.buffer.length) this.grow(end);
  }

  private take(length: number): number {
    const start = this.offset;
    const end = start + length;
    if (this.exceeded || end > this.limit) {
      this.exceeded = true;
      return -1;
    }
    if (end > this.buffer.length) {
      this.grow(Math.min(this.limit, Math.max(end, this.buffer.length * 2)));
    }
    this.offset = end;
    return start;
  }

  byte(value: number): void {
    const offset = this.take(1);
    if (offset >= 0) this.view.setUint8(offset, value);
  }

  word(value: number): void {
    const offset = this.take(4);
    if (offset >= 0) this.view.setUint32(offset, value, true);
  }

  number(value: number): void {
    const offset = this.take(8);
    if (offset >= 0) this.view.setFloat64(offset, value, true);
  }

  bytes(value: Uint8Array): void {
    const start = this.take(inputLength(value));
    if (start >= 0) this.buffer.set(inputView(value), start);
  }

  blob(value: Uint8Array): void {
    this.word(inputLength(value));
    this.bytes(value);
  }

  text(value: string): void {
    this.blob(utf8.encode(value));
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.buffer.subarray(0, this.offset);
  }
}
