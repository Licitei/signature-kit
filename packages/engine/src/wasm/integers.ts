import { Schema } from "effect";

export const maxUint32 = 0xffff_ffff;

export const pageIndexSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: maxUint32 }),
);

export const byteOffsetSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: maxUint32 }),
);

export const safeOffsetSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
