import { casesOf } from "./cases.ts";
import type { Case } from "./cases.ts";
import { explain, verifyDifferences } from "./differences.ts";
import { openEngine } from "./module.ts";
import type { Answer, Level, ModuleName } from "./module.ts";
import { makeRandom } from "./random.ts";

const [levelName = "speed", rounds = "20000", seed = "1", only] = process.argv.slice(2);
const level: Level = levelName === "size" ? "size" : "speed";
const modules: ReadonlyArray<ModuleName> = ["flate", "der", "csv"];

const describe = (answer: Answer) => {
  if (answer.kind === "ok")
    return `ok ${answer.payload.length} ${Buffer.from(answer.payload.subarray(0, 48)).toString("hex")}`;
  if (answer.kind === "failed") return `failed ${answer.codes.join(" ")}`;
  return answer.kind === "trap" ? `trap ${answer.trapKind} ${answer.message}` : answer.kind;
};

const same = (a: Answer, b: Answer) => {
  if (a.kind === "ok" && b.kind === "ok") return Buffer.compare(a.payload, b.payload) === 0;
  return (
    a.kind === "failed" &&
    b.kind === "failed" &&
    a.codes.every((code, index) => code === b.codes[index])
  );
};

const compare = (module: ModuleName) => {
  const blood = openEngine(level, module, "blood");
  const rust = openEngine(level, module, "rust");
  const count = { cases: 0, ok: 0, failed: 0 };
  const explained = new Map<string, number>();
  const mismatches: Array<string> = [];
  const check = (entry: Case) => {
    const ours = blood.run(entry.operation, entry.request);
    const theirs = rust.run(entry.operation, entry.request);
    count.cases += 1;
    if (theirs.kind === "ok") count.ok += 1;
    else count.failed += 1;
    if (same(ours, theirs)) return;
    const reason = explain(module, entry, ours, theirs);
    if (reason !== undefined) {
      explained.set(reason, (explained.get(reason) ?? 0) + 1);
      return;
    }
    mismatches.push(
      `${module} op ${entry.operation} ${entry.label}\n  blood ${describe(ours)}\n  rust  ${describe(theirs)}\n  request ${Buffer.from(entry.request.subarray(0, 200)).toString("hex")} (${entry.request.length})`,
    );
  };
  casesOf(module, makeRandom(Number(seed)), Number(rounds)).forEach(check);
  const intentional = [...explained].map(([id, times]) => `, ${times} ${id}`).join("");
  console.log(
    `${module}: ${count.cases} cases, ${count.ok} decoded, ${count.failed} refused${intentional}, ${mismatches.length} mismatches`,
  );
  mismatches.slice(0, 12).forEach((line) => console.log(line));
  return mismatches.length;
};

const failures =
  verifyDifferences(level) +
  modules
    .filter((module) => only === undefined || only === module)
    .map(compare)
    .reduce((total, found) => total + found, 0);
process.exitCode = failures === 0 ? 0 : 1;
