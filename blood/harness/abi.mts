import assert from "node:assert/strict";
import { constants, deflateRawSync } from "node:zlib";

import { casesOf, flateOps, flateRequest } from "./cases.mts";
import { call, compile, concat, instantiate, modulePath, u32 } from "./module.mts";
import type { Answer, Engine, ModuleExports, ModuleName } from "./module.mts";
import { makeRandom } from "./random.mts";

const probe = { echo: 1, overflow: 2, outOfBounds: 3, exhaust: 4, recurse: 5 } as const;
/** The first word of the record behind `__blood_last_trap_ptr`. */
const trapKinds = { overflow: 1, bounds: 4, outOfMemory: 7, badArgument: 9 } as const;

const open = (module: ModuleName, engine: Engine) =>
  instantiate(compile(modulePath("speed", module, engine)));
const mebibytes = (core: ModuleExports) => core.memory.buffer.byteLength / 2 ** 20;
const show = (answer: Answer) =>
  answer.kind === "trap" ? `trap kind ${answer.trapKind}: ${answer.message}` : answer.kind;

const traps = () => {
  const core = open("probe", "blood");
  const alive = () => call(core, probe.echo, u32(7)).kind === "ok";
  const failing = [
    ["integer overflow", probe.overflow, trapKinds.overflow],
    ["index out of bounds", probe.outOfBounds, trapKinds.bounds],
    ["heap exhausted by a growing Vec", probe.exhaust, trapKinds.outOfMemory],
  ] as const;
  failing.forEach(([label, operation, kind]) => {
    const answer = call(core, operation, u32(1));
    assert.ok(answer.kind === "trap" && answer.trapKind === kind, `${label}: ${show(answer)}`);
    console.log(`${label}: ${show(answer)}; instance still answers: ${alive()}`);
  });
  const deep = call(core, probe.recurse, u32(50_000_000));
  assert.equal(deep.kind, "trap");
  console.log(`unbounded recursion: ${show(deep)}; instance still answers: ${alive()}`);
};

/** What each trap costs when the instance is kept instead of replaced. */
const afterTraps = () => {
  const core = open("probe", "blood");
  const before = mebibytes(core);
  const alive = { calls: 0 };
  Array.from({ length: 2000 }).forEach(() => {
    call(core, probe.outOfBounds, u32(1));
    if (call(core, probe.echo, u32(7)).kind === "ok") alive.calls += 1;
  });
  console.log(
    `2000 traps on one instance: memory ${before.toFixed(1)} -> ${mebibytes(core).toFixed(1)} MiB, ${alive.calls} of 2000 calls in between answered`,
  );
};

const exhaustion = () => {
  const zeros = deflateRawSync(new Uint8Array(1 << 26), { finishFlush: constants.Z_FULL_FLUSH });
  const bomb = flateRequest(0xffff_ffff, concat(...Array.from({ length: 70 }, () => zeros)));
  (["blood", "rust"] as const).forEach((engine) => {
    const core = open("flate", engine);
    assert.equal(core.sk_alloc(0xffff_ff00), 0);
    const answer = call(core, flateOps.inflateRaw, bomb);
    console.log(
      `${engine}: allocating 4 GiB answers null; inflating past 4 GiB: ${show(answer)}, memory ${mebibytes(core)} MiB`,
    );
    assert.notEqual(answer.kind, "ok");
  });
};

const wrongPointers = () => {
  const core = open("flate", "blood");
  const refused = [
    [0, 0],
    [0, 5],
    [0xffff_fff0, 64],
  ].map(([pointer = 0, length = 0]) => {
    try {
      const result = core.sk_call(flateOps.deflate, pointer, length) >>> 0;
      return `(${pointer}, ${length}) answered status ${new DataView(core.memory.buffer).getUint32(result + 4, true)}`;
    } catch (error) {
      return `(${pointer}, ${length}) ${String(error)}`;
    }
  });
  console.log(`requests outside memory: ${refused.join("; ")}`);
};

const soak = (module: ModuleName, engine: Engine) => {
  const core = open(module, engine);
  const cases = casesOf(module, makeRandom(3), 4000)
    .filter(({ request }) => request.length < 100_000)
    .slice(-2500);
  const round = () => {
    cases.forEach(({ label, operation, request }) => {
      const answer = call(core, operation, request);
      assert.ok(answer.kind === "ok" || answer.kind === "failed", `${label}: ${show(answer)}`);
    });
    return mebibytes(core);
  };
  const [first, ...rest] = [round(), round(), round(), round()];
  console.log(
    `${module} ${engine}: memory after ${cases.length} calls ${first} MiB, after ${cases.length * 4} calls ${rest.at(-1)} MiB`,
  );
  if (engine === "blood") assert.deepEqual(rest, [first, first, first]);
};

traps();
afterTraps();
wrongPointers();
(["flate", "der", "csv"] as const).forEach((module) => {
  soak(module, "blood");
  soak(module, "rust");
});
exhaustion();
