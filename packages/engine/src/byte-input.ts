const apply = Reflect.apply;
const typedArrayPrototype: object = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayGetter = <K extends "byteLength" | "byteOffset" | "buffer">(key: K) => {
  const descriptor: { readonly get?: (this: Uint8Array | Float64Array) => Uint8Array[K] } =
    Object.getOwnPropertyDescriptor(typedArrayPrototype, key)!;
  const get = descriptor.get!;
  return (bytes: Uint8Array | Float64Array): Uint8Array[K] => apply(get, bytes, []);
};

export const inputLength = typedArrayGetter("byteLength");
const inputOffset = typedArrayGetter("byteOffset");
const inputBuffer = typedArrayGetter("buffer");

export const inputView = (bytes: Uint8Array): Uint8Array =>
  new Uint8Array(inputBuffer(bytes), inputOffset(bytes), inputLength(bytes));

export const inputDataView = (bytes: Uint8Array, offset = 0) =>
  new DataView(inputBuffer(bytes), inputOffset(bytes) + offset, inputLength(bytes) - offset);

export const byteParts = (sources: readonly Uint8Array[]) => {
  const parts = sources.map((bytes) => ({ bytes, length: inputLength(bytes) }));
  const totalLength = parts.reduce((sum, part) => sum + part.length, 0);
  return {
    totalLength,
    write: (target: Uint8Array) =>
      parts.reduce<number | undefined>((offset, { bytes, length }) => {
        if (offset === undefined || inputLength(bytes) !== length) return undefined;
        target.set(inputView(bytes), offset);
        return offset + length;
      }, 0) === inputLength(target),
  };
};
