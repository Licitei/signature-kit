export const byteParts = (sources: readonly Uint8Array[]) => {
  const parts = sources.map((bytes) => ({ bytes, length: bytes.byteLength }));
  const totalLength = parts.reduce((sum, part) => sum + part.length, 0);
  return {
    totalLength,
    write: (target: Uint8Array) => {
      let offset = 0;
      for (const { bytes, length } of parts) {
        if (bytes.byteLength !== length) return false;
        target.set(bytes, offset);
        offset += length;
      }
      return offset === target.byteLength;
    },
  };
};
