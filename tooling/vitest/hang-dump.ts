import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { defineBrowserCommand } from "@vitest/browser-playwright";
import type { CDPSession } from "playwright";

declare module "vitest/browser" {
  interface BrowserCommands {
    armHangDump: (seconds: number) => Promise<void>;
  }
}

const out = process.env.HANG_PROBE_LOG ?? "hang-probe.log";
const log = (line: string) => appendFileSync(out, `${new Date().toISOString()} ${line}\n`);
let id = 5000;
const call = (session: CDPSession, sessionId: string, method: string, params: object, timeout: number) =>
  new Promise<any>((resolve) => {
    const myId = ++id;
    const timer = setTimeout(() => {
      session.off("Target.receivedMessageFromTarget", listen);
      resolve({ timeout: true });
    }, timeout);
    const listen = (event: { sessionId: string; message: string }) => {
      if (event.sessionId !== sessionId) return;
      const message = JSON.parse(event.message);
      if (message.id !== myId) return;
      clearTimeout(timer);
      session.off("Target.receivedMessageFromTarget", listen);
      resolve(message);
    };
    session.on("Target.receivedMessageFromTarget", listen);
    session
      .send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id: myId, method, params }) })
      .catch((e) => resolve({ error: String(e) }));
  });
const waitEvent = (session: CDPSession, sessionId: string, method: string, timeout: number) =>
  new Promise<any>((resolve) => {
    const timer = setTimeout(() => {
      session.off("Target.receivedMessageFromTarget", listen);
      resolve(undefined);
    }, timeout);
    const listen = (event: { sessionId: string; message: string }) => {
      if (event.sessionId !== sessionId) return;
      const message = JSON.parse(event.message);
      if (message.method !== method) return;
      clearTimeout(timer);
      session.off("Target.receivedMessageFromTarget", listen);
      resolve(message.params);
    };
    session.on("Target.receivedMessageFromTarget", listen);
  });

const pageState = `JSON.stringify([...document.querySelectorAll('iframe')].map((f) => { try { const w = f.contentWindow; const d = w.__skDebug; const now = w.performance.now(); return { src: f.src.slice(-60), now, pending: d ? [...d.pending.entries()].map(([k, v]) => ({ k, ...v, age: now - v.at })) : null, closing: d?.closing, phases: w.__skPhases?.slice(-12) }; } catch (e) { return String(e); } }))`;

const dump = async (page: any) => {
  const browser = page.context().browser();
  const session: CDPSession = await browser.newBrowserCDPSession();
  const { targetInfos } = await session.send("Target.getTargets");
  for (const target of targetInfos) {
    if (!["worker", "page", "iframe"].includes(target.type)) continue;
    const name = `${target.type}:${target.targetId.slice(0, 6)}:${target.url.split("/").pop()?.slice(0, 50)}`;
    let sessionId: string;
    try {
      ({ sessionId } = await session.send("Target.attachToTarget", { targetId: target.targetId, flatten: false }));
    } catch (e) {
      log(`${name} attach failed ${e}`);
      continue;
    }
    const alive = await call(session, sessionId, "Runtime.evaluate", { expression: "performance.now()|0", returnByValue: true }, 3000);
    log(`${name} evaluate=${alive.timeout ? "UNRESPONSIVE" : "ok"}`);
    if (target.type === "page") {
      const state = await call(session, sessionId, "Runtime.evaluate", { expression: pageState, returnByValue: true }, 5000);
      log(`PAGESTATE ${name}: ${JSON.stringify(state.result?.result?.value ?? state)}`);
    }
    await call(session, sessionId, "Debugger.enable", {}, 5000);
    const paused = waitEvent(session, sessionId, "Debugger.paused", 6000);
    await call(session, sessionId, "Debugger.pause", {}, 5000);
    const params = await paused;
    if (params === undefined) log(`STACK ${name}: idle (no JS running within 6s)`);
    else {
      log(
        `STACK ${name}: reason=${params.reason}\n` +
          params.callFrames
            .map((f: any) => `  at ${f.functionName || "<anon>"} ${f.url.split("/").slice(-2).join("/")}:${f.location.lineNumber + 1}:${f.location.columnNumber + 1}`)
            .join("\n"),
      );
      await call(session, sessionId, "Debugger.resume", {}, 5000);
    }
    await call(session, sessionId, "Debugger.disable", {}, 5000);
    await session.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
  }
  try {
    log(execFileSync("bash", ["-c", "for p in $(pgrep -f type=renderer); do ps -L -o tid,pcpu,time,comm -p $p | awk 'NR==1 || $2>1.0 || /Worker/'; done"]).toString());
  } catch (e) {
    log(`threads ${e}`);
  }
  await session.detach().catch(() => undefined);
};

export const armHangDump = defineBrowserCommand(({ page }, seconds: number) => {
  log(`armed ${seconds}s`);
  const timer = setTimeout(async () => {
    for (let round = 0; round < 3; round += 1) {
      log(`dump round ${round}`);
      await dump(page).catch((e) => log(`dump failed ${e?.stack ?? e}`));
      await new Promise((r) => setTimeout(r, 90_000));
    }
  }, seconds * 1000);
  timer.unref();
});
