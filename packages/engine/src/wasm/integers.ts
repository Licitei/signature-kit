import { Schema } from "effect";

export const maxUint32 = 0xffff_ffff;

const uint32Schema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxUint32 }));

export const pageIndexSchema = uint32Schema;
export const byteOffsetSchema = uint32Schema;

export const safeOffsetSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);

export const readU64 = (view: DataView, at: number) =>
  view.getUint32(at, true) + view.getUint32(at + 4, true) * 0x1_0000_0000;

export const writeU64 = (view: DataView, at: number, value: number) => {
  const whole = Math.trunc(value);
  const high = Math.trunc(whole / 0x1_0000_0000);
  view.setUint32(at, whole - high * 0x1_0000_0000, true);
  view.setUint32(at + 4, high, true);
};
