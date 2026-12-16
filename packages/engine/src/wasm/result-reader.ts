import { maxUint32 } from "./integers.js";

const utf8 = new TextDecoder();

const MAX_SAFE_HIGH_WORD = 0x1f_ffff;

export const align8 = (value: number): number => value + 7 - ((value + 7) % 8);

export const isU32 = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0 && value <= maxUint32;

export class ResultReader {
  readonly length: number;
  readonly #memory: ArrayBuffer;
  readonly #view: DataView;
  readonly #bytes: Uint8Array;
  readonly #absolute: number;
  #valid = true;

  constructor(memory: ArrayBuffer, pointer: number, length: number) {
    const inside = isU32(pointer) && isU32(length) && pointer + length <= memory.byteLength;
    this.#memory = memory;
    this.length = inside ? length : 0;
    this.#absolute = inside ? pointer : 0;
    this.#view = new DataView(memory, this.#absolute, this.length);
    this.#bytes = new Uint8Array(memory, this.#absolute, this.length);
    if (!inside) this.#valid = false;
  }

  get valid(): boolean {
    return this.#valid;
  }

  invalidate(): void {
    this.#valid = false;
  }

  require(condition: boolean): boolean {
    if (!condition) this.#valid = false;
    return condition && this.#valid;
  }

  fits(at: number, size: number): boolean {
    return this.require(
      Number.isSafeInteger(at) &&
        Number.isSafeInteger(size) &&
        at >= 0 &&
        size >= 0 &&
        at + size <= this.length,
    );
  }

  fitsWithin(at: number, size: number, end: number): boolean {
    return (
      this.require(end <= this.length) && this.fits(at, size) && this.require(at + size <= end)
    );
  }

  count(count: number, recordBytes: number, at: number): number {
    return count === 0 || this.fits(at, count * recordBytes) ? count : 0;
  }

  u32(at: number): number {
    return this.fits(at, 4) ? this.#view.getUint32(at, true) : 0;
  }

  i32(at: number): number {
    return this.fits(at, 4) ? this.#view.getInt32(at, true) : 0;
  }

  u16(at: number): number {
    return this.fits(at, 2) ? this.#view.getUint16(at, true) : 0;
  }

  f64(at: number): number {
    return this.fits(at, 8) ? this.#view.getFloat64(at, true) : 0;
  }

  u64(at: number): number {
    if (!this.fits(at, 8)) return 0;
    const high = this.#view.getUint32(at + 4, true);
    return this.require(high <= MAX_SAFE_HIGH_WORD)
      ? this.#view.getUint32(at, true) + high * 0x1_0000_0000
      : 0;
  }

  box(at: number): [number, number, number, number] {
    return this.fits(at, 32)
      ? [
          this.#view.getFloat64(at, true),
          this.#view.getFloat64(at + 8, true),
          this.#view.getFloat64(at + 16, true),
          this.#view.getFloat64(at + 24, true),
        ]
      : [0, 0, 0, 0];
  }

  copy(at: number, size: number): Uint8Array<ArrayBuffer> {
    return this.fits(at, size) ? this.#bytes.slice(at, at + size) : new Uint8Array(0);
  }

  transient(at: number, size: number): Uint8Array {
    return this.fits(at, size) ? this.#bytes.subarray(at, at + size) : new Uint8Array(0);
  }

  text(at: number, size: number): string {
    return this.fits(at, size) ? utf8.decode(this.#bytes.subarray(at, at + size)) : "";
  }

  f64s(at: number, count: number): Float64Array<ArrayBuffer> {
    return this.fits(at, count * Float64Array.BYTES_PER_ELEMENT) &&
      this.require((this.#absolute + at) % Float64Array.BYTES_PER_ELEMENT === 0)
      ? new Float64Array(this.#memory, this.#absolute + at, count).slice()
      : new Float64Array(0);
  }

  u32s(at: number, count: number): Uint32Array<ArrayBuffer> {
    return this.fits(at, count * Uint32Array.BYTES_PER_ELEMENT) &&
      this.require((this.#absolute + at) % Uint32Array.BYTES_PER_ELEMENT === 0)
      ? new Uint32Array(this.#memory, this.#absolute + at, count).slice()
      : new Uint32Array(0);
  }

  header(at: number, magic: number, version: number): boolean {
    return this.fits(at, 8) && this.u32(at) === magic && this.u32(at + 4) === version;
  }
}
