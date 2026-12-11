// night9 P1 quad-parity: DESKTOP end driver.
//
// Boots the real Tauri desktop app with a WebView2 remote-debugging port,
// evaluates the shared page-render snippet inside the ACTUAL webview (same
// embedded web bundle the product ships), extracts the rendered JPEGs over
// CDP and kills the app. No product code changes: the debug port comes from
// the documented WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS environment variable.
//
// Usage: node tools/quad-desktop-cdp.mjs [--out <dir>] [--port 9223] [--timeout 90000]
//        [--attach]   — do not spawn the exe; attach to an ALREADY-RUNNING
//                       instance whose webview listens on --port (night9:
//                       the ZCode Bash sandbox job blocks WebView2's child
//                       breakaway, so unattended runs launch the exe through
//                       WMI Win32_ProcessStartup with the env var injected
//                       and then attach from a normal process).
// Writes <out>/desktop/<cell>.jpg ; exit 0 = desktop end rendered.

import { spawn, execSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildQuadPageRender } from "./quad-page-render.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n) => (process.argv.indexOf(n) > 0 ? process.argv[process.argv.indexOf(n) + 1] : undefined);
const OUT = resolve(arg("--out") ?? join(ROOT, "target", "quad-parity"));
const CDP_PORT = Number(arg("--port") ?? 9223);
const TIMEOUT = Number(arg("--timeout") ?? 90000);

const exeName = process.platform === "win32" ? "framegeist-desktop.exe" : "framegeist-desktop";
const EXE = join(ROOT, "target/release", exeName);
if (!existsSync(EXE)) {
  console.error(`desktop exe missing: ${EXE}`);
  console.error("build with: cargo build --release -p framegeist-desktop --offline");
  process.exit(2);
}

const cells = [
  { name: "minimal-letterbox", kind: "frame", tplPath: join(ROOT, "templates/minimal-letterbox.json") },
  { name: "art-vermilion-seal", kind: "frame", tplPath: join(ROOT, "templates/art-vermilion-seal.json") },
  {
    name: "grid-2x2-info",
    kind: "collage",
    tplPath: join(ROOT, "templates/minimal-letterbox.json"), // unused for collage
    layoutPath: join(ROOT, "templates/layouts/grid-2x2-info.json"),
    photos: [
      join(ROOT, "templates/assets/test-photos/sample-landscape.jpg"),
      join(ROOT, "templates/assets/test-photos/sample-portrait.jpg"),
      join(ROOT, "templates/assets/test-photos/sample-square.jpg"),
      join(ROOT, "templates/assets/test-photos/sample-noexif.png"),
    ],
  },
];

const expression = buildQuadPageRender(cells);
const ATTACH = process.argv.includes("--attach");

let child = null;
let pid = 0;
if (ATTACH) {
  console.log(`desktop: attach mode — expecting the app already running with CDP on 127.0.0.1:${CDP_PORT}`);
} else {
  console.log(`desktop: launching ${EXE} with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=${CDP_PORT}`);
  child = spawn(EXE, [], {
    cwd: ROOT,
    detached: false,
    stdio: "ignore",
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT} --remote-allow-origins=*`,
    },
  });
  pid = child.pid;
}
let killed = false;
const killApp = (why) => {
  if (killed) return;
  killed = true;
  if (!pid) {
    console.log(`desktop: attach mode — leaving the app running (kill externally)`);
    return;
  }
  try {
    if (process.platform === "win32") execSync(`taskkill /PID ${pid} /T /F`, { stdio: "ignore" });
    else child.kill("SIGKILL");
    console.log(`desktop: killed pid ${pid} (${why})`);
  } catch (e) {
    console.log(`desktop: kill attempt after ${why} failed: ${e.message}`);
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let target = null;
const deadline = Date.now() + TIMEOUT;
while (Date.now() < deadline && !target) {
  if (child && child.exitCode !== null) {
    console.error(`desktop: app exited early with code ${child.exitCode}`);
    process.exit(3);
  }
  try {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`, { signal: AbortSignal.timeout(2000) });
    const list = await res.json();
    target = list.find((t) => (t.url || "").includes("tauri.localhost")) || list.find((t) => (t.title || "").includes("FrameGeist")) || null;
  } catch {
    // CDP not up yet (WebView2 still spawning)
  }
  if (!target) await sleep(700);
}
if (!target) {
  killApp("CDP timeout");
  console.error(`desktop: no CDP target appeared within ${TIMEOUT}ms (WebView2 runtime or debug port blocked?)`);
  process.exit(4);
}
console.log(`desktop: CDP target found: ${target.title} ${target.url}`);

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = (e) => rej(new Error("websocket error " + e.message ?? ""));
  setTimeout(() => rej(new Error("websocket open timeout")), 10000);
});
let seq = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
};
const send = (method, params) =>
  new Promise((res, rej) => {
    const id = ++seq;
    const t = setTimeout(() => rej(new Error(`CDP ${method} timeout`)), 120000);
    pending.set(id, (m) => {
      clearTimeout(t);
      if (m.error) rej(new Error(`CDP ${method}: ${m.error.message}`));
      else res(m.result);
    });
    ws.send(JSON.stringify({ id, method, params }));
  });

await send("Runtime.enable");
console.log(`desktop: evaluating render snippet (${(expression.length / 1e6).toFixed(2)} MB payload)...`);
const t0 = Date.now();
const result = await send("Runtime.evaluate", {
  expression,
  awaitPromise: true,
  returnByValue: true,
});
const secs = ((Date.now() - t0) / 1000).toFixed(1);
const value = result?.result?.value;
if (!value || value.ok !== true) {
  killApp("render failed");
  console.error(`desktop: in-webview render failed after ${secs}s: ${value?.error ?? JSON.stringify(result).slice(0, 400)}`);
  process.exit(5);
}
const dir = join(OUT, "desktop");
mkdirSync(dir, { recursive: true });
for (const o of value.outputs) {
  const p = join(dir, `${o.name}.jpg`);
  writeFileSync(p, Buffer.from(o.b64, "base64"));
  console.log(`desktop: wrote ${p} (${statSync(p).size} B) in ${secs}s`);
}
killApp("done");
console.log("desktop end: OK");
process.exit(0);
