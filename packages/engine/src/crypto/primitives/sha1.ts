const initial = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);

function rotateLeft(word: number, distance: number): number {
  return (word << distance) | (word >>> (32 - distance));
}

function compress(state: Uint32Array, view: DataView, offset: number, schedule: Uint32Array) {
  for (let index = 0; index < 16; index++) {
    schedule[index] = view.getUint32(offset + index * 4);
  }
  for (let index = 16; index < 80; index++) {
    schedule[index] = rotateLeft(
      schedule[index - 3]! ^ schedule[index - 8]! ^ schedule[index - 14]! ^ schedule[index - 16]!,
      1,
    );
  }

  let a = state[0]!;
  let b = state[1]!;
  let c = state[2]!;
  let d = state[3]!;
  let e = state[4]!;

  for (let index = 0; index < 80; index++) {
    let mix: number;
    let constant: number;
    if (index < 20) {
      mix = (b & c) | (~b & d);
      constant = 0x5a827999;
    } else if (index < 40) {
      mix = b ^ c ^ d;
      constant = 0x6ed9eba1;
    } else if (index < 60) {
      mix = (b & c) | (b & d) | (c & d);
      constant = 0x8f1bbcdc;
    } else {
      mix = b ^ c ^ d;
      constant = 0xca62c1d6;
    }

    const next = (rotateLeft(a, 5) + mix + e + constant + schedule[index]!) >>> 0;
    e = d;
    d = c;
    c = rotateLeft(b, 30);
    b = a;
    a = next;
  }

  state[0] = state[0]! + a;
  state[1] = state[1]! + b;
  state[2] = state[2]! + c;
  state[3] = state[3]! + d;
  state[4] = state[4]! + e;
}

function writeDigest(state: Uint32Array, target: DataView) {
  for (let index = 0; index < state.length; index++) target.setUint32(index * 4, state[index]!);
}

export function sha1(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const message = new Uint8Array(Math.ceil((data.length + 9) / 64) * 64);
  message.set(data);
  message[data.length] = 0x80;
  const view = new DataView(message.buffer);
  view.setUint32(message.length - 8, Math.floor(data.length / 0x20000000));
  view.setUint32(message.length - 4, data.length * 8);

  const state = new Uint32Array(initial);
  const schedule = new Uint32Array(80);
  for (let offset = 0; offset < message.length; offset += 64) {
    compress(state, view, offset, schedule);
  }
  const digest = new Uint8Array(20);
  writeDigest(state, new DataView(digest.buffer));
  return digest;
}

export function sha1Iterate(digest: Uint8Array, count: number): Uint8Array<ArrayBuffer> {
  const block = new Uint8Array(64);
  block.set(digest.subarray(0, 20));
  block[20] = 0x80;
  block[63] = 160;
  const view = new DataView(block.buffer);
  const state = new Uint32Array(5);
  const schedule = new Uint32Array(80);
  for (let index = 0; index < count; index++) {
    state.set(initial);
    compress(state, view, 0, schedule);
    writeDigest(state, view);
  }
  return block.slice(0, 20);
}
