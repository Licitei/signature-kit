import { inputDataView, inputLength, inputView } from "../wasm/input.js";

const utf8 = new TextEncoder();
export const noColor = 0xffffffff;

export const color = (colors: ReadonlyMap<string, number>, value: string): number =>
  value.startsWith("#") ? Number.parseInt(value.slice(1), 16) : (colors.get(value) ?? noColor);

export class Wire {
  private buffer = new Uint8Array(4096);
  private view = inputDataView(this.buffer);
  private offset = 0;

  private take(length: number): number {
    const start = this.offset;
    this.offset += length;
    const capacity = inputLength(this.buffer);
    if (this.offset > capacity) {
      const next = new Uint8Array(Math.max(this.offset, capacity * 2));
      next.set(this.buffer);
      this.buffer = next;
      this.view = inputDataView(next);
    }
    return start;
  }

  byte(value: number): void {
    const offset = this.take(1);
    this.view.setUint8(offset, value);
  }

  word(value: number): void {
    const offset = this.take(4);
    this.view.setUint32(offset, value, true);
  }

  number(value: number): void {
    const offset = this.take(8);
    this.view.setFloat64(offset, value, true);
  }

  bytes(value: Uint8Array): void {
    const start = this.take(inputLength(value));
    this.buffer.set(inputView(value), start);
  }

  blob(value: Uint8Array): void {
    this.word(inputLength(value));
    this.bytes(value);
  }

  text(value: string): void {
    this.blob(utf8.encode(value));
  }

  finish(): Uint8Array {
    return this.buffer.subarray(0, this.offset);
  }
}
