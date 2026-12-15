import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

const [wasm, directory] = process.argv.slice(2);
const instantiate = async () =>
  (await WebAssembly.instantiate(await readFile(wasm))).instance.exports;

test("rejects invalid upload ranges before reading linear memory", async () => {
  const abi = await instantiate();
  assert.equal(abi.vision_alloc(0), 0);
  assert.equal(abi.vision_load(0, 32), -3);
  const ptr = abi.vision_alloc(64);
  assert.ok(ptr > 0);
  assert.equal(ptr % 16, 0);
  assert.equal(abi.vision_load(ptr, 0), -1);
  assert.equal(abi.vision_load(ptr, 65), -3);
  assert.equal(abi.vision_load(ptr, -1), -3);
  assert.equal(abi.vision_load(abi.memory.buffer.byteLength, 128), -3);
  abi.vision_dealloc(ptr, 63);
  assert.equal(abi.vision_load(ptr, 64), -1);
  abi.vision_dealloc(ptr, 64);
  assert.equal(abi.vision_load(ptr, 64), -3);
  abi.vision_dealloc(ptr, 64);
});

test("canonical models share one arena across load, run, release and reload", async () => {
  const abi = await instantiate();
  const read = (name) => readFile(join(directory, name));
  const upload = (bytes) => {
    const ptr = abi.vision_alloc(bytes.length);
    assert.ok(ptr > 0);
    assert.equal(ptr % 16, 0);
    new Uint8Array(abi.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  };
  const load = async (name) => {
    const bytes = await read(name + ".skvm");
    const ptr = upload(bytes);
    const handle = abi.vision_load(ptr, bytes.length);
    abi.vision_dealloc(ptr, bytes.length);
    assert.ok(handle > 0);
    return handle;
  };
  const result = () =>
    new Uint8Array(abi.memory.buffer, abi.vision_result_ptr(), abi.vision_result_len()).slice();
  const gray = (await read("det_db_v1.pixels")).filter((_, i) => i % 3 === 0);
  const rgb = await read("page_vision_v2.pixels");
  const rgba = new Uint8Array(640 * 896 * 4).fill(255);
  for (const pixel of Array.from({ length: Math.ceil(rgb.length / 3) }, (_, index) => index))
    rgba.set(rgb.subarray(pixel * 3, pixel * 3 + 3), pixel * 4);
  const g = upload(gray);
  const p = upload(rgba);
  const det = await load("det_db_v1");
  const page = await load("page_vision_v2");
  const rec = await load("rec_latin_v4");
  const ocr = (id) => abi.vision_ocr_gray(det, id, 960, 384, g, gray.length);
  const detect = () => abi.vision_db_gray(det, 960, 384, g, gray.length);
  assert.equal(ocr(rec), 0);
  const first = result();
  assert.equal(new DataView(first.buffer).getUint32(4, true), 2);
  assert.equal(abi.vision_page_rgba(page, 640, 896, p, rgba.length), 0);
  assert.ok(abi.vision_result_len() > 48);
  assert.equal(abi.vision_free(page), 0);
  assert.equal(abi.vision_free(page), -5);
  assert.equal(detect(), 0);
  assert.equal(abi.vision_result_len(), 80);
  assert.equal(ocr(0), -3);
  assert.equal(abi.vision_result_len(), 0);
  assert.equal(abi.vision_db_gray(det, 960, 384, g, gray.length - 1), -3);
  assert.equal(abi.vision_db_gray(det, 960, 384, 0, gray.length), -3);
  assert.equal(abi.vision_db_gray(det, 960, 384, p + rgba.length, gray.length), -3);
  assert.equal(abi.vision_free(rec), 0);
  assert.equal(ocr(rec), -5);
  const replacement = await load("rec_latin_v4");
  assert.equal(ocr(replacement), 0);
  assert.deepEqual(result(), first);
  assert.equal(abi.vision_free(det), 0);
  assert.equal(detect(), -5);
  assert.equal(abi.vision_free(replacement), 0);
  assert.equal(abi.vision_result_len(), 0);
  const apex = await load("det_apex_v3b");
  const latin = await load("rec_apex_v6");
  const shadow = gray.map((value, i) => (value * (45000 + (i % 960) * 43)) / 100000);
  new Uint8Array(abi.memory.buffer, g, shadow.length).set(shadow);
  const recognize = () => {
    assert.equal(abi.vision_ocr_gray(apex, latin, 960, 384, g, shadow.length), 0);
    return Buffer.from(result());
  };
  const bytes = recognize();
  const memory = abi.memory.buffer.byteLength;
  assert.deepEqual(recognize(), bytes);
  assert.equal(abi.memory.buffer.byteLength, memory);
  const charset = (await read("charset.txt")).toString().split("\n");
  const { lines, offset } = Array.from({ length: bytes.readUInt32LE(4) }).reduce(
    (state) => {
      const tokens = bytes.readUInt32LE(state.offset + 36);
      const first = state.offset + 40;
      const text = Array.from({ length: tokens }, (_, index) =>
        String(charset[bytes.readUInt32LE(first + index * 12)]),
      ).join("");
      const after = first + tokens * 12;
      state.lines.push(text);
      return { lines: state.lines, offset: after + 4 + 32 * bytes.readUInt32LE(after) };
    },
    { lines: [], offset: 8 },
  );
  assert.equal(offset, bytes.length);
  assert.equal(lines.join("\n"), (await read("lines.txt")).toString());
  assert.equal(abi.vision_free(apex), 0);
  assert.equal(abi.vision_free(latin), 0);
  abi.vision_dealloc(g, gray.length);
  abi.vision_dealloc(p, rgba.length);
});
