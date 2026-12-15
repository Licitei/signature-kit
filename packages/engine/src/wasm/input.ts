export const inputLength = (bytes: Uint8Array): number =>
  Reflect.get(Uint8Array.prototype, "length", bytes);

export const inputView = (bytes: Uint8Array): Uint8Array =>
  new Uint8Array(
    Reflect.get(Uint8Array.prototype, "buffer", bytes),
    Reflect.get(Uint8Array.prototype, "byteOffset", bytes),
    inputLength(bytes),
  );

export const byteParts = (sources: readonly Uint8Array[]) => {
  const parts = sources.map((bytes) => ({ bytes, length: inputLength(bytes) }));
  const totalLength = parts.reduce((sum, part) => sum + part.length, 0);
  return {
    totalLength,
    write: (target: Uint8Array) => {
      let offset = 0;
      for (const { bytes, length } of parts) {
        if (inputLength(bytes) !== length) return false;
        target.set(bytes, offset);
        offset += length;
      }
      return offset === inputLength(target);
    },
  };
};
