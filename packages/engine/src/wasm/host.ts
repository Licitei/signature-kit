import { MutableRef } from "effect";

export interface WasmHost {
  readonly poisoned: () => boolean;
  readonly poison: () => void;
  readonly enter: <A>(call: () => A) => A;
  readonly release: (call: () => void) => void;
}

export const makeWasmHost = (): WasmHost => {
  const poisoned = MutableRef.make(false);
  const enter = <A>(call: () => A): A => {
    MutableRef.set(poisoned, true);
    const value = call();
    MutableRef.set(poisoned, false);
    return value;
  };
  return {
    poisoned: () => MutableRef.get(poisoned),
    poison: () => MutableRef.set(poisoned, true),
    enter,
    release: (call) => {
      if (!MutableRef.get(poisoned)) enter(call);
    },
  };
};

export const withinMemory = (pointer: number, length: number, byteLength: number): boolean =>
  Number.isSafeInteger(pointer) &&
  Number.isSafeInteger(length) &&
  pointer >= 0 &&
  length >= 0 &&
  length <= byteLength - pointer;
