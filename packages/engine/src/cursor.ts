export class Cursor {
  #position: number;

  constructor(position = 0) {
    this.#position = position;
  }

  get position(): number {
    return this.#position;
  }

  advance(count = 1): void {
    this.#position += count;
  }

  moveTo(position: number): void {
    this.#position = position;
  }
}
