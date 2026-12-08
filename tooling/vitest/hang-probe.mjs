import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, appendFileSync } from "node:fs";

const require = createRequire(process.cwd() + "/package.json");
const { chromium } = require("playwright");

const port = process.env.HANG_PROBE_PORT ?? "9333";
const out = process.argv[2] ?? "hang-probe.log";
const log = (line) => appendFileSync(out, `${new Date().toISOString()} ${line}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let id = 1000;
const call = (session, sessionId, method, params = {}, timeout = 3000) =>
  new Promise((resolve) => {
    const myId = ++id;
    const timer = setTimeout(() => {
      session.off("Target.receivedMessageFromTarget", listen);
      resolve({ timeout: true });
    }, timeout);
    const listen = (event) => {
      if (event.sessionId !== sessionId) return;
      const message = JSON.parse(event.message);
      if (message.id !== myId) return;
      clearTimeout(timer);
      session.off("Target.receivedMessageFromTarget", listen);
      resolve(message);
    };
    session.on("Target.receivedMessageFromTarget", listen);
    session
      .send("Target.sendMessageToTarget", {
        sessionId,
        message: JSON.stringify({ id: myId, method, params }),
      })
      .catch((e) => resolve({ error: String(e) }));
  });

const waitEvent = (session, sessionId, method, timeout) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => {
      session.off("Target.receivedMessageFromTarget", listen);
      resolve(undefined);
    }, timeout);
    const listen = (event) => {
      if (event.sessionId !== sessionId) return;
      const message = JSON.parse(event.message);
      if (message.method !== method) return;
      clearTimeout(timer);
      session.off("Target.receivedMessageFromTarget", listen);
      resolve(message.params);
    };
    session.on("Target.receivedMessageFromTarget", listen);
  });

const threads = () => {
  try {
    const pids = execFileSync("pgrep", ["-f", `remote-debugging-port=${port}`]).toString().trim().split("\n");
    const all = execFileSync("pgrep", ["-f", "type=renderer"]).toString().trim().split("\n");
    const rows = [];
    for (const pid of all) {
      const ppid = execFileSync("ps", ["-o", "ppid=", "-p", pid]).toString().trim();
      if (!pids.includes(ppid) && !pids.some((p) => {
        try { return execFileSync("ps", ["-o", "ppid=", "-p", ppid]).toString().trim() === p; } catch { return false; }
      })) continue;
      const text = execFileSync("ps", ["-L", "-o", "tid,pcpu,time,comm", "-p", pid]).toString();
      rows.push(`renderer ${pid}\n${text.split("\n").filter((l) => /Worker|Main|CrRenderer|pcpu|TID/i.test(l) || /\s[1-9]\d?\.\d/.test(l)).join("\n")}`);
    }
    return rows.join("\n");
  } catch (e) {
    return `threads: ${e}`;
  }
};

const dumpStack = async (session, sessionId, label) => {
  await call(session, sessionId, "Debugger.enable", {}, 5000);
  const paused = waitEvent(session, sessionId, "Debugger.paused", 8000);
  await call(session, sessionId, "Debugger.pause", {}, 5000);
  const params = await paused;
  if (params === undefined) {
    log(`STACK ${label}: no pause within 8s (thread idle: no JS running)`);
  } else {
    const frames = params.callFrames
      .map((f) => `  at ${f.functionName || "<anon>"} ${f.url.split("/").slice(-2).join("/")}:${f.location.lineNumber + 1}:${f.location.columnNumber + 1}`)
      .join("\n");
    log(`STACK ${label}: reason=${params.reason}\n${frames}`);
    await call(session, sessionId, "Debugger.resume", {}, 5000);
  }
  await call(session, sessionId, "Debugger.disable", {}, 5000);
};

const main = async () => {
  let browser;
  for (let attempt = 0; attempt < 600; attempt += 1) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5000 });
      break;
    } catch {
      await sleep(2000);
    }
  }
  if (!browser) return log("could not connect");
  log("connected");
  const session = await browser.newBrowserCDPSession();
  const stuck = new Map();
  const startedAt = Date.now();
  const dumpAfter = Number(process.env.HANG_DUMP_AFTER ?? "0") * 1000;
  let lastDump = 0;
  for (;;) {
    if (dumpAfter > 0 && Date.now() - startedAt < dumpAfter) {
      await sleep(5000);
      continue;
    }
    let targets;
    try {
      ({ targetInfos: targets } = await session.send("Target.getTargets"));
    } catch (e) {
      log(`getTargets failed ${e}; exiting`);
      return;
    }
    const workers = targets.filter(({ type }) => type === "worker" || type === "iframe" || type === "page");
    const results = [];
    for (const target of workers) {
      let sessionId;
      try {
        ({ sessionId } = await session.send("Target.attachToTarget", { targetId: target.targetId, flatten: false }));
      } catch (e) {
        results.push(`${target.type}:${target.url.split("/").pop()} attach-failed`);
        continue;
      }
      const evaluated = await call(session, sessionId, "Runtime.evaluate", { expression: "performance.now()|0", returnByValue: true }, 3000);
      const ok = !evaluated.timeout && evaluated.result?.result?.value !== undefined;
      const name = `${target.type}:${target.targetId.slice(0, 6)}:${target.url.split("/").pop()?.slice(0, 60)}`;
      results.push(`${name}=${ok ? "ok" : "UNRESPONSIVE"}`);
      const count = ok ? 0 : (stuck.get(target.targetId) ?? 0) + 1;
      stuck.set(target.targetId, count);
      const forced = existsSync(`${out}.dump`) || (dumpAfter > 0 && Date.now() - startedAt > dumpAfter && Date.now() - lastDump > 110000);
      if (forced && target.type === "page") {
        const state = await call(session, sessionId, "Runtime.evaluate", { expression: `JSON.stringify([...document.querySelectorAll('iframe')].map((f) => { try { const w = f.contentWindow; const d = w.__skDebug; const now = w.performance.now(); return { src: f.src.slice(-80), now, pending: d ? [...d.pending.entries()].map(([k, v]) => ({ k, ...v, age: now - v.at })) : null, closing: d?.closing, phases: w.__skPhases?.slice(-12) }; } catch (e) { return String(e); } }))`, returnByValue: true }, 5000);
        log(`PAGESTATE ${name}: ${JSON.stringify(state.result?.result?.value ?? state)}`);
      }
      if (count === 2 || forced) {
        log(`dumping ${name} (count=${count} forced=${forced})`);
        await dumpStack(session, sessionId, name);
        log(threads());
      }
      await session.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
    }
    log(`targets ${results.length}: ${results.join(" | ")}`);
    if (dumpAfter > 0 && Date.now() - startedAt > dumpAfter && Date.now() - lastDump > 110000) lastDump = Date.now();
    await sleep(15000);
  }
};

main().catch((e) => log(`probe crashed ${e?.stack ?? e}`));
