export class DisplayListReader {
  readonly #ops: Uint8Array;
  readonly #view: DataView;
  #offset = 0;
  #failed = false;

  constructor(ops: Uint8Array) {
    this.#ops = ops;
    this.#view = new DataView(ops.buffer, ops.byteOffset, ops.byteLength);
  }

  get offset(): number {
    return this.#offset;
  }

  get failed(): boolean {
    return this.#failed;
  }

  get done(): boolean {
    return this.#failed || this.#offset >= this.#ops.byteLength;
  }

  fail(): void {
    this.#failed = true;
  }

  claim(length: number): number | undefined {
    const at = this.#offset;
    if (this.#failed || at + length > this.#ops.byteLength) {
      this.#failed = true;
      this.#offset = this.#ops.byteLength;
      return undefined;
    }
    this.#offset = at + length;
    return at;
  }

  u8(): number {
    const at = this.claim(1);
    return at === undefined ? 0 : this.#view.getUint8(at);
  }

  u32(): number {
    const at = this.claim(4);
    return at === undefined ? 0 : this.#view.getUint32(at, true);
  }

  f32(): number {
    const at = this.claim(4);
    return at === undefined ? 0 : this.#view.getFloat32(at, true);
  }
}
