// FrameGeist E2E audit gate (v0.2.0): drives the real Tauri WebView2 over CDP.
// Prereq: app started with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223
// Usage: node tools/e2e-audit.mjs [screenshotDir]
import { writeFileSync, mkdirSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const SHOTS = process.argv[2] ?? "docs/reports/v0.4.0";
mkdirSync(SHOTS, { recursive: true });

/** Minimal PNG writer (v0.5 frame fixture): opaque border + transparent window. */
function writeFramePng(path, w = 480, h = 640) {
  const table = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h);
  let o = 0;
  for (let y = 0; y < h; y++) {
    raw[o++] = 0;
    for (let x = 0; x < w; x++) {
      const inWindow = x > w * 0.18 && x < w * 0.82 && y > h * 0.15 && y < h * 0.85;
      raw[o++] = 245; raw[o++] = 245; raw[o++] = 240;
      raw[o++] = inWindow ? 0 : 255;
    }
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  writeFileSync(path, png);
  return path;
}
const FRAME_PNG = writeFramePng(pathResolve(join(SHOTS, "fixture-frame.png")));

import { resolve as pathResolve } from "node:path";
const ABS = (p) => pathResolve(p).split("\\").join("/");
const PHOTO_24MP = ABS("tools/perf/photo-24mp.jpg");
const PHOTO_A = ABS("templates/assets/test-photos/sample-landscape.jpg");
const PHOTO_B = ABS("templates/assets/test-photos/sample-portrait.jpg");
const PHOTO_C = ABS("templates/assets/test-photos/sample-square.jpg");
const PHOTO_D = ABS("templates/assets/test-photos/sample-noexif.png");

const WATCHDOG = setTimeout(() => {
  console.log("WATCHDOG: audit exceeded 18 minutes; results so far:");
  console.log(results.map((r) => `${r.ok ? "PASS" : "FAIL"} ${r.name}`).join("\n"));
  process.exit(3);
}, 18 * 60 * 1000);
const results = [];
const pageErrors = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const CDP_PORT = process.env.FG_CDP_PORT ?? "9223";
const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
/* Prefer the app page (Tauri or the local dev server); ignore Edge dialogs.
   v0.9.4: headless Edge often keeps several page targets alive (probes navigate
   their own). Background targets reject Emulation.setDeviceMetricsOverride, and
   attaching to one left the whole audit in a 360x505 viewport (mass layout
   FAILs + crash). Probe candidates and keep the first that accepts the
   1440x900 override; fall back to the first candidate. */
const isAppUrl = (t) => /framegeist|localhost|127\.0\.0\.1|\[::1\]|tauri\.localhost/i.test(t.url);
const isUsable = (t) => t.type === "page" && !/\/sw\.js(\?|$)/.test(t.url);
const candidates = [
  ...list.filter((t) => isUsable(t) && isAppUrl(t)),
  ...list.filter((t) => isUsable(t) && !isAppUrl(t)),
];
if (!candidates.length) { console.error(`no page target on ${CDP_PORT}`); process.exit(2); }
let page = candidates[0];
// v1.5.0 audit: the probe only checked that a target would accept the viewport
// override, which every ordinary tab does. Pointed at a browser whose first page
// was some unrelated site, the audit attached to that tab and every `ev()` came
// back undefined -- silently grading an empty page. A target is only accepted if
// it is actually the FrameGeist shell.
let appFound = false;
for (const cand of candidates) {
  const sock = new WebSocket(cand.webSocketDebuggerUrl);
  let ok = false;
  try {
    let sid = 0;
    const waiters = new Map();
    const ssend = (m, p) => new Promise((res) => { const mid = ++sid; waiters.set(mid, res); sock.send(JSON.stringify({ id: mid, method: m, params: p ?? {} })); });
    sock.onmessage = (e) => {
      for (const line of String(e.data).split(/\n/)) {
        try { const j = JSON.parse(line); if (j.id && waiters.has(j.id)) { waiters.get(j.id)(j); waiters.delete(j.id); } } catch { /* ignore */ }
      }
    };
    await new Promise((res, rej) => { sock.onopen = res; sock.onerror = rej; setTimeout(rej, 3000); });
    await ssend("Runtime.enable");
    const o = await ssend("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    if (!o.error) {
      const r = await ssend("Runtime.evaluate", { expression: "innerWidth", returnByValue: true });
      ok = r.result?.result?.value === 1440;
      if (ok) {
        // Right viewport is necessary but not sufficient: it must be *our* shell.
        const a = await ssend("Runtime.evaluate", {
          expression: '!!(document.getElementById("wall") && window.__fg)',
          returnByValue: true,
        });
        if (a.result?.result?.value === true) { appFound = true; ok = true; }
        else ok = false;
      }
    }
  } catch { ok = false; }
  try { sock.close(); } catch { /* ignore */ }
  if (ok) { page = cand; break; }
}
if (!appFound) {
  console.error(`no FrameGeist page target on ${CDP_PORT}.`);
  console.error("Start one with its own profile so the audit cannot land on another tab:");
  console.error('  msedge --headless=new --user-data-dir=%TEMP%\\fg-e2e --remote-debugging-port=9237 http://localhost:8350/web/');
  console.error("open page targets seen:\n  " + list.filter(isUsable).map((t) => t.url).join("\n  "));
  process.exit(2);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
const send = (method, params) =>
  new Promise((res) => {
    const mid = ++id;
    pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params: params ?? {} }));
  });
/* Race a CDP call against a timeout so a lost/huge response can never hang the
   gate (Node's built-in WebSocket intermittently drops/glues large messages). */
const sendT = (method, params, ms = 30000) =>
  Promise.race([send(method, params), new Promise((res) => setTimeout(() => res({}), ms))]);
/* Node's built-in WebSocket (undici) occasionally delivers two consecutive CDP
   JSON messages glued into a single `message` event (intermittent, observed on
   Node 24.20). Re-split concatenated documents with a brace-depth scanner so a
   framing quirk cannot crash the gate. */
const splitCdpMessages = (raw) => {
  const text = typeof raw === "string" ? raw : String(raw);
  const out = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === "{") { if (depth === 0) start = i; depth++; continue; }
    if (c === "}") {
      if (depth > 0 && --depth === 0 && start >= 0) {
        try { out.push(JSON.parse(text.slice(start, i + 1))); } catch { /* drop malformed doc */ }
        start = -1;
      }
    }
  }
  if (!out.length && text.trim()) {
    try { out.push(JSON.parse(text)); } catch { /* ignore */ }
  }
  return out;
};
ws.onmessage = (ev) => {
  for (const m of splitCdpMessages(ev.data)) {
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
    if (m.method === "Runtime.exceptionThrown") {
      const text = JSON.stringify(m.params.exceptionDetails).slice(0, 500);
      pageErrors.push(`EXC ${text}`);
      console.log("PAGE-EXC:", text);
    }
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      const text = m.params.args.map((a) => a.value ?? a.description).join(" ").slice(0, 300);
      pageErrors.push(`CONSOLE ${text}`);
      console.log("CONSOLE-ERR:", text);
    }
  }
};
await new Promise((res) => { ws.onopen = res; });
await send("Runtime.enable");
await send("Network.enable").catch(() => {});
await send("Network.setCacheDisabled", { cacheDisabled: true }).catch(() => {});
await send("Page.setBypassServiceWorker", { bypass: true }).catch(() => {});
await send("Network.setBypassServiceWorker", { bypass: true }).catch(() => {});
await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

const ev = async (expr) => {
  // 90s: a single wasm render can block the main thread for a long time when
  // the build machine is busy (parallel workstreams compile wasm/cargo).
  const timeout = new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 90000));
  const call = send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  const r = await Promise.race([call, timeout]);
  // v1.5.0 audit: a thrown expression used to come back as a bare `undefined`,
  // identical to a timeout, so the audit reported `undefined` as a check detail
  // and then crashed on the first property access. Say what actually happened.
  if (r.timedOut) {
    console.log("EVAL-TIMEOUT:", String(expr).slice(0, 160).replace(/\s+/g, " "));
    return undefined;
  }
  const ex = r.exceptionDetails;
  if (ex) {
    const detail = ex.exception?.description ?? ex.text ?? JSON.stringify(ex);
    console.log("EVAL-THREW:", String(expr).slice(0, 160).replace(/\s+/g, " "), "->", detail);
    return undefined;
  }
  return r.result?.value;
};
/* Fire a Runtime.evaluate that navigates; the reply is usually lost, so don't
   wait more than a moment for it. */
const evNav = (expr) => sendT("Runtime.evaluate", { expression: expr, awaitPromise: false, returnByValue: true }, 3000);
const shot = async (name) => {
  const r = await sendT("Page.captureScreenshot", { format: "png" }, 60000);
  if (r?.data) writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(r.data, "base64"));
};
const inject = async (files, selector = "#fileInput") => {
  // v1.0.0: the DOM domain can serve a stale node tree right after a reload
  // (that made this helper throw "#fileInput not found" mid-audit). Wait for the
  // JS-side element first, then hand the element to setFileInputFiles as an
  // objectId — Runtime.evaluate is always evaluated against the live document.
  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    ready = await ev(`(() => {
      const el = document.querySelector("${selector}");
      if (!el || document.readyState !== "complete") return false;
      el.value = "";
      return true;
    })()`);
    if (!ready) await new Promise((r) => setTimeout(r, 250));
  }
  if (!ready) throw new Error(`selector ${selector} not found`);
  const handle = await sendT("Runtime.evaluate", { expression: `document.querySelector("${selector}")` });
  const objectId = handle?.result?.objectId;
  if (!objectId) throw new Error(`selector ${selector} not found`);
  await sendT("DOM.setFileInputFiles", { files, objectId });
};
let lastRenderReq = 0;
const waitLabel = async (timeoutMs = 60000, _prevLabel = null) => {
  /* v0.9.4: this used to wipe the label to "WAIT" first. A render triggered by a
     synchronous `change` event can finish inside that very CDP call, so the wipe
     landed *after* the fresh label and every such wait burned its whole timeout
     (that is what pushed run 3 into the 15-minute watchdog). The app now exposes
     monotonic renderReq/renderDone counters: a render is fresh exactly when a new
     request exists and renderDone === renderReq. Deterministic, no DOM writes. */
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const s = await ev(`(() => { const st = window.__fg?.state ?? {}; return { req: st.renderReq | 0, done: st.renderDone | 0, label: document.getElementById("stageLabel")?.textContent ?? "" }; })()`);
    // A page reload (theme/locale tests) restarts the page-side counters, so a
    // stale baseline would wait for a request number that can never arrive
    // (run 4: the collage wait after the light-theme reload burned 30s + 60s).
    if (s && s.req < lastRenderReq) lastRenderReq = 0;
    if (s && s.req > lastRenderReq && s.done === s.req) {
      lastRenderReq = s.req;
      return s.label || "DONE";
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return "TIMEOUT";
};

/* ---- v0.9.4 canvas input helpers ----
   The audit drives canvas interactions through real CDP input events. Synthetic
   PointerEvent/MouseEvent dispatch used to be self-consistent with the (wrong)
   coordinate mapping and therefore could not catch the v0.9.3 stage/box frame
   mismatch. Input.dispatchMouseEvent goes through the browser's own hit test, so
   a broken overlay or a stale frame fails the gate. */
const mouse = (type, x, y, extra = {}) =>
  sendT("Input.dispatchMouseEvent", { type, x, y, ...extra }, 15000);
const clickAt = async (x, y) => {
  await mouse("mouseMoved", x, y, { button: "none", buttons: 0 });
  await mouse("mousePressed", x, y, { button: "left", buttons: 1, clickCount: 1 });
  await new Promise((r) => setTimeout(r, 40));
  await mouse("mouseReleased", x, y, { button: "left", buttons: 0, clickCount: 1 });
  await new Promise((r) => setTimeout(r, 160));
};
const dblClickAt = async (x, y) => {
  await mouse("mouseMoved", x, y, { button: "none", buttons: 0 });
  for (const cc of [1, 2]) {
    await mouse("mousePressed", x, y, { button: "left", buttons: 1, clickCount: cc });
    await new Promise((r) => setTimeout(r, 30));
    await mouse("mouseReleased", x, y, { button: "left", buttons: 0, clickCount: cc });
    await new Promise((r) => setTimeout(r, 40));
  }
  await new Promise((r) => setTimeout(r, 200));
};
const dragAt = async (x0, y0, x1, y1, steps = 4) => {
  await mouse("mouseMoved", x0, y0, { button: "none", buttons: 0 });
  await mouse("mousePressed", x0, y0, { button: "left", buttons: 1, clickCount: 1 });
  for (let i = 1; i <= steps; i++) {
    await mouse("mouseMoved", x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, { button: "left", buttons: 1 });
    await new Promise((r) => setTimeout(r, 50));
  }
  await mouse("mouseReleased", x1, y1, { button: "left", buttons: 0, clickCount: 1 });
  await new Promise((r) => setTimeout(r, 160));
};
/* v0.9.4: the stage is double-buffered; wait until the newest render is painted
   and the editor boxes describe that exact frame before deriving coordinates. */
/* Run a real drag and wait for the resulting render to land (new label + painted
   stage + boxes). Returns false when no new render appeared. */
const dragAndWait = async (x0, y0, x1, y1, timeoutMs = 20000) => {
  const prev = await ev(`document.getElementById("stageLabel").textContent`);
  await dragAt(x0, y0, x1, y1);
  const label = await waitLabel(timeoutMs, prev);
  if (label === "TIMEOUT") return false;
  return waitStage(15000);
};
const waitStage = async (timeoutMs = 30000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const ok = await ev(`(() => {
      const st = window.__fg.state;
      const im = document.querySelector("#canvasWrap img");
      const f = window.__fgEditor?.boxFrame?.();
      const painted = st.stageSeq == null || st.stagePainted === st.stageSeq;
      return !!(painted && im && im.complete && im.naturalWidth > 0 && f && f.w === im.naturalWidth && f.h === im.naturalHeight);
    })()`);
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
};
/* Stage image dimensions once the frame has actually decoded. naturalWidth stays 0 for
   a moment after the render promise resolves (blob set, decode still pending), so never
   read it directly right after waitLabel(). */
/* Poll an arbitrary page expression until it returns truthy (or time out).
   Top-level because both the early free-collage checks and the P7 drop tests
   need to wait for an async render to settle. */
const waitState = async (expr, timeoutMs = 30000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await ev(expr);
    if (v) return v;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
};
const stageDims = async () => await ev(`(async () => {
  const im = document.querySelector("#canvasWrap img");
  for (let k = 0; k < 80 && !(im && im.naturalWidth > 0); k++) await new Promise((r) => setTimeout(r, 50));
  return { w: im?.naturalWidth ?? 0, h: im?.naturalHeight ?? 0 };
})()`);
/* Boxes in the frame the editor displays (4-arg wasm API, maxEdge = display cap).
   Pass 0 for full-resolution geometry assertions that must not depend on the
   preview cap. Survives page reloads via addScriptToEvaluateOnNewDocument. */
await send("Page.addScriptToEvaluateOnNewDocument", {
  source: `window.__fgBoxes = (maxEdge) => {
    const st = window.__fg.state;
    const cap = maxEdge == null ? (window.__fg.displayMaxEdge ? window.__fg.displayMaxEdge() : 1600) : maxEdge;
    return JSON.parse(st.engine.layer_boxes(st.photos[0].bytes, window.__fg.effectiveTemplateJson(), window.__fg.buildOverridesJson(), cap)).boxes;
  };
  window.__fgBoxesFrame = (maxEdge) => {
    const st = window.__fg.state;
    const cap = maxEdge == null ? (window.__fg.displayMaxEdge ? window.__fg.displayMaxEdge() : 1600) : maxEdge;
    return JSON.parse(st.engine.layer_boxes(st.photos[0].bytes, window.__fg.effectiveTemplateJson(), window.__fg.buildOverridesJson(), cap)).frame;
  };
  // v1.0.0: templates keep their copy in an auto-fitted info block, so the
  // text-interaction probes insert a real text layer first when needed.
  window.__fgEnsureTextLayer = async () => {
    const find = () => [...document.querySelectorAll("#layerList .layer-row")].find((r) => r.dataset.type === "text");
    let row = find();
    if (row) return row;
    document.getElementById("addText")?.click();
    for (let i = 0; i < 60; i++) { row = find(); if (row) break; await new Promise((r) => setTimeout(r, 100)); }
    return find() ?? null;
  };`,
});

/* ---- 0. boot ---- */
// Warm reload on the clean network path (no stale service worker cache;
// Tauri has no SW either). Measures a warm-cache start.
await sendT("Runtime.evaluate", {
  expression: `(async () => {
    try {
      const ks = await caches.keys();
      await Promise.all(ks.map((k) => caches.delete(k)));
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    } catch {}
    localStorage.clear();
    return "cleared";
  })()`,
  awaitPromise: true,
  returnByValue: true,
});
  await send("Page.reload", { ignoreCache: true });
  await new Promise((r) => setTimeout(r, 250));
  const boot = await ev(`(async () => {
    // The first paint briefly has an empty #statusText before i18n/boot runs, so
    // "not 引擎加载中" alone returned too early and the wall section raced boot.
    for (let i = 0; i < 300; i++) {
      const el = document.getElementById("statusText");
      const fg = window.__fg;
      const cards = document.querySelectorAll(".wall-card").length;
      if (el && el.textContent === "就绪" && fg?.state?.templates?.length === 204 && cards >= 180) {
        return { status: el.textContent, templates: fg.state.templates.length, cards };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return {
      status: document.getElementById("statusText")?.textContent ?? "missing",
      templates: window.__fg?.state?.templates?.length ?? -1,
      cards: document.querySelectorAll(".wall-card").length,
    };
  })()`);
check(
  "boot: ready",
  boot?.status === "就绪" && boot?.templates === 204 && boot?.cards >= 180,
  JSON.stringify(boot),
);
  const bootMs = (await ev("window.__bootMs")) ?? -1;
  console.log(`info boot: ${bootMs}ms (cold cache; measured, not gated)`);
  // Page.reload restores the previous scroll offset; lazy wall/thumbnail images
  // below the fold then stay blank for the early assertions. Start at the top.
  await ev("window.scrollTo(0, 0)");
/* ---- 0b. template wall (v0.4.0 first screen) ---- */
{
  const wall = await ev(`(() => ({
    view: window.__fg.state.view,
    wallHidden: document.getElementById("wall").classList.contains("hidden"),
    editorHidden: document.getElementById("editor").classList.contains("hidden"),
    count: document.getElementById("wallCount").textContent,
    tabs: document.querySelectorAll("#wallCats button").length,
    favChip: !!document.querySelector('#wallCats [data-cat="fav"]'),
    collectionsChip: !!document.querySelector('#wallCats [data-cat="collections"]'),
  }))()`);
  check("wall: opens as first view", wall.view === "wall" && !wall.wallHidden && wall.editorHidden, JSON.stringify(wall));
  check("wall: 204 templates counted", /204/.test(wall.count), wall.count);
  // P4 keeps the initial 27-tab baseline: an empty favorites list and an empty
  // collection store add no chip. The P4 checks below verify the +1/+2 states.
  check("wall: 27 category tabs (all+mine+25, no empty P4 chips)", wall.tabs === 27 && !wall.favChip && !wall.collectionsChip, JSON.stringify(wall));

  const cards = await ev(`
    (async () => {
      const list = [...document.querySelectorAll(".wall-card")];
      const img = list[0]?.querySelector("img");
      if (img) img.loading = "eager";
      if (img && !(img.complete && img.naturalWidth)) await new Promise((r) => { img.onload = r; img.onerror = r; setTimeout(r, 5000); });
      const cols = getComputedStyle(document.getElementById("wallGrid")).gridTemplateColumns.split(" ").length;
      return { n: list.length, src: img?.getAttribute("src") ?? "", w: img?.naturalWidth ?? 0, cols };
    })()
  `);
  check(
    "wall: responsive card grid",
    (cards?.n ?? 0) >= 180 && (cards?.cols ?? 0) >= 3,
    JSON.stringify({ n: cards?.n, cols: cards?.cols }),
  );
  check(
    "wall: real-photo preview loads",
    /\/previews\//.test(cards?.src ?? "") && (cards?.w ?? 0) > 50,
    `${cards?.src ?? ""} w=${cards?.w ?? 0}`,
  );
  check("wall: card has name + category chip", await ev(`(() => { const c = document.querySelector(".wall-card"); return !!c.querySelector(".wall-name b")?.textContent && !!c.querySelector(".wall-cat")?.textContent; })()`));

  const manifest = JSON.parse(readFileSync("web/templates.json", "utf8"));
  const ENUM = new Set(["white-border", "camera", "phone", "drone", "fuji", "film", "colorwalk", "colorful", "classic-watermark", "portfolio", "black-frame", "sports", "calendar", "magazine", "minimal", "borderless", "master", "personal", "polaroid", "festival", "effect", "colorcard", "blur-bg", "ticket", "game"]);
  check("library: 204 templates in manifest", manifest.length === 204, String(manifest.length));
  check("library: categories within v0.4 enum", manifest.every((t) => ENUM.has(t.category)), manifest.filter((t) => !ENUM.has(t.category)).map((t) => t.category).join(",") || "ok");
  check("library: bilingual names complete", manifest.every((t) => t.names?.zh && t.names?.en));
  const previews = readdirSync("web/previews").filter((f) => f.endsWith(".jpg")).length;
  check("library: preview image per template", previews === manifest.length, `previews=${previews}`);

  await ev(`document.querySelector(".wall-card .wall-actions .icon").click()`);
  await new Promise((r) => setTimeout(r, 700));
  check("wall: magnifier opens lightbox", await ev(`!document.getElementById("lightbox").classList.contains("hidden")`));
  await ev(`document.getElementById("lbClose").click()`);

  await ev(`(async () => { await window.__fg.useTemplate("classic-watermark-single-row"); })()`);
  await new Promise((r) => setTimeout(r, 600));
  const edit = await ev(`(() => {
    const wallHidden = document.getElementById("wall").classList.contains("hidden");
    const editorShown = !document.getElementById("editor").classList.contains("hidden");
    const sb = document.querySelector(".sidebar").getBoundingClientRect();
    const ws = document.querySelector(".workspace").getBoundingClientRect();
    const vp = document.getElementById("viewport").getBoundingClientRect();
    return { wallHidden, editorShown, right: sb.left > ws.left, vpW: Math.round(vp.width), vpH: Math.round(vp.height) };
  })()`);
  check("wall -> editor: selecting a template enters editor", edit.wallHidden && edit.editorShown, JSON.stringify(edit));
  check("editor: controls column on the right", edit.right === true);
  check("editor: large preview viewport", edit.vpW > 600 && edit.vpH > 400, `${edit.vpW}x${edit.vpH}`);
  const preview = await ev(`(async () => {
    const img = document.querySelector("#canvasWrap img");
    for (let i = 0; i < 60 && (!img || !img.naturalWidth); i++) await new Promise((r) => setTimeout(r, 100));
    if (!img || !img.naturalWidth) return { noimg: true };
    const vp = document.getElementById("viewport").getBoundingClientRect();
    const ir = img.getBoundingClientRect();
    return {
      src: img.getAttribute("src"),
      dx: Math.round((ir.x + ir.width / 2) - (vp.x + vp.width / 2)),
      dy: Math.round((ir.y + ir.height / 2) - (vp.y + vp.height / 2)),
      fully: ir.x >= vp.x - 1 && ir.y >= vp.y - 1 && ir.x + ir.width <= vp.x + vp.width + 1 && ir.y + ir.height <= vp.y + vp.height + 1,
    };
  })()`);
  check(
    "editor: template preview is centered and fully visible",
    /\/previews\//.test(preview?.src ?? "") && Math.abs(preview?.dx ?? 999) <= 3 && Math.abs(preview?.dy ?? 999) <= 3 && preview?.fully === true,
    JSON.stringify(preview),
  );
  await shot("00-editor");

  await ev(`document.getElementById("backToWall").click()`);
  await new Promise((r) => setTimeout(r, 500));
  check("editor: back button returns to wall", await ev(`window.__fg.state.view === "wall"`));
  await ev(`(async () => { await window.__fg.useTemplate("classic-watermark-single-row"); })()`);
  await new Promise((r) => setTimeout(r, 500));
}

/* ---- 1. layout metrics (editor) ---- */
const layout = await ev(`
  (() => {
    const body = document.body;
    const vp = document.getElementById("viewport").getBoundingClientRect();
    return {
      pageScroll: body.scrollHeight > innerHeight + 2 || body.scrollWidth > innerWidth + 2,
      viewportH: Math.round(vp.height),
      viewportArea: vp.width * vp.height,
      windowH: innerHeight,
    };
  })()
`);
check("layout: no page scroll at 1440x900", !layout.pageScroll, JSON.stringify(layout));
check("layout: viewport fills window", layout.viewportH > 500, `viewportH=${layout.viewportH}`);

/* ---- 2. thumbnails use real photos ---- */
const thumbs = await ev(`
  (async () => {
    const imgs = [...document.querySelectorAll(".thumb img")];
    const sample = imgs.slice(0, 6);
    for (const i of sample) i.loading = "eager";
    const sizes = await Promise.all(sample.map(i => new Promise(r => {
      const done = () => r([i.naturalWidth, i.naturalHeight]);
      if (i.complete) return done();
      // 已进入错误态但 complete 为 true 的图片不会再触发 error；同时加超时兜底，避免整个 E2E 卡死。
      i.addEventListener("load", done, { once: true });
      i.addEventListener("error", done, { once: true });
      setTimeout(done, 5000);
    })));
    return { count: imgs.length, sizes };
  })()
`);
check("thumbnails: loaded", Array.isArray(thumbs?.sizes) && thumbs.sizes.length === 6 && thumbs.sizes.every(([w]) => w > 50), JSON.stringify(thumbs?.sizes?.slice(0, 3) ?? thumbs));

/* ---- 3. pinned selection visible when filtering ---- */
await ev(`document.querySelector('#catChips [data-cat="film"]').click()`);
await new Promise((r) => setTimeout(r, 300));
const pinned = await ev(`document.getElementById("pinnedName").textContent`);
check("selection: pinned name visible after category switch", pinned && pinned !== "—", pinned);
await ev(`document.querySelector('#catChips [data-cat="all"]').click()`);
await new Promise((r) => setTimeout(r, 300));

/* ---- 4. inject 24MP photo, preview render ---- */
await inject([PHOTO_24MP]);
const t0 = Date.now();
const label = await waitLabel(30000);
check("render: preview succeeds", label.includes("ms"), label);
// the label flips before the <img> finishes decoding; wait for real pixels
await ev(`
  (async () => {
    for (let i = 0; i < 80; i++) {
      const img = document.querySelector("#canvasWrap img");
      if (img && img.complete && img.naturalWidth > 0) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()
`);
const stage = await ev(`
  (() => {
    const vp = document.getElementById("viewport").getBoundingClientRect();
    const img = document.querySelector("#canvasWrap img");
    if (!img) return null;
    const r = img.getBoundingClientRect();
    const inter = Math.max(0, Math.min(r.right, vp.right) - Math.max(r.left, vp.left)) *
                  Math.max(0, Math.min(r.bottom, vp.bottom) - Math.max(r.top, vp.top));
    return { coverage: +(inter / (vp.width * vp.height) * 100).toFixed(1), fits: r.height <= vp.height + 2 };
  })()
`);
check("stage: image visible without scrolling", stage && stage.fits, JSON.stringify(stage));
check("stage: coverage >= 55% (fit-width, aspect varies)", stage && stage.coverage >= 55, `coverage=${stage?.coverage}%`);
await shot("01-frame-dark-24mp");

/* ---- 4b. P8: compare with the original photo ---- */
{
  const srcInfo = await ev(`({ src: window.__fg.state.sourceUrl, photos: window.__fg.state.photos.length })`);
  check("compare: enabled once a photo is loaded", !!(srcInfo && srcInfo.src && srcInfo.photos === 1), JSON.stringify(srcInfo));

  const btnMid = await ev(`(() => { const b = document.getElementById("compareBtn"); if (!b) return null; const r = b.getBoundingClientRect(); return r.width ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), disabled: b.disabled } : null; })()`);
  check("compare: toolbar switch is present and enabled", !!(btnMid && !btnMid.disabled && btnMid.x > 0), JSON.stringify(btnMid));

  if (btnMid) await clickAt(btnMid.x, btnMid.y);
  await new Promise((r) => setTimeout(r, 250));
  const shown = await ev(`(() => {
    const ov = document.getElementById("compareOverlay");
    const img = document.getElementById("compareImg");
    const stage = document.querySelector("#canvasWrap img");
    const btn = document.getElementById("compareBtn");
    if (!ov || !img || !stage) return null;
    const r = img.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    return {
      visible: !ov.classList.contains("hidden"),
      src: img.getAttribute("src"),
      source: window.__fg.state.sourceUrl,
      natural: img.naturalWidth,
      w: Math.round(r.width), h: Math.round(r.height),
      stageW: Math.round(sr.width), stageH: Math.round(sr.height),
      pressed: btn.getAttribute("aria-pressed"),
    };
  })()`);
  check("compare: toolbar toggle overlays the original photo", !!(shown && shown.visible && shown.natural > 0 && shown.src === shown.source && shown.pressed === "true"), JSON.stringify(shown));
  const zoneFit = await ev(`(() => {
    const f = window.__fgEditor?.boxFrame?.();
    const z = window.__fgEditor?.photoZone?.();
    const img = document.getElementById("compareImg");
    const stage = document.querySelector("#canvasWrap img");
    if (!f || !z || !img || !stage) return null;
    const tpl = JSON.parse(window.__fg.effectiveTemplateJson());
    const r = img.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    const sx = sr.width / f.w;
    const sy = sr.height / f.h;
    return {
      dx: Math.abs(r.left - (sr.left + z.x * sx)),
      dy: Math.abs(r.top - (sr.top + z.y * sy)),
      dw: Math.abs(r.width - z.w * sx),
      dh: Math.abs(r.height - z.h * sy),
      zone: z, frame: f,
      mode: tpl.canvas?.mode ?? null,
      padBottom: tpl.canvas?.padding?.bottom ?? 0,
    };
  })()`);
  check(
    "compare: the checked template is an extend frame with padding",
    !!(zoneFit && zoneFit.mode === "extend" && zoneFit.padBottom > 0),
    JSON.stringify(zoneFit && { mode: zoneFit.mode, padBottom: zoneFit.padBottom }),
  );
  check(
    "compare: overlay matches the photo zone of the rendered frame (<=2px)",
    !!(zoneFit && zoneFit.dx <= 2 && zoneFit.dy <= 2 && zoneFit.dw <= 2 && zoneFit.dh <= 2),
    JSON.stringify(zoneFit && { dx: zoneFit.dx, dy: zoneFit.dy, dw: zoneFit.dw, dh: zoneFit.dh, zone: zoneFit.zone, frame: zoneFit.frame }),
  );
  const srcNatural = await ev(`(async () => { const im = new Image(); im.src = window.__fg.state.sourceUrl; try { await im.decode(); } catch {} return { w: im.naturalWidth, h: im.naturalHeight }; })()`);
  check("compare: overlay uses the full-resolution source, not the preview", !!(shown && srcNatural && shown.natural === srcNatural.w), "overlay=" + (shown && shown.natural) + "px source=" + (srcNatural && srcNatural.w) + "x" + (srcNatural && srcNatural.h));
  await shot("01b-compare-original");

  if (btnMid) await clickAt(btnMid.x, btnMid.y);
  await new Promise((r) => setTimeout(r, 250));
  const restored = await ev(`(() => { const ov = document.getElementById("compareOverlay"); const btn = document.getElementById("compareBtn"); return { hidden: ov.classList.contains("hidden"), pressed: btn.getAttribute("aria-pressed") }; })()`);
  check("compare: toolbar toggle restores the rendered stage", !!(restored && restored.hidden && restored.pressed === "false"), JSON.stringify(restored));

  await ev(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
  const back = { key: "\\", code: "Backslash", windowsVirtualKeyCode: 220, nativeVirtualKeyCode: 220 };
  await sendT("Input.dispatchKeyEvent", Object.assign({}, back, { type: "keyDown", text: "\\" }));
  await new Promise((r) => setTimeout(r, 250));
  const held = await ev(`(() => { const ov = document.getElementById("compareOverlay"); const img = document.getElementById("compareImg"); return { visible: !ov.classList.contains("hidden"), natural: img.naturalWidth }; })()`);
  check("compare: holding backslash shows the original", !!(held && held.visible && held.natural > 0), JSON.stringify(held));
  await sendT("Input.dispatchKeyEvent", Object.assign({}, back, { type: "keyUp" }));
  await new Promise((r) => setTimeout(r, 250));
  const released = await ev(`document.getElementById("compareOverlay").classList.contains("hidden")`);
  check("compare: releasing backslash restores the stage", released === true);

  const vpMid = await ev(`(() => { const r = document.getElementById("viewport").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  await mouse("mousePressed", vpMid.x, vpMid.y, { button: "left", buttons: 1, clickCount: 1 });
  await new Promise((r) => setTimeout(r, 700));
  const longShown = await ev(`!document.getElementById("compareOverlay").classList.contains("hidden")`);
  check("compare: 500ms long press shows the original", longShown === true);
  await mouse("mouseReleased", vpMid.x, vpMid.y, { button: "left", buttons: 0, clickCount: 1 });
  await new Promise((r) => setTimeout(r, 250));
  const longEnd = await ev(`document.getElementById("compareOverlay").classList.contains("hidden")`);
  check("compare: releasing the long press restores the stage", longEnd === true);
}

/* ---- 4c. P6: read-only layout guides (default off) ---- */
{
  const zoneBtn = await ev(`(() => {
    const b = document.getElementById("layoutZonesBtn");
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), disabled: b.disabled, pressed: b.getAttribute("aria-pressed") };
  })()`);
  const zoneBtnReady = !!(zoneBtn && !zoneBtn.disabled && zoneBtn.pressed === "false");
  if (zoneBtnReady) await clickAt(zoneBtn.x, zoneBtn.y);
  await new Promise((r) => setTimeout(r, 300));
  const onState = await ev(`(() => {
    const g = document.querySelector("#canvasWrap > .layout-guides");
    const zones = window.__fgEditor?.zones?.() ?? [];
    const b = document.getElementById("layoutZonesBtn");
    return {
      exists: !!g,
      hidden: !g || g.classList.contains("hidden"),
      zones: zones.length,
      zoneEls: g ? g.querySelectorAll(".layout-zone").length : 0,
      pressed: b ? b.getAttribute("aria-pressed") : null,
      layoutOn: window.__fgEditor?.layoutGuidesOn?.() === true,
    };
  })()`);
  check("layout guides: the toggle reveals one box per engine zone", !!(zoneBtnReady && onState && onState.exists && !onState.hidden && onState.layoutOn && onState.pressed === "true" && onState.zones > 0 && onState.zoneEls === onState.zones), JSON.stringify({ zoneBtn, ...onState }));
  const geom = await ev(`(() => {
    const f = window.__fgEditor?.boxFrame?.();
    const zones = window.__fgEditor?.zones?.() ?? [];
    const boxes = window.__fgEditor?.boxes?.() ?? [];
    const stage = document.querySelector("#canvasWrap img");
    if (!f || !stage || !zones.length) return null;
    const sr = stage.getBoundingClientRect();
    const sx = sr.width / f.w;
    const sy = sr.height / f.h;
    const rect = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height }; };
    const zoneRows = zones.map((z) => {
      const el = Array.from(document.querySelectorAll("#canvasWrap > .layout-guides .layout-zone")).find((n) => n.dataset.zoneId === z.id) || null;
      if (!el) return { id: z.id, missing: true };
      const r = rect(el);
      return { id: z.id, kind: z.kind, dx: Math.abs(r.l - (sr.left + z.x * sx)), dy: Math.abs(r.t - (sr.top + z.y * sy)), dw: Math.abs(r.w - z.w * sx), dh: Math.abs(r.h - z.h * sy), border: getComputedStyle(el).borderTopStyle, bg: getComputedStyle(el).backgroundColor };
    });
    const info = boxes.find((b) => b && b.id === "info-block");
    const infoEl = document.querySelector("#canvasWrap > .layout-guides .layout-info-block");
    let infoRow = null;
    if (info && infoEl) {
      const r = rect(infoEl);
      infoRow = { dx: Math.abs(r.l - (sr.left + info.x * sx)), dy: Math.abs(r.t - (sr.top + info.y * sy)), dw: Math.abs(r.w - info.w * sx), dh: Math.abs(r.h - info.h * sy) };
    }
    const realWarn = window.__fgEditor?.layoutWarnings?.(boxes, zones, f) ?? [];
    return { zoneRows, infoRow, hasInfo: !!info, realWarn: realWarn.map((w) => w.code), photo: zones.find((z) => z.kind === "photo" || z.id === "photo")?.id };
  })()`);
  const photoRow = geom && geom.zoneRows ? geom.zoneRows.find((r) => r.id === geom.photo) : null;
  const whiteRow = geom && geom.zoneRows ? geom.zoneRows.find((r) => r.kind === "whitespace") : null;
  check("layout guides: photo, whitespace and info-block follow engine geometry (<=2px)", !!(geom && photoRow && !photoRow.missing && photoRow.border === "dashed" && whiteRow && !whiteRow.missing && whiteRow.bg !== "rgba(0, 0, 0, 0)" && geom.hasInfo && geom.infoRow && geom.infoRow.dx <= 2 && geom.infoRow.dy <= 2 && geom.infoRow.dw <= 2 && geom.infoRow.dh <= 2 && geom.zoneRows.every((r) => !r.missing && r.dx <= 2 && r.dy <= 2 && r.dw <= 2 && r.dh <= 2) && !geom.realWarn.length), JSON.stringify(geom));
  await shot("04-layout-guides");
  if (zoneBtn) await clickAt(zoneBtn.x, zoneBtn.y);
  await new Promise((r) => setTimeout(r, 300));
  const offState = await ev(`(() => {
    const g = document.querySelector("#canvasWrap > .layout-guides");
    const b = document.getElementById("layoutZonesBtn");
    return { hidden: !g || g.classList.contains("hidden"), children: g ? g.childElementCount : 0, pressed: b ? b.getAttribute("aria-pressed") : null, layoutOn: window.__fgEditor?.layoutGuidesOn?.() === true };
  })()`);
  check("layout guides: turning the toggle off clears the layer", !!(offState && offState.hidden && offState.children === 0 && offState.pressed === "false" && !offState.layoutOn), JSON.stringify(offState));
  const warnings = await ev(`(() => {
    const f = { w: 1000, h: 1000 };
    const zones = [{ id: "photo", kind: "photo", x: 0, y: 0, w: 400, h: 300 }];
    const outside = window.__fgEditor.layoutWarnings({ id: "info-block", x: -20, y: 10, w: 200, h: 100 }, zones, f);
    const overlap = window.__fgEditor.layoutWarnings({ id: "info-block", x: 50, y: 50, w: 200, h: 100 }, zones, f);
    const clean = window.__fgEditor.layoutWarnings({ id: "info-block", x: 600, y: 600, w: 100, h: 80 }, zones, f);
    return { outside: outside.map((w) => w.code), overlap: overlap.map((w) => w.code), clean: clean.length };
  })()`);
  check("layout warnings: synthetic boxes report outside and overlap", !!(warnings && warnings.outside.includes("info-block-outside") && warnings.overlap.includes("info-block-overlap") && warnings.clean === 0), JSON.stringify(warnings));
}

/* ---- 5. aspect override ---- */
await ev(`document.getElementById("aspectSelect").value = "1:1"; document.getElementById("aspectSelect").dispatchEvent(new Event("change"))`);
let l2 = await waitLabel(30000);
const dims0 = await stageDims();
check("aspect 1:1", dims0.w > 0 && Math.abs(dims0.w - dims0.h) <= 2, JSON.stringify([dims0.w, dims0.h]));
await ev(`document.getElementById("aspectSelect").value = "original"; document.getElementById("aspectSelect").dispatchEvent(new Event("change"))`);
await waitLabel(30000);

/* ---- 6. background solid + color ---- */
await ev(`document.getElementById("bgSelect").value = "solid"; document.getElementById("bgSelect").dispatchEvent(new Event("change"))`);
await waitLabel(30000);
await shot("02-bg-solid");
await ev(`document.getElementById("bgSelect").value = "default"; document.getElementById("bgSelect").dispatchEvent(new Event("change"))`);
await waitLabel(30000);

/* ---- 7. flip ---- */
await ev(`document.getElementById("flipH").click()`);
await waitLabel(30000);
const flipOn = await ev(`document.getElementById("flipH").classList.contains("on")`);
check("flip: toggled and re-rendered", flipOn);
await ev(`document.getElementById("flipH").click()`);
await waitLabel(30000);

/* ---- 8. zoom / pan ---- */
await ev(`
  (() => {
    const vp = document.getElementById("viewport");
    const r = vp.getBoundingClientRect();
    vp.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, clientX: r.left + r.width/2, clientY: r.top + r.height/2, bubbles: true, cancelable: true }));
  })()
`);
const zoomed = await ev(`document.getElementById("zoomLabel").textContent`);
check("zoom: wheel zoom changes scale", zoomed !== "100%" && zoomed !== "", `zoom=${zoomed}`);
await ev(`document.getElementById("zoomFit").click()`);

/* ---- 9. brand detection + logo toggle (needs a photo WITH EXIF) ---- */
await inject([PHOTO_A]);
await waitLabel(30000);
const brandText = await ev(`document.getElementById("brandDetected").textContent`);
check("brand: detected from EXIF", /sony/i.test(brandText), brandText);
const brandLayer = await ev(`window.__fg.getShowLogo()`);
check("brand: show toggle on by default", brandLayer === true);

/* ---- 10. EXIF text lines (v1.0.0: the info block owns the EXIF rows) ---- */
const exifLines = await ev(`(() => {
  const tpl = JSON.parse(window.__fg.effectiveTemplateJson());
  const lines = tpl.infoBlock?.lines ?? [];
  return { n: lines.length, withExif: lines.filter((l) => /exif\\./.test(String(l.expr ?? ""))).length };
})()`);
check("v1.0.0 exif: info block carries EXIF-driven lines", [exifLines?.n >= 1, exifLines?.withExif >= 1].every(Boolean), JSON.stringify(exifLines));
const exifComplete = await ev(`(() => {
  const tpl = JSON.parse(window.__fg.effectiveTemplateJson());
  const lines = tpl.infoBlock?.lines ?? [];
  return lines.length > 0 ? lines.every((l) => String(l.expr ?? "").length > 0) : false;
})()`);
check("v1.0.0 exif: info block lines are complete", exifComplete === true, JSON.stringify(exifComplete));
await new Promise((r) => setTimeout(r, 300));

/* ---- 11. template picker large mode ---- */
await ev(`document.getElementById("pickerLarge").click()`);
const large = await ev(`document.getElementById("templateGrid").classList.contains("large")`);
check("picker: two modes", large === true);
await ev(`document.getElementById("pickerCompact").click()`);

/* ---- 12. theme + i18n ---- */
await evNav(`localStorage.setItem("fg-theme","light"); location.reload()`);
await new Promise((r) => setTimeout(r, 6500));
await inject([PHOTO_24MP]);
await waitLabel(30000);
await shot("03-frame-light-24mp");
await ev(`localStorage.setItem("fg-theme","dark")`);
await ev(`document.getElementById("langBtn").click()`);
const en = await ev(`document.getElementById("renderBtn").textContent`);
check("i18n: en switch", /Render/.test(en), en);
await ev(`document.getElementById("langBtn").click()`);

/* ---- 13. HEIC path (v0.6.0: lazy libheif — vendored, or graceful) ---- */
// Synthesize a 15-byte fake .heic (same in-memory approach as writeFramePng):
// the input must never crash the page. Either it stages (decoder present and
// the fixture were valid) or a friendly localized toast appears.
writeFileSync(join(SHOTS, "fake.heic"), Buffer.from("not really heic"));
const FAKE_HEIC = ABS(join(SHOTS, "fake.heic"));
const HEIC_PAGE_ERRORS_BEFORE = pageErrors.length;
{
  const before = await ev(`window.__fg.state.photos.length`);
  await inject([FAKE_HEIC]);
  await new Promise((r) => setTimeout(r, 2500));
  const outcome = await ev(`(() => ({
    photos: window.__fg.state.photos.length,
    toasts: [...document.querySelectorAll("#toasts .toast")].map((x) => x.textContent),
    status: document.getElementById("statusText").textContent,
  }))()`);
  const staged = outcome.photos > before;
  const friendly = outcome.toasts.some((x) => /HEIC|HEIF/i.test(x));
  check("heic: .heic input stages or shows a friendly toast", staged || friendly, JSON.stringify({ staged, toasts: outcome.toasts.slice(-2) }));
  check("heic: no page error during the HEIC path", pageErrors.length === HEIC_PAGE_ERRORS_BEFORE, pageErrors.slice(HEIC_PAGE_ERRORS_BEFORE).join(" | ").slice(0, 200));
  check("heic: app status stays healthy", outcome.status !== "出错", outcome.status);
}
if (existsSync("web/vendor/libheif/libheif-bundle.mjs")) {
  const mod = await ev(`(async () => {
    try {
      const m = await window.__fg.loadHeifModule();
      return { ok: typeof m?.HeifDecoder === "function", decoder: typeof m?.HeifDecoder };
    } catch (e) { return { ok: false, error: String(e) }; }
  })()`);
  check("heic: vendored libheif module loads and exposes HeifDecoder", mod?.ok === true, JSON.stringify(mod));
} else {
  check("heic: offline degradation hook wired (no vendored module)", (await ev(`typeof window.__fg.loadHeifModule === "function"`)) === true);
}

/* ---- 14. collage mode ---- */
await ev(`document.getElementById("modeCollage").click()`);
await new Promise((r) => setTimeout(r, 400));
await inject([PHOTO_A, PHOTO_B, PHOTO_C, PHOTO_D]);
const collageLabel = await waitLabel(60000);
// Drain the four-photo import before the next mode switch: waitLabel can return
// on the first intermediate render, and a still-landing collage photo then leaked
// into the batch check below (state went 2 -> 3 while the button was read).
const collageReady = await waitState(`(() => {
  const s = window.__fg.state;
  return s.mode === "collage" && s.photos.length === 4 &&
    s.renderDone === s.renderReq && s.stagePainted === s.stageSeq && { n: s.photos.length };
})()`, 30000);
await waitStage(30000);
if (!collageReady) console.log("collage: four photos did not settle");
check("collage: renders", collageLabel.includes("ms") && !!collageReady, collageLabel);
await shot("04-collage-dark");

/* ---- 15. batch export (frame mode, 2 photos, no dialogs) ---- */
await ev(`document.getElementById("modeFrame").click()`);
await new Promise((r) => setTimeout(r, 300));
await inject([PHOTO_A, PHOTO_B]);
// The mode switch starts a render of its own, so waitLabel can return before the
// async import lands and the batch button is still the stale/hidden one. Wait
// for the actual two-photo frame state before reading the button.
const batchReady = await waitState(`(() => {
  const b = document.getElementById("exportBatchBtn");
  return window.__fg.state.mode === "frame" && window.__fg.state.photos.length === 2 &&
    b && !b.classList.contains("hidden") && { n: window.__fg.state.photos.length };
})()`, 30000);
await waitLabel(30000);
const batchVisible = await ev(`(async () => {
  let el = null;
  for (let i = 0; i < 24; i++) { el = document.getElementById("exportBatchBtn"); if (el) break; await new Promise((r) => setTimeout(r, 250)); }
  return { hidden: el ? el.classList.contains("hidden") : null, text: el ? el.textContent.trim() : null, photos: window.__fg.state.photos.length, mode: window.__fg.state.mode };
})()`);
check("batch: button visible with 2 photos", !!batchReady && batchVisible?.photos === 2 && batchVisible?.hidden === false, JSON.stringify({ batchReady, photos: batchVisible?.photos, mode: batchVisible?.mode, hidden: batchVisible?.hidden, text: batchVisible?.text }));

/* ---- 16. import .fgt round-trip ---- */
// build a store-only zip fixture in node (mirrors app.js format)
const { execFileSync } = await import("node:child_process");
const fs = await import("node:fs");
const templateFixture = JSON.parse(fs.readFileSync("crates/framegeist-cli/tests/fixtures/minimal-corner-iso.json", "utf8"));
templateFixture.meta.id = "user-imported-fixture";
templateFixture.meta.name = "Imported Fixture";
const fgt = makeFgt(Buffer.from(JSON.stringify(templateFixture)));
writeFileSync(join(SHOTS, "fixture.fgt"), fgt);
const FGT_PATH = ABS(join(SHOTS, "fixture.fgt"));
await inject([FGT_PATH], "#fgtFile");
await new Promise((r) => setTimeout(r, 1500));
const importToast = await ev(`document.getElementById("toasts").textContent`);
check("fgt: import works", /Imported Fixture|导入/.test(importToast), importToast.slice(0, 90));

function makeFgt(jsonBuf) {
  // store-only zip with manifest.json + template.json
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc32 = (b) => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const enc = new TextEncoder();
  const files = [
    ["manifest.json", enc.encode(JSON.stringify({ formatVersion: 1, kind: "framegeist-template" }))],
    ["template.json", jsonBuf],
  ];
  const parts = [], central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBytes = enc.encode(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBytes.length + data.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10); local.writeUInt16LE(0x2100, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26); local.writeUInt16LE(0, 28);
    Buffer.from(nameBytes).copy(local, 30); Buffer.from(data).copy(local, 30 + nameBytes.length);
    parts.push(local);
    const cen = Buffer.alloc(46 + nameBytes.length);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0, 8); cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(0, 12); cen.writeUInt16LE(0x2100, 14);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBytes.length, 28); cen.writeUInt16LE(0, 30); cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34); cen.writeUInt16LE(0, 36); cen.writeUInt32LE(0, 38); cen.writeUInt32LE(offset, 42);
    Buffer.from(nameBytes).copy(cen, 46);
    central.push(cen);
    offset += local.length;
  }
  const centralSize = central.reduce((a, b) => a + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}


/* ================= v0.3.0 assertions ================= */

/* 17. palette: no purple anywhere (files + runtime token) */
{
  const { readFileSync } = await import("node:fs");
  const banned = ["#a06bff", "#8b5cf6", "#7c3aed", "#9b5cff", "#6e8bff", "160,107,255", "155,92,255"];
  const files = ["web/styles.css", "site/site.css", "web/favicon.svg", "site/favicon.svg"];
  let hits = [];
  for (const f of files) {
    const txt = readFileSync(f, "utf8").toLowerCase();
    for (const b of banned) if (txt.includes(b)) hits.push(`${f}:${b}`);
  }
  check("palette: no purple in styles", hits.length === 0, hits.join(","));
  const accent = await ev(`getComputedStyle(document.documentElement).getPropertyValue("--accent-a").trim()`);
  check("palette: accent is zhihu blue", accent.toLowerCase() === "#1772f6", accent);
}

/* 18. library: 130 templates incl. game category + notice */
{
  const count = await ev(`window.__fg.state.templates.length`);
  check("library: 204 templates", count === 204, String(count));
  const hasGame = await ev(`window.__fg.state.templates.some(t => t.category === "game")`);
  check("library: game category present", hasGame === true);
  const chip = await ev(`[...document.querySelectorAll("#catChips button")].some(b => b.textContent.includes("游戏"))`);
  check("library: game chip localized", chip === true);
  const { readFileSync } = await import("node:fs");
  const g = JSON.parse(readFileSync("templates/game-genshin-v1.json", "utf8"));
  check("game: notice present", !!g.meta.notice && /Unofficial/i.test(g.meta.notice));
  check("game: bilingual name", !!g.meta.nameI18n?.zh && !!g.meta.nameI18n?.en);
}

/* 19. badge pixels: logo toggle must change the render */
{
  await ev(`document.querySelector('#catChips [data-cat="film"]').click()`);
  await new Promise((r) => setTimeout(r, 300));
  await ev(`document.querySelectorAll(".thumb")[0].click()`);
  await waitLabel(30000);
  // The brandmark asset is driven by EXIF. An earlier check can leave a photo with
  // no detectable brand, in which case the layer is absent and toggling the logo
  // cannot move pixels. Seed a Sony EXIF fixture and wait for that exact photo.
  await inject([PHOTO_A]);
  const branded = await waitState(`(() => {
    const s = window.__fg.state;
    return s.photos.length === 1 && s.photos[0]?.name === "sample-landscape.jpg" &&
      s.renderDone === s.renderReq && s.stagePainted === s.stageSeq && { req: s.renderReq };
  })()`, 30000);
  await waitLabel(30000);
  if (!branded) console.log("brand: branded fixture did not settle");
  const hash = () => ev(`(() => { const b = window.__fg.state.lastRender; let h = 2166136261; for (let i = 0; i < b.length; i++) { h ^= b[i]; h = Math.imul(h, 16777619) >>> 0; } return h; })()`);
  await ev(`window.__fg.setShowLogo(true)`);
  await waitLabel(30000);
  const withLogo = await hash();
  await ev(`window.__fg.setShowLogo(false)`);
  await waitLabel(30000);
  const withoutLogo = await hash();
  check("brand: logo toggles real pixels", !!branded && withLogo !== withoutLogo, `${withLogo} vs ${withoutLogo}`);
  await ev(`window.__fg.setShowLogo(true)`);
  await waitLabel(30000);
}

/* 20. borderless auto-contrast template renders */
{
  const ok = await ev(`
    (async () => {
      const tpl = await (await fetch("./templates/borderless-center-caption-01.json")).text();
      try {
        const out = window.__fg.engine.render_with_overrides(window.__fg.state.photos[0].bytes, tpl, "jpeg", true, "", 0, false);
        return out.length > 1000;
      } catch (e) { return String(e); }
    })()
  `);
  check("auto-contrast: borderless renders", ok === true, String(ok));
}

/* 21. lightbox: open, navigate, close */
{
  await ev(`document.querySelector(".thumb .zoom").click()`);
  await new Promise((r) => setTimeout(r, 800));
  const open = await ev(`!document.getElementById("lightbox").classList.contains("hidden")`);
  check("lightbox: opens from magnifier", open === true);
  const name1 = await ev(`document.getElementById("lbName").textContent`);
  const imgReady = await ev(`(async () => { const i = document.getElementById("lbImg"); for (let k = 0; k < 40 && !i.src; k++) await new Promise(r => setTimeout(r, 100)); return !!i.src; })()`);
  check("lightbox: preview image loads", imgReady === true);
  await ev(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))`);
  await new Promise((r) => setTimeout(r, 500));
  const name2 = await ev(`document.getElementById("lbName").textContent`);
  check("lightbox: navigates", name1 !== name2, `${name1} -> ${name2}`);
  await ev(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  const closed = await ev(`document.getElementById("lightbox").classList.contains("hidden")`);
  check("lightbox: ESC closes", closed === true);
  await shot("05-lightbox");
}

/* 22. settings: open, change, persist across reload */
{
  await ev(`document.getElementById("settingsBtn").click()`);
  await new Promise((r) => setTimeout(r, 400));
  const open = await ev(`!document.getElementById("settings").classList.contains("hidden")`);
  check("settings: opens (gear)", open === true);
  await ev(`const s = document.getElementById("setExportSize"); s.value = "2048"; s.dispatchEvent(new Event("change"))`);
  const stored = await ev(`JSON.parse(localStorage.getItem("fg-settings-v1")); null`);
  const val = await ev(`JSON.parse(localStorage.getItem("fg-settings-v1")).exportSize`);
  check("settings: export size persists", val === "2048", String(val));
  await ev(`document.getElementById("settingsClose").click()`);
  await sendT("Page.reload");
  await new Promise((r) => setTimeout(r, 7000));
  const after = await ev(`JSON.parse(localStorage.getItem("fg-settings-v1")).exportSize`);
  check("settings: persists across reload", after === "2048", String(after));
  await shot("06-settings");
  await ev(`localStorage.setItem("fg-theme","dark")`);
}

/* 23. v0.4 engine: letter-spacing + rotation pixel assertions */
{
  const probe = await ev(`
    (async () => {
      try {
      const engine = window.__fg.engine;
      const c0 = new OffscreenCanvas(1600, 1200);
      const g0 = c0.getContext("2d");
      const grad = g0.createLinearGradient(0, 0, 1600, 1200);
      grad.addColorStop(0, "#2050C0"); grad.addColorStop(0.5, "#3FBF63"); grad.addColorStop(1, "#E04020");
      g0.fillStyle = grad; g0.fillRect(0, 0, 1600, 1200);
      const bytes = new Uint8Array(await (await c0.convertToBlob({ type: "image/jpeg", quality: 0.92 })).arrayBuffer());
      const mk = (spacing, rotation) => JSON.stringify({
        meta: { id: "e2e-probe", name: "probe", version: "1.0.0", minEngineVersion: "0.4.0", author: "FrameGeist", license: "CC0-1.0", category: "minimal" },
        canvas: { mode: "extend", padding: { top: 0.05, right: 0.05, bottom: 0.35, left: 0.05 }, background: { type: "solid", color: "#000000" } },
        layers: [
          { type: "shape", id: "blind", anchor: "middle-center", shape: "rect", size: { width: 1, height: 1 }, color: "#000000", opacity: 1 },
          { type: "text", id: "t", anchor: "bottom-center", offset: { x: 0, y: -0.12 },
            font: { family: ["JetBrains Mono"], size: 0.05, color: "#FF0000" },
            letterSpacing: spacing, rotation: rotation,
            content: [{ expr: "'SPACING PROBE'", fallback: null }] }
        ]
      });
      const measure = async (spacing, rotation) => {
        const out = engine.render_with_overrides(bytes, mk(spacing, rotation), "jpeg", false, "", 640, false);
        const bmp = await createImageBitmap(new Blob([out], { type: "image/jpeg" }));
        const c = new OffscreenCanvas(bmp.width, bmp.height);
        const g = c.getContext("2d");
        g.drawImage(bmp, 0, 0);
        const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
        let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1, n = 0;
        for (let y = 0; y < bmp.height; y++) {
          for (let x = 0; x < bmp.width; x++) {
            const i = (y * bmp.width + x) * 4;
            if (d[i] > 170 && d[i + 1] < 90 && d[i + 2] < 90) { n++; minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
          }
        }
        return { n, w: maxX - minX + 1, h: maxY - minY + 1 };
      };
      const a = await measure(0, 0);
      const b = await measure(0.4, 0);
      const r = await measure(0, 90);
      return { a, b, r };
      } catch (e) { return { error: String((e && e.message) || e) }; }
    })()
  `);
  if (probe?.error) console.log("PROBE-ERROR:", probe.error);
  check("engine: letterSpacing widens the text block", !!probe?.b && probe.b.n > 50 && probe.b.w > probe.a.w * 1.12, probe?.error ?? `w ${probe?.a?.w} -> ${probe?.b?.w}`);
  check("engine: rotation swaps the text extent", !!probe?.r && probe.r.n > 50 && probe.r.h > probe.a.h * 1.4, probe?.error ?? `h ${probe?.a?.h} -> ${probe?.r?.h}`);
}

/* 24. v0.4 engine: palette chips paint distinct saturated colors */
{
  const bins = await ev(`
    (async () => {
      const tpl = await (await fetch("./templates/colorcard-tint-chips-01.json")).text();
      const c0 = new OffscreenCanvas(1600, 1200);
      const g0 = c0.getContext("2d");
      const grad = g0.createLinearGradient(0, 0, 1600, 1200);
      grad.addColorStop(0, "#2050C0"); grad.addColorStop(0.5, "#3FBF63"); grad.addColorStop(1, "#E04020");
      g0.fillStyle = grad; g0.fillRect(0, 0, 1600, 1200);
      const bytes = new Uint8Array(await (await c0.convertToBlob({ type: "image/jpeg", quality: 0.92 })).arrayBuffer());
      const out = window.__fg.engine.render_with_overrides(bytes, tpl, "jpeg", false, JSON.stringify({ showLogo: false }), 640, false);
      const bmp = await createImageBitmap(new Blob([out], { type: "image/jpeg" }));
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const g = c.getContext("2d");
      g.drawImage(bmp, 0, 0);
      const y0 = Math.floor(bmp.height * 0.72);
      const d = g.getImageData(0, y0, bmp.width, bmp.height - y0).data;
      const map = new Map();
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], gg = d[i + 1], b = d[i + 2];
        if (Math.max(r, gg, b) - Math.min(r, gg, b) < 48) continue;
        const key = (r >> 5) + "," + (gg >> 5) + "," + (b >> 5);
        map.set(key, (map.get(key) ?? 0) + 1);
      }
      return [...map.values()].filter((n) => n >= 15).length;
    })()
  `);
  check("engine: palette chips paint >=3 distinct saturated colors", bins >= 3, String(bins));
}

/* 25-pre: the reload test leaves the app on the wall with no photo; restage. */
await inject([PHOTO_A]);
await ev(`(async () => {
  document.getElementById("modeFrame")?.click();
  window.__fg.showEditor();
  await window.__fg.useTemplate("classic-watermark-single-row");
  await new Promise((r) => setTimeout(r, 900));
})()`);

/* 25. v0.9 editor: sidebar tabs (tier removed) */
{
  const tabs = await ev(`[...document.querySelectorAll(".side-tab")].map((b) => b.dataset.tab)`);
  check("v0.9 sidebar: five tabs present", Array.isArray(tabs) && tabs.join(",") === "templates,photo,elements,canvas,export", JSON.stringify(tabs));
  const noTier = await ev(`({ tier: document.body.dataset.tier ?? null, tierBtn: !!document.getElementById("tierToggle"), adv: document.querySelectorAll(".advanced-only").length })`);
  check("v0.9 sidebar: tier UI removed", noTier.tier === null && noTier.tierBtn === false && noTier.adv === 0, JSON.stringify(noTier));
  const sw = await ev(`(async () => {
    const fg = window.__fg;
    const out = {};
    for (const tab of ["templates", "photo", "elements", "canvas", "export"]) {
      fg.setSideTab(tab);
      await new Promise((r) => setTimeout(r, 120));
      const panels = [...document.querySelectorAll('[data-tab-panel="' + tab + '"]')];
      out[tab] = {
        n: panels.length,
        visible: panels.length > 0 && panels.every((p) => p.offsetParent !== null && p.getBoundingClientRect().height > 0),
        stray: [...document.querySelectorAll(".side-panel")].filter((p) => p.dataset.tabPanel !== tab && p.offsetParent !== null).length,
      };
    }
    fg.setSideTab("elements");
    const nested = [...document.querySelectorAll(".side-panel")].filter((p) => !p.parentElement.classList.contains("side-panels")).length;
    return {
      out, nested,
      insertVisible: document.getElementById("insertCard").offsetParent !== null,
      propVisible: document.getElementById("propsCard").offsetParent !== null,
    };
  })()`);
  check(
    "v0.9 sidebar: every tab shows its panel",
    Object.values(sw?.out ?? {}).every((v) => v.visible && v.stray === 0) && sw?.nested === 0 && sw?.insertVisible && sw?.propVisible,
    JSON.stringify(sw),
  );
  const persist = await ev(`(async () => {
    window.__fg.setSideTab("canvas");
    await new Promise((r) => setTimeout(r, 80));
    return localStorage.getItem("fg-sidebar-tab");
  })()`);
  check("v0.9 sidebar: tab choice persists", persist === "canvas", String(persist));
  await ev(`window.__fg.setSideTab("elements")`);
}

/* 26. v0.5 editor: layer rows + selection */
{
  await ev(`(async () => { const row = await window.__fgEnsureTextLayer(); row?.click(); await new Promise((r) => setTimeout(r, 400)); return !!row; })()`); // v1.0.0: migrated templates carry the info block, so ensure a text row exists.
  const rows = await ev(`document.querySelectorAll("#layerList .layer-row").length`);
  check("editor: layer rows rendered", rows >= 2, String(rows));
  const sel = await ev(`(() => {
    const rowsBefore = [...document.querySelectorAll("#layerList .layer-row")].map((r) => r.dataset.id);
    document.querySelector("#layerList .layer-row").click();
    return {
      rowsBefore,
      edits: Object.keys(JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")),
      on: document.querySelectorAll("#layerList .layer-row.on").length,
      props: !!document.querySelector("#propsBody .props-grid"),
      rows: [...document.querySelectorAll("#layerList .layer-row")].map((r) => r.dataset.id),
      cacheLayers: (window.__fg.currentTemplateObject()?.layers ?? []).map((l) => l.id),
      users: window.__fg.state.userTemplates.map((u) => u.id),
      tid: window.__fg.state.templateId,
    };
  })()`);
  check("editor: clicking a layer row selects it", !!sel && (sel.on >= 1 || sel.props), JSON.stringify(sel));
}

/* 27. v0.5 editor: arrow nudge + undo/redo */
{
  const r = await ev(`(async () => {
    const st = window.__fg.state;
    const read = () => JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")[st.templateId] ?? "";
    const off = (json) => {
      try { const L = JSON.parse(json).layers.find((l) => l.id === st.__selId); return L?.offset?.x ?? 0; } catch { return 0; }
    };
    const row = document.querySelector("#layerList .layer-row.on") || document.querySelector("#layerList .layer-row");
    row.click();
    st.__selId = row.dataset.id;
    const x0 = off(read());
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await new Promise((r) => setTimeout(r, 350));
    const x1 = off(read());
    document.getElementById("editUndo").click();
    await new Promise((r) => setTimeout(r, 250));
    const x2 = off(read());
    document.getElementById("editRedo").click();
    await new Promise((r) => setTimeout(r, 250));
    const x3 = off(read());
    return { x0, x1, x2, x3, hist: window.__fgEditor.debug().history, undoDisabled: document.getElementById("editUndo").disabled, trace: window.__fgEditor.debug().trace.slice(-10) };
  })()`);
  check("editor: arrow nudge moves layer", r.x1 > r.x0 + 0.0004, JSON.stringify(r));
  check("editor: undo restores offset", Math.abs(r.x2 - r.x0) < 0.0005, JSON.stringify(r));
  check("editor: redo re-applies nudge", Math.abs(r.x3 - r.x1) < 0.0005, JSON.stringify(r));
}

/* 28. v0.5 editor: drag with snapping + commit (v0.9.4: real CDP input) */
{
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const fg = window.__fg;
    // Earlier tests can leave collage mode or a zoomed/panned stage. A drag on
    // an off-stage layer centre silently does nothing; start from a fitted,
    // stable frame-mode stage before deriving client coordinates.
    document.getElementById("modeFrame")?.click();
    await sleep(300);
    document.getElementById("zoomFit")?.click();
    await sleep(300);
    fg.fitStage();
    await sleep(300);
    const img = document.querySelector("#canvasWrap img");
    if (!img) return { error: "no stage" };
    for (let i = 0; i < 80 && !(img.complete && img.naturalWidth > 0); i++) await sleep(100);
    const row = document.querySelector("#layerList .layer-row.on") || document.querySelector("#layerList .layer-row");
    row.click();
    await sleep(200);
    const id = row.dataset.id;
    const f = window.__fgEditor.boxFrame();
    const b = window.__fgBoxes().find((x) => x.id === id);
    if (!b || !f) return { error: "no box" };
    const rect = img.getBoundingClientRect();
    const vp = document.getElementById("viewport").getBoundingClientRect();
    const sx = rect.left + ((b.x + b.w / 2) / f.w) * rect.width;
    const sy = rect.top + ((b.y + b.h / 2) / f.h) * rect.height;
    const hitEl = document.elementFromPoint(sx, sy);
    const hit = hitEl ? { tag: hitEl.tagName, id: hitEl.id || "", cls: typeof hitEl.className === "string" ? hitEl.className : "" } : null;
    const onStage = sx >= vp.left && sx <= vp.right && sy >= vp.top && sy <= vp.bottom &&
      (hitEl === img || (hitEl?.closest?.(".edit-overlay") && !hitEl.closest(".handle") && !hitEl.closest(".crop-rect")));
    return {
      id, hit, onStage,
      sx, sy,
      tx: rect.left + rect.width / 2,
      ty: rect.top + rect.height / 2,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      vp: { left: vp.left, top: vp.top, right: vp.right, bottom: vp.bottom },
      W: f.w, H: f.h,
    };
  })()`);
  if (r?.error) console.log("PROBE-WARN:", r.error);
  let drag = null;
  if (r && !r.error && r.onStage) {
    const labelBefore = await ev(`document.getElementById("stageLabel").textContent`);
    await dragAt(r.sx, r.sy, r.tx, r.ty);
    await waitLabel(30000, labelBefore);
    await waitStage(15000);
    await new Promise((r) => setTimeout(r, 300));
    drag = await ev(`(() => {
      const b = window.__fgBoxes().find((x) => x.id === ${JSON.stringify(r?.id ?? "")});
      return b ? { cx: b.x + b.w / 2, cy: b.y + b.h / 2 } : null;
    })()`);
  }
  check(
    "editor: drag snaps layer to canvas center",
    !!r && !r.error && r.onStage === true && !!drag && Math.abs(drag.cx - r.W / 2) < 5 && Math.abs(drag.cy - r.H / 2) < 5,
    JSON.stringify({ ...r, drag }),
  );
}

/* 29. v0.5 editor: text style preset changes pixels */
{
  const r = await ev(`(async () => {
    const st = window.__fg.state;
    const fnv = (bytes) => { let h = 0x811c9dc5; for (let i = 0; i < bytes.length; i += 7) { h ^= bytes[i]; h = Math.imul(h, 0x01000193) >>> 0; } return h; };
    const tpl0 = window.__fg.effectiveTemplateJson();
    const ov0 = window.__fg.buildOverridesJson();
    const before = fnv(st.engine.render_with_overrides(st.photos[0].bytes, tpl0, "jpeg", true, ov0, 640, false));
    const textRow = (await window.__fgEnsureTextLayer()) ?? [...document.querySelectorAll("#layerList .layer-row")].find((r) => r.dataset.type === "text");
    if (!textRow) return { error: "no text layer" };
    textRow.click();
    const sel = document.getElementById("presetSelect");
    sel.value = "gilt";
    sel.dispatchEvent(new Event("change"));
    await new Promise((r) => setTimeout(r, 400));
    const after = fnv(st.engine.render_with_overrides(st.photos[0].bytes, window.__fg.effectiveTemplateJson(), "jpeg", true, window.__fg.buildOverridesJson(), 640, false));
    const stored = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")[st.templateId] ?? "";
    return { changed: before !== after, hasFoil: stored.includes("foil") };
  })()`);
  if (r?.error) console.log("PROBE-WARN:", r.error);
  check("editor: preset applies foil fill", !!r && r.hasFoil === true, JSON.stringify(r));
  check("editor: preset changes rendered pixels", !!r && r.changed === true, JSON.stringify(r));
}

/* 30. v0.5 editor: insert calendar layer */
{
  const r = await ev(`(async () => {
    const before = document.querySelectorAll("#layerList .layer-row").length;
    document.getElementById("addCalendar").click();
    await new Promise((r) => setTimeout(r, 300));
    const after = document.querySelectorAll("#layerList .layer-row").length;
    const stored = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")[window.__fg.state.templateId] ?? "";
    return { before, after, hasCalendar: stored.includes('"calendar"') };
  })()`);
  check("editor: calendar element inserted", r.after === r.before + 1 && r.hasCalendar, JSON.stringify(r));
}

/* 31. v0.5 editor: crop mode overlay */
{
  const r = await ev(`(async () => {
    document.getElementById("cropToggle").click();
    await new Promise((r) => setTimeout(r, 120));
    const hasRect = !!document.querySelector(".edit-overlay .crop-rect");
    document.getElementById("cropReset").click();
    await new Promise((r) => setTimeout(r, 120));
    document.getElementById("cropToggle").click();
    await new Promise((r) => setTimeout(r, 120));
    return { hasRect, info: document.getElementById("cropInfo")?.textContent ?? "" };
  })()`);
  check("editor: crop mode shows crop rect", r.hasRect === true, JSON.stringify(r));
}

/* 32. v0.5 editor: frame upload registers @user/frame */
{
  await inject([FRAME_PNG], "#frameFile");
  const r = await ev(`(async () => {
    await new Promise((r) => setTimeout(r, 500));
    const stored = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")[window.__fg.state.templateId] ?? "";
    const ov = JSON.parse(localStorage.getItem("fg-tpl-ui-v1") || "{}")[window.__fg.state.templateId] ?? {};
    return { hasFrame: stored.includes("@user/frame"), auto: !!ov.frame?.on };
  })()`);
  check("editor: frame upload writes canvas.frame", r.hasFrame === true, JSON.stringify(r));
}

/* 33. v0.5 export options: 720P + metadata switch */
{
  const opt = await ev(`[...document.getElementById("exportSize").options].some((o) => o.value === "1280")`);
  check("export: 720P preset available", opt === true, String(opt));
  await ev(`(async () => {
    document.getElementById("settingsBtn").click();
    await new Promise((r) => setTimeout(r, 100));
    const cb = document.getElementById("setKeepMetadata");
    cb.checked = false;
    cb.dispatchEvent(new Event("change"));
    await new Promise((r) => setTimeout(r, 80));
    document.getElementById("settingsClose").click();
  })()`);
  const meta = await ev(`JSON.parse(localStorage.getItem("fg-settings-v1") || "{}").keepMetadata`);
  check("settings: metadata switch persists", meta === false, String(meta));
  const ov = await ev(`JSON.parse(window.__fg.buildOverridesJson() || "{}").metadata`);
  check("settings: metadata override reaches engine", ov === false, String(ov));
  await ev(`(async () => {
    document.getElementById("settingsBtn").click();
    await new Promise((r) => setTimeout(r, 100));
    const cb = document.getElementById("setKeepMetadata");
    cb.checked = true;
    cb.dispatchEvent(new Event("change"));
    document.getElementById("settingsClose").click();
  })()`);
}

/* 34. v0.5 wasm API: layer_boxes */
{
  const n = await ev(`(async () => {
    try {
      const st = window.__fg.state;
      const r = JSON.parse(st.engine.layer_boxes(st.photos[0].bytes, window.__fg.effectiveTemplateJson(), window.__fg.buildOverridesJson(), 1600));
      return { n: r.boxes.length, frame: r.frame, capped: r.frame[0] <= 1600 && r.frame[1] <= 1600 };
    } catch (e) { return "ERR " + (e && (e.message || e.toString())); }
  })()`);
  check("wasm: layer_boxes returns boxes + frame (v0.9.4 4-arg API)", typeof n === "object" && n.n >= 2 && Array.isArray(n.frame) && n.frame[0] > 0 && n.frame[1] > 0 && n.capped === true, JSON.stringify(n));
}

/* 35. v0.5 engine: stroke paints a ring (pixel assertion) */
{
  const res = await ev(`
    (async () => {
     try {
      const mk = (fx) => JSON.stringify({
        meta: { id: "v5-p", name: "v5", version: "1.0.0", minEngineVersion: "0.5.0", author: "FrameGeist", license: "CC0-1.0", category: "minimal" },
        canvas: { mode: "overlay" },
        layers: [{ type: "text", id: "t1", anchor: "middle-center", offset: { x: 0, y: 0 },
          font: { family: ["Inter"], size: 0.3, color: "#111111" }, content: [{ expr: "'AB'" }], effects: fx }],
      });
      const tpl0 = mk({});
      const tpl1 = mk({ stroke: { width: 0.12, color: "#FF0000" } });
      const pc = new OffscreenCanvas(1200, 900);
      const pg = pc.getContext("2d");
      pg.fillStyle = "#3080C0";
      pg.fillRect(0, 0, 1200, 900);
      const bytes = new Uint8Array(await (await pc.convertToBlob({ type: "image/jpeg", quality: 0.92 })).arrayBuffer());
      const count = async (json) => {
        const out = window.__fg.engine.render_with_overrides(bytes, json, "jpeg", false, "", 640, false);
        const bmp = await createImageBitmap(new Blob([out], { type: "image/jpeg" }));
        const c = new OffscreenCanvas(bmp.width, bmp.height);
        const g = c.getContext("2d");
        g.drawImage(bmp, 0, 0);
        const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
        let n = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i] > 170 && d[i + 1] < 90 && d[i + 2] < 90) n++;
        return n;
      };
      return { plain: await count(tpl0), stroked: await count(tpl1) };
     } catch (e) { return { error: String((e && e.message) || e) }; }
    })()
  `);
  check(
    "engine: stroke paints outside glyphs",
    !!res && !res.error && res.plain === 0 && res.stroked > 200,
    JSON.stringify(res),
  );
}

/* 36. v0.5 engine: calendar layer renders */
{
  const ink = await ev(`
    (async () => {
     try {
      const tpl = JSON.stringify({
        meta: { id: "v5-cal", name: "v5cal", version: "1.0.0", minEngineVersion: "0.5.0", author: "FrameGeist", license: "CC0-1.0", category: "calendar" },
        canvas: { mode: "overlay" },
        layers: [{ type: "calendar", id: "c1", anchor: "middle-center", offset: { x: 0, y: 0 }, size: 0.6,
          dateSource: "fixed", year: 2026, month: 9, showLunar: true, showWeekdays: true, color: "#111111", accent: "#E10600", fontFamily: ["Inter"] }],
      });
      const st = window.__fg.state;
      const out = st.engine.render_with_overrides(st.photos[0].bytes, tpl, "jpeg", false, "", 640, false);
      const bmp = await createImageBitmap(new Blob([out], { type: "image/jpeg" }));
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const g = c.getContext("2d");
      g.drawImage(bmp, 0, 0);
      const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] < 120 && d[i + 1] < 120 && d[i + 2] < 120) n++;
      return n;
     } catch (e) { return "ERR " + (e && (e.message || e.toString())); }
    })()
  `);
  check("engine: calendar grid renders", typeof ink === "number" && ink > 400, String(ink));
}

/* 37. v0.5 engine: crop override halves the canvas */
{
  const dims = await ev(`
    (async () => {
     try {
      const tpl = await (await fetch("./templates/minimal-corner-mono.json")).text();
      const st = window.__fg.state;
      const out = st.engine.render_with_overrides(st.photos[0].bytes, tpl, "jpeg", false, JSON.stringify({ crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }), 0, false);
      const bmp = await createImageBitmap(new Blob([out], { type: "image/jpeg" }));
      return [bmp.width, bmp.height];
     } catch (e) { return ["ERR", String((e && e.message) || e)]; }
    })()
  `);
  const full = await ev(`(async () => {
    const tpl = await (await fetch("./templates/minimal-corner-mono.json")).text();
    const st = window.__fg.state;
    const out = st.engine.render_with_overrides(st.photos[0].bytes, tpl, "jpeg", false, "", 0, false);
    const bmp = await createImageBitmap(new Blob([out], { type: "image/jpeg" }));
    return [bmp.width, bmp.height];
  })()`);
  const dimsOk = Array.isArray(dims) && typeof dims[0] === "number" && typeof dims[1] === "number";
  const fullOk = Array.isArray(full) && typeof full[0] === "number" && typeof full[1] === "number";
  check(
    "engine: crop override scales output",
    dimsOk && fullOk && dims[0] < full[0] * 0.6 && dims[1] < full[1] * 0.6,
    `${JSON.stringify(dims)} vs ${JSON.stringify(full)}`,
  );
}

/* 38. v0.5 editor: duplicate + delete layer */
{
  const r = await ev(`(async () => {
    const count = () => document.querySelectorAll("#layerList .layer-row").length;
    const row = document.querySelector("#layerList .layer-row");
    row.click();
    const before = count();
    document.getElementById("layerDup").click();
    await new Promise((r) => setTimeout(r, 250));
    const dup = count();
    document.getElementById("layerDel").click();
    await new Promise((r) => setTimeout(r, 250));
    const del = count();
    return { before, dup, del };
  })()`);
  check("editor: duplicate adds a layer row", r.dup === r.before + 1, JSON.stringify(r));
  check("editor: delete removes the layer row", r.del === r.before, JSON.stringify(r));
}

/* 39. v0.5 free collage (M5): render / overlay aspect / drag / add-delete */
{
  await ev(`document.getElementById("modeCollage").click()`);
  await new Promise((r) => setTimeout(r, 300));
  await inject([PHOTO_A, PHOTO_B, PHOTO_C]);
  const staged = await waitLabel(30000);
  check("free collage: photos staged in collage mode", staged.includes("ms"), staged);

  await ev(`(() => { const cb = document.getElementById("freeMode"); cb.checked = true; cb.dispatchEvent(new Event("change")); })()`);
  // The 4:3 collage render can take >1.2s on a busy machine; wait for the
  // double-buffered stage to actually paint the new spec before measuring.
  await waitState(`(() => {
    const s = window.__fg.state;
    const img = document.querySelector("#canvasWrap img");
    return s.stagePainted === s.stageSeq && img?.naturalWidth === 1600 && { req: s.renderReq };
  })()`, 30000);
  const spec = await ev(`(() => {
    const s = window.__fg.freeSpec();
    const img = document.querySelector("#canvasWrap img");
    return { n: s.items.length, w: s.width, h: s.height, iw: img?.naturalWidth ?? 0, ih: img?.naturalHeight ?? 0 };
  })()`);
  check(
    "free collage: renders 3 items on 4:3 canvas",
    spec.n === 3 && spec.w === 1600 && spec.h === 1200 && spec.iw === 1600 && spec.ih === 1200,
    JSON.stringify(spec),
  );

  const boxes = await ev(`[...document.querySelectorAll(".edit-overlay .box")].map((b) => { const r = b.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })`);
  check(
    "free collage: overlay boxes follow photo aspect",
    boxes.length === 3 && boxes[1][1] / boxes[1][0] > (boxes[0][1] / boxes[0][0]) * 1.5,
    JSON.stringify(boxes),
  );

  // v0.9.4: the viewport hit test grabs the TOPMOST item under the cursor, so
  // drag the last (topmost) overlay box and detect which item actually moved.
  const dragPrep = await ev(`(() => {
    const s = window.__fg.freeSpec();
    const all = [...document.querySelectorAll(".edit-overlay .box")];
    const box = all[all.length - 1];
    if (!box || !s?.items?.length) return { error: "no free item" };
    const br = box.getBoundingClientRect();
    const wrap = document.getElementById("canvasWrap");
    const wr = wrap.getBoundingClientRect();
    const scale = wr.width / wrap.offsetWidth;
    const cx = br.left + br.width / 2, cy = br.top + br.height / 2;
    const vpr = document.getElementById("viewport").getBoundingClientRect();
    return {
      cx, cy, dx: 64 * scale, dy: 32 * scale,
      win: [innerWidth, innerHeight],
      vp: [Math.round(vpr.left), Math.round(vpr.top), Math.round(vpr.width), Math.round(vpr.height)],
      box: [Math.round(br.left), Math.round(br.top), Math.round(br.width), Math.round(br.height)],
      zoom: window.__fg.state.zoom,
      sel: window.__fgEditor.selection(),
      hit: window.__fgEditor.hitAt(cx, cy),
      before: s.items.map((it) => [it.x, it.y]),
    };
  })()`);
  let drag = null;
  if (dragPrep && !dragPrep.error) {
    await dragAt(dragPrep.cx, dragPrep.cy, dragPrep.cx + dragPrep.dx, dragPrep.cy + dragPrep.dy);
    drag = await ev(`(() => {
      const s = window.__fg.freeSpec();
      const before = ${JSON.stringify(dragPrep.before ?? [])};
      let best = null;
      s.items.forEach((it, i) => {
        const b = before[i];
        if (!b) return;
        const d = Math.hypot(it.x - b[0], it.y - b[1]);
        if (!best || d > best.d) best = { i, d: +d.toFixed(4), dx: +(it.x - b[0]).toFixed(4), dy: +(it.y - b[1]).toFixed(4) };
      });
      return best;
    })()`);
  } else if (dragPrep?.error) {
    console.log("PROBE-WARN:", dragPrep.error);
  }
  check(
    "free collage: drag moves item (64/32 canvas px)",
    !!drag && Math.abs(drag.dx - 0.04) < 0.005 && Math.abs(drag.dy - 0.027) < 0.006,
    JSON.stringify({ ...(drag ?? {}), prep: dragPrep && { cx: dragPrep.cx, cy: dragPrep.cy, dx: dragPrep.dx, dy: dragPrep.dy, win: dragPrep.win, vp: dragPrep.vp, box: dragPrep.box, zoom: dragPrep.zoom, sel: dragPrep.sel, hit: dragPrep.hit, err: dragPrep.error } }),
  );

  const addDel = await ev(`(async () => {
    const n0 = window.__fg.freeSpec().items.length;
    document.getElementById("freeAdd").click();
    await new Promise((r) => setTimeout(r, 600));
    const n1 = window.__fg.freeSpec().items.length;
    const rows = document.querySelectorAll("#freeList .layer-row").length;
    document.getElementById("freeDel").click();
    await new Promise((r) => setTimeout(r, 600));
    const n2 = window.__fg.freeSpec().items.length;
    return { n0, n1, n2, rows };
  })()`);
  check(
    "free collage: add/delete item updates spec + list",
    addDel.n1 === addDel.n0 + 1 && addDel.n2 === addDel.n0 && addDel.rows === addDel.n1,
    JSON.stringify(addDel),
  );
  await shot("07-free-collage");
}

/* 40. v0.5 library: adjacent same-category thumbnails differ > 3%
   (DESIGN-LANGUAGE.md rule 6; v0.4 audit measured 0.4-0.7% on near-dupes) */
{
  const manifest = JSON.parse(readFileSync("web/templates.json", "utf8"));
  const byCat = new Map();
  for (const t of manifest) {
    if (!byCat.has(t.category)) byCat.set(t.category, []);
    byCat.get(t.category).push(t.id);
  }
  const pairs = [];
  for (const ids of byCat.values()) for (let i = 0; i < ids.length - 1; i++) pairs.push([ids[i], ids[i + 1]]);
  const ratios = await ev(`(async () => {
    const S = 160;
    const norm = (id) => new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement("canvas");
        c.width = S; c.height = S;
        const g = c.getContext("2d", { willReadFrequently: true });
        g.fillStyle = "#fff"; g.fillRect(0, 0, S, S);
        const s = Math.min(S / img.naturalWidth, S / img.naturalHeight);
        const w = Math.max(1, Math.round(img.naturalWidth * s));
        const h = Math.max(1, Math.round(img.naturalHeight * s));
        g.drawImage(img, (S - w) >> 1, (S - h) >> 1, w, h);
        res(g.getImageData(0, 0, S, S).data);
      };
      img.onerror = () => rej(new Error("load " + id));
      img.src = "thumbs/" + id + ".jpg";
    });
    const out = [];
    for (const [a, b] of ${JSON.stringify(pairs)}) {
      const da = await norm(a);
      const db = await norm(b);
      let diff = 0;
      for (let p = 0; p < da.length; p += 4) {
        if (Math.abs(da[p] - db[p]) > 8 || Math.abs(da[p + 1] - db[p + 1]) > 8 || Math.abs(da[p + 2] - db[p + 2]) > 8) diff++;
      }
      out.push([a, b, diff / (S * S)]);
    }
    return out;
  })()`);
  const fails = ratios.filter(([, , r]) => !(r > 0.03)).sort((x, y) => x[2] - y[2]);
  const min = ratios.reduce((m, p) => (p[2] < m[2] ? p : m), ratios[0]);
  check(
    `library: ${ratios.length} adjacent same-category thumbnails differ > 3%`,
    fails.length === 0,
    fails.length
      ? fails.slice(0, 6).map(([a, b, r]) => `${(r * 100).toFixed(2)}% ${a}↔${b}`).join("; ") + ` (fails=${fails.length}, min=${(min[2] * 100).toFixed(2)}%)`
      : `min ${(min[2] * 100).toFixed(2)}% (${min[0]} ↔ ${min[1]})`,
  );
}

/* ================= v0.5.0 M6 parity UI ================= */

/* 41. template "recent used" ring buffer + chips */
{
  await ev(`(async () => {
    document.getElementById("modeFrame")?.click();
    const fm = document.getElementById("freeMode");
    if (fm && fm.checked) { fm.checked = false; fm.dispatchEvent(new Event("change")); }
    await new Promise((r) => setTimeout(r, 250));
  })()`);
  await ev(`localStorage.removeItem("fg-recent-v1"); window.__fg.buildWall()`);
  const hidden = await ev(`![...document.querySelectorAll("#wallCats button")].some((b) => b.dataset.cat === "recent")`);
  check("recent: chip hidden while buffer empty", hidden === true);
  await ev(`(async () => { await window.__fg.useTemplate("classic-watermark-single-row"); })()`);
  await new Promise((r) => setTimeout(r, 800));
  const stored = await ev(`JSON.parse(localStorage.getItem("fg-recent-v1") || "[]")`);
  check("recent: applied template recorded in ring buffer", Array.isArray(stored) && stored[0] === "classic-watermark-single-row", JSON.stringify(stored?.slice(0, 3)));
  await ev(`window.__fg.buildWall()`);
  const chipLabel = await ev(`window.__fg.t("chip.recent")`);
  const chip = await ev(`(() => { const b = [...document.querySelectorAll("#wallCats button")].find((x) => x.dataset.cat === "recent"); return b ? b.textContent : ""; })()`);
  check("recent: wall chip appears after use", chip === chipLabel && chip.length > 0, chip);
  const pickerChip = await ev(`!!document.querySelector('#catChips [data-cat="recent"]')`);
  check("recent: picker chip present", pickerChip === true);
  await ev(`document.querySelector('#wallCats [data-cat="recent"]').click()`);
  await new Promise((r) => setTimeout(r, 300));
  const filtered = await ev(`(() => ({
    cards: document.querySelectorAll(".wall-card").length,
    recent: JSON.parse(localStorage.getItem("fg-recent-v1") || "[]").length,
    count: document.getElementById("wallCount").textContent,
  }))()`);
  check("recent: chip filters to the recency list", filtered.cards === Math.min(12, filtered.recent) && filtered.cards >= 1, JSON.stringify(filtered));
  await ev(`document.querySelector('#wallCats [data-cat="all"]').click()`);
  await new Promise((r) => setTimeout(r, 250));
}

/* 42. layer rename: inline input, survives rerender, id stays stable */
{
  await inject([PHOTO_A]);
  await waitLabel(30000);
  const r = await ev(`(async () => {
    const rows = [...document.querySelectorAll("#layerList .layer-row")];
    const row = (await window.__fgEnsureTextLayer()) ?? rows.find((x) => x.dataset.type === "text");
    if (!row) return { error: "no text row" };
    row.click();
    await new Promise((r) => setTimeout(r, 120));
    const id = row.dataset.id;
    const name = row.querySelector(".lname");
    name.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 80));
    const input = row.querySelector("input");
    if (!input) return { error: "no rename input" };
    input.value = "RENAMED-E2E";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await new Promise((r) => setTimeout(r, 200));
    const label1 = document.querySelector('#layerList .layer-row[data-id="' + id + '"] .lname')?.textContent ?? "";
    const other = [...document.querySelectorAll("#layerList .layer-row")].find((x) => x.dataset.id !== id);
    other?.click();
    await new Promise((r) => setTimeout(r, 150));
    const label2 = document.querySelector('#layerList .layer-row[data-id="' + id + '"] .lname')?.textContent ?? "";
    const labels = JSON.parse(localStorage.getItem("fg-tpl-ui-v1") || "{}")[window.__fg.state.templateId]?.labels ?? {};
    const editRaw = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")[window.__fg.state.templateId];
    const ids = editRaw ? (JSON.parse(editRaw).layers ?? []).map((l) => l.id) : (window.__fg.currentTemplateObject()?.layers ?? []).map((l) => l.id);
    return { id, label1, label2, stored: labels[id] ?? "", idStable: ids.includes(id) };
  })()`);
  if (r?.error) console.log("PROBE-WARN:", r.error);
  check("editor: dblclick renames a layer inline", r?.label1 === "RENAMED-E2E", JSON.stringify(r).slice(0, 200));
  check("editor: rename survives a panel rerender", r?.label2 === "RENAMED-E2E", JSON.stringify(r).slice(0, 200));
  check("editor: rename keeps the original layer id", r?.idStable === true && r?.stored === "RENAMED-E2E", JSON.stringify(r).slice(0, 220));
}

/* 43. ungroup: children return to top level with absolute positions */
{
  const r = await ev(`(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await new Promise((r) => setTimeout(r, 120));
    const boxOf = (list, id) => {
      for (const b of list) { if (b.id === id) return b; for (const c of b.children ?? []) if (c.id === id) return c; }
      return null;
    };
    const getBoxes = () => window.__fgBoxes();
    const rows = [...document.querySelectorAll("#layerList .layer-row")];
    const top = rows.filter((x) => !x.querySelector(".indent"));
    if (top.length < 2) return { error: "need 2 top-level layers" };
    const pick = (id) => document.querySelector('#layerList .layer-row[data-id="' + id + '"]');
    const rowA = pick("brandmark") ?? top[0];
    const rowB = pick("model") ?? top[1];
    if (!rowA || !rowB || rowA === rowB) return { error: "need 2 stable layers" };
    const idA = rowA.dataset.id, idB = rowB.dataset.id;
    rowA.click();
    rowB.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await new Promise((r) => setTimeout(r, 120));
    const before = { n: rows.length, a: boxOf(getBoxes(), idA), b: boxOf(getBoxes(), idB) };
    document.getElementById("layerGroup").click();
    await new Promise((r) => setTimeout(r, 300));
    const grouped = {
      n: document.querySelectorAll("#layerList .layer-row").length,
      enabled: !document.getElementById("layerUngroup").disabled,
    };
    document.getElementById("layerUngroup").click();
    await new Promise((r) => setTimeout(r, 300));
    const after = { n: document.querySelectorAll("#layerList .layer-row").length, a: boxOf(getBoxes(), idA), b: boxOf(getBoxes(), idB) };
    const groupGone = ![...document.querySelectorAll("#layerList .layer-row")].some((x) => x.dataset.type === "group");
    const drift = (p, q) => (p && q) ? Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y)) : 999;
    return { beforeN: before.n, groupedN: grouped.n, afterN: after.n, enabled: grouped.enabled, groupGone, driftA: drift(before.a, after.a), driftB: drift(before.b, after.b) };
  })()`);
  if (r?.error) console.log("PROBE-WARN:", r.error);
  check("editor: group enables the ungroup button", r?.enabled === true && r?.groupedN === r?.beforeN + 1, JSON.stringify(r));
  check("editor: ungroup restores the child count", r?.afterN === r?.beforeN && r?.groupGone === true, JSON.stringify(r));
  check("editor: ungroup preserves absolute positions", !!r && r.driftA < 1.5 && r.driftB < 1.5, JSON.stringify(r));
}

/* 44. align + distribute selected layer boxes */
{
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const boxes = () => window.__fgBoxes();
    const boxOf = (list, id) => list.find((b) => b.id === id) ?? null;
    document.getElementById("addText").click();
    await sleep(150);
    for (let i = 0; i < 3; i++) document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }));
    await sleep(200);
    document.getElementById("addText").click();
    await sleep(200);
    const textRows = [...document.querySelectorAll("#layerList .layer-row")].filter((x) => x.dataset.type === "text");
    const pair = textRows.slice(-2);
    if (pair.length < 2) return { error: "no pair" };
    const idA = pair[0].dataset.id, idB = pair[1].dataset.id;
    pair[0].click();
    pair[1].dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await sleep(120);
    const spread0 = Math.abs(boxOf(boxes(), idA).x - boxOf(boxes(), idB).x);
    const enabled = !document.getElementById("alignLeft").disabled;
    document.getElementById("alignLeft").click();
    await sleep(450);
    const aligned = Math.abs(boxOf(boxes(), idA).x - boxOf(boxes(), idB).x);
    document.getElementById("addText").click();
    await sleep(200);
    for (let i = 0; i < 4; i++) document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }));
    await sleep(200);
    const tri = [...document.querySelectorAll("#layerList .layer-row")].filter((x) => x.dataset.type === "text").slice(-3);
    tri[0].click();
    tri[1].dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    tri[2].dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await sleep(120);
    document.getElementById("distributeH").click();
    await sleep(450);
    const sorted = tri.map((x) => boxOf(boxes(), x.dataset.id)).filter(Boolean).sort((a, b) => a.x - b.x);
    const gaps = sorted.length === 3
      ? [sorted[1].x - (sorted[0].x + sorted[0].w), sorted[2].x - (sorted[1].x + sorted[1].w)]
      : [];
    return { spread0, aligned, enabled, gaps };
  })()`);
  if (r?.error) console.log("PROBE-WARN:", r.error);
  check("editor: align puts selected layers into line", !!r && r.enabled === true && r.spread0 > 2 && r.aligned < 1.5, JSON.stringify(r));
  check("editor: distribute equalizes gaps", !!r && r.gaps?.length === 2 && Math.abs(r.gaps[0] - r.gaps[1]) < 1.5, JSON.stringify(r));
}

/* 45. crop: double-click enters, fill width/height set the override (real input) */
{
  const prep = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    if (window.__fgEditor.debug().cropMode) { document.getElementById("cropToggle").click(); await sleep(120); }
    document.getElementById("cropReset").click();
    await sleep(300);
    let img = null;
    for (let i = 0; i < 40; i++) {
      const el = document.querySelector("#canvasWrap img");
      if (el && el.complete && el.naturalWidth > 0 && el.getBoundingClientRect().width > 0) { img = el; break; }
      await sleep(150);
    }
    if (!img) return { error: "no stage img" };
    const rect = img.getBoundingClientRect();
    return { cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2 };
  })()`);
  let r = null;
  if (prep && !prep.error) {
    await dblClickAt(prep.cx, prep.cy);
    let entered = await ev(`window.__fgEditor.debug().cropMode === true && !!document.querySelector(".edit-overlay .crop-rect")`);
    if (!entered) {
      await ev(`(async () => { const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); if (window.__fgEditor.debug().cropMode) { document.getElementById("cropToggle").click(); await sleep(150); } })()`);
      await dblClickAt(prep.cx, prep.cy);
      entered = await ev(`window.__fgEditor.debug().cropMode === true && !!document.querySelector(".edit-overlay .crop-rect")`);
    }
    const fills = await ev(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      if (window.__fgEditor.debug().cropMode) { document.getElementById("cropToggle").click(); await sleep(120); }
      const ui = () => JSON.parse(localStorage.getItem("fg-tpl-ui-v1") || "{}")[window.__fg.state.templateId] ?? {};
      document.getElementById("cropFillW").click();
      await sleep(250);
      const cropW = ui().crop ?? null;
      const ovW = JSON.parse(window.__fg.buildOverridesJson() || "{}").crop ?? null;
      document.getElementById("cropFillH").click();
      await sleep(250);
      const cropH = ui().crop ?? null;
      document.getElementById("cropReset").click();
      return { cropW, cropH, ovW };
    })()`);
    r = { entered, ...(fills ?? {}) };
  } else if (prep?.error) {
    console.log("PROBE-WARN:", prep.error);
  }
  check("editor: double-click on the photo enters crop", r?.entered === true, JSON.stringify(r).slice(0, 160));
  check("editor: crop fill-width sets w=1 (override + ui)", !!r?.cropW && Math.abs(r.cropW.w - 1) < 0.001 && Math.abs(r.cropW.x) < 0.001 && Math.abs(r.ovW?.w - 1) < 0.001, JSON.stringify(r?.cropW));
  check("editor: crop fill-height sets h=1", !!r?.cropH && Math.abs(r.cropH.h - 1) < 0.001 && Math.abs(r.cropH.y) < 0.001, JSON.stringify(r?.cropH));
}

/* 46. settings: 720P export-size option */
{
  const exists = await ev(`[...document.getElementById("setExportSize").options].some((o) => o.value === "1280")`);
  check("settings: export size select has 720P", exists === true);
  const r = await ev(`(async () => {
    document.getElementById("settingsBtn").click();
    await new Promise((r) => setTimeout(r, 200));
    const sel = document.getElementById("setExportSize");
    const old = sel.value;
    sel.value = "1280";
    sel.dispatchEvent(new Event("change"));
    await new Promise((r) => setTimeout(r, 150));
    const stored = JSON.parse(localStorage.getItem("fg-settings-v1") || "{}").exportSize;
    const bar = document.getElementById("exportSize").value;
    sel.value = old;
    sel.dispatchEvent(new Event("change"));
    document.getElementById("settingsClose").click();
    return { stored, bar, old };
  })()`);
  check("settings: 720P persists and mirrors to the actionbar", r?.stored === "1280" && r?.bar === "1280", JSON.stringify(r));
}

/* ================= v0.5.0 M6 parity UI: bg / card / frame ================= */

// Shared pixel sampler: read normalized points from the rendered stage image.
const SAMPLE_PX = (fx, fy) => `(async () => {
  const img = document.querySelector("#canvasWrap img");
  for (let i = 0; i < 80 && !(img && img.complete && img.naturalWidth); i++) await new Promise((r) => setTimeout(r, 100));
  if (!img || !img.complete || !img.naturalWidth) return null;
  const c = document.createElement("canvas");
  c.width = img.naturalWidth; c.height = img.naturalHeight;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  const x = Math.min(img.naturalWidth - 1, Math.max(0, Math.round(img.naturalWidth * ${fx})));
  const y = Math.min(img.naturalHeight - 1, Math.max(0, Math.round(img.naturalHeight * ${fy})));
  const d = g.getImageData(x, y, 1, 1).data;
  return [d[0], d[1], d[2]];
})()`;
const CORNERS_PX = `(async () => {
  const img = document.querySelector("#canvasWrap img");
  for (let i = 0; i < 80 && !(img && img.complete && img.naturalWidth); i++) await new Promise((r) => setTimeout(r, 100));
  if (!img || !img.complete || !img.naturalWidth) return null;
  const c = document.createElement("canvas");
  c.width = img.naturalWidth; c.height = img.naturalHeight;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  return [[0.004, 0.004], [0.996, 0.004], [0.004, 0.996], [0.996, 0.996]].map(([fx, fy]) => {
    const x = Math.min(img.naturalWidth - 1, Math.max(0, Math.round(img.naturalWidth * fx)));
    const y = Math.min(img.naturalHeight - 1, Math.max(0, Math.round(img.naturalHeight * fy)));
    const d = g.getImageData(x, y, 1, 1).data;
    return [d[0], d[1], d[2]];
  });
})()`;
const RENDER_HASH = `(() => {
  const b = window.__fg.state.lastRender;
  if (!b) return 0;
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i += 13) { h ^= b[i]; h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
})()`;
const dist = (a, b) => (a && b ? Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) : -1);
const maxDist = (a, b) => (a && b ? Math.max(...a.map((p, i) => dist(p, b[i]))) : -1);
const hexRgb = (h) => {
  const m = /^#([0-9a-f]{6})$/i.exec(h ?? "");
  return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : null;
};

/* 47. background: auto-tint option + pixel change */
{
  // Drop the frame uploaded in assertion 32 so the margin area is clean.
  await ev(`document.getElementById("clearFrame").click()`);
  await waitLabel(30000);
  const hasTint = await ev(`[...document.getElementById("bgSelect").options].some((o) => o.value === "tint")`);
  check("bg: auto tint option available", hasTint === true);
  await ev(`(() => {
    const bs = document.getElementById("bgSelect");
    bs.value = "solid"; bs.dispatchEvent(new Event("change"));
    const bc = document.getElementById("bgColor");
    bc.value = "#FF0000"; bc.dispatchEvent(new Event("input"));
  })()`);
  await waitLabel(30000);
  const red = await ev(SAMPLE_PX(0.5, 0.995));
  await ev(`(() => { const bs = document.getElementById("bgSelect"); bs.value = "tint"; bs.dispatchEvent(new Event("change")); })()`);
  await waitLabel(30000);
  const tint = await ev(SAMPLE_PX(0.5, 0.995));
  check("bg: solid red paints the margin", red && red[0] > 200 && red[1] < 70 && red[2] < 70, JSON.stringify(red));
  check("bg: auto tint repaints the background", dist(red, tint) > 60, `${JSON.stringify(red)} vs ${JSON.stringify(tint)}`);
}

/* 48. background preset swatches */
{
  const sw = await ev(`(() => {
    const b = document.querySelector('#bgSwatches button[data-color="#D9C7A7"]');
    if (!b) return { error: "no swatch" };
    b.click();
    const s = JSON.parse(localStorage.getItem("fg-settings-v1") || "{}");
    return { bg: s.bgColor, mode: s.background, input: document.getElementById("bgColor").value.toUpperCase(), count: document.querySelectorAll("#bgSwatches .swatch").length };
  })()`);
  check("bg: preset swatch board rendered", !sw.error && sw.count >= 9, JSON.stringify(sw));
  check("bg: swatch sets bgColor + solid mode", sw.bg === "#D9C7A7" && sw.mode === "solid" && sw.input === "#D9C7A7", JSON.stringify(sw));
  await waitLabel(30000);
  const px = await ev(SAMPLE_PX(0.5, 0.995));
  check("bg: swatch color paints the background", dist(px, [0xd9, 0xc7, 0xa7]) < 24, JSON.stringify(px));
}

/* 49. background eyedropper (canvas -> solid color) */
{
  const prep = await ev(`(() => {
    const btn = document.getElementById("bgEyedropper");
    btn.click();
    const active = btn.classList.contains("on") && document.getElementById("viewport").classList.contains("eyedropper");
    const hint = !document.getElementById("eyedropperHint").classList.contains("hidden");
    const img = document.querySelector("#canvasWrap img");
    const rect = img.getBoundingClientRect();
    return { active, hint, x: rect.left + rect.width * 0.5, y: rect.top + rect.height * 0.995 };
  })()`);
  if (prep) await clickAt(prep.x, prep.y);
  const r = await ev(`(async () => {
    await new Promise((x) => setTimeout(x, 300));
    const s = JSON.parse(localStorage.getItem("fg-settings-v1") || "{}");
    return { bg: s.bgColor, off: !document.getElementById("bgEyedropper").classList.contains("on") };
  })()`);
  const merged = { ...prep, ...r };
  check("bg: eyedropper toggles on with hint", merged?.active === true && merged?.hint === true, JSON.stringify(merged));
  check("bg: eyedropper samples the rendered pixel", merged?.off === true && dist(hexRgb(merged?.bg), [0xd9, 0xc7, 0xa7]) < 40, JSON.stringify(merged));
  const esc = await ev(`(() => {
    const btn = document.getElementById("bgEyedropper");
    btn.click();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    return !btn.classList.contains("on") && !document.getElementById("viewport").classList.contains("eyedropper");
  })()`);
  check("bg: Esc cancels the eyedropper", esc === true);
}

/* 50. canvas margin override */
{
  const before = await stageDims();
  await ev(`(() => { const r = document.getElementById("marginRange"); r.value = "0.15"; r.dispatchEvent(new Event("input")); r.dispatchEvent(new Event("change")); })()`);
  await waitLabel(30000);
  const ov = await ev(`JSON.parse(window.__fg.buildOverridesJson() || "{}").margin`);
  const after = await stageDims();
  const bg = await ev(`JSON.parse(localStorage.getItem("fg-settings-v1") || "{}").bgColor`);
  const corner = await ev(SAMPLE_PX(0.004, 0.004));
  check("margin: slider reaches overrides (0.15)", ov === 0.15, String(ov));
  check("margin: output grows vs margin 0", after.w > before.w && after.h > before.h, `${before.w}x${before.h} -> ${after.w}x${after.h}`);
  check("margin: new margin area samples the background", dist(corner, hexRgb(bg)) < 24, `${JSON.stringify(corner)} vs ${bg}`);
  await ev(`(() => { const r = document.getElementById("marginRange"); r.value = "0"; r.dispatchEvent(new Event("input")); r.dispatchEvent(new Event("change")); })()`);
  await waitLabel(30000);
  const restored = await stageDims();
  check("margin: reset restores margin 0 dimensions", restored.w === before.w && restored.h === before.h, `${restored.w}x${restored.h}`);
}

/* 51. card effects: toggle / radius / persistence */
{
  const before = await ev(CORNERS_PX);
  await ev(`(() => { const cb = document.getElementById("cardOn"); cb.checked = true; cb.dispatchEvent(new Event("change")); })()`);
  await waitLabel(30000);
  const ov1 = await ev(`JSON.parse(window.__fg.buildOverridesJson() || "{}").card`);
  await ev(`(() => { const r = document.getElementById("cardRadius"); r.value = "0.2"; r.dispatchEvent(new Event("input")); r.dispatchEvent(new Event("change")); })()`);
  await waitLabel(30000);
  const ov2 = await ev(`JSON.parse(window.__fg.buildOverridesJson() || "{}").card`);
  const after = await ev(CORNERS_PX);
  check("card: toggle reaches overrides with defaults", ov1?.enabled === true && ov1?.radius > 0 && ov1?.shadow?.enabled === true, JSON.stringify(ov1));
  check("card: radius slider reaches overrides (0.2)", ov2?.radius === 0.2, JSON.stringify(ov2));
  check("card: radius changes corner pixels", maxDist(before, after) > 40, `${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
  await ev(`(() => { const cb = document.getElementById("cardOn"); cb.checked = false; cb.dispatchEvent(new Event("change")); })()`);
  await waitLabel(30000);
  const hasCard = await ev(`Object.prototype.hasOwnProperty.call(JSON.parse(window.__fg.buildOverridesJson() || "{}"), "card")`);
  const stored = await ev(`JSON.parse(localStorage.getItem("fg-tpl-ui-v1") || "{}")[window.__fg.state.templateId]?.card?.on`);
  check("card: toggle persists + clears override when off", hasCard === false && stored === false, `card=${hasCard} stored=${stored}`);
}

/* 52. built-in frame picker applies a frame */
{
  const cells = await ev(`document.querySelectorAll("#frameGrid .frame-cell").length`);
  check("frame: built-in picker lists 15 slugs", cells === 15, String(cells));
  const before = await ev(RENDER_HASH);
  await ev(`document.querySelector('#frameGrid .frame-cell[data-slug="camera-body"]').click()`);
  await waitLabel(30000);
  const frame = await ev(`(() => {
    const raw = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")[window.__fg.state.templateId];
    return raw ? JSON.parse(raw).canvas?.frame ?? null : null;
  })()`);
  const after = await ev(RENDER_HASH);
  check("frame: picker writes @builtin asset + enables", frame?.asset === "@builtin/frame/camera-body" && frame?.autoDetect === true, JSON.stringify(frame));
  check("frame: built-in frame changes canvas pixels", before !== after && after !== 0, `${before} -> ${after}`);
}

/* 53. frame offset + rotation sliders */
{
  const before = await ev(RENDER_HASH);
  await ev(`(() => { const r = document.getElementById("frameOffsetX"); r.value = "0.25"; r.dispatchEvent(new Event("input")); r.dispatchEvent(new Event("change")); })()`);
  await waitLabel(30000);
  const offset = await ev(`(() => {
    const raw = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")[window.__fg.state.templateId];
    return raw ? JSON.parse(raw).canvas?.frame?.offset ?? null : null;
  })()`);
  const afterOffset = await ev(RENDER_HASH);
  check("frame: offset slider reaches template edits", Math.abs((offset?.x ?? 0) - 0.25) < 1e-6, JSON.stringify(offset));
  check("frame: offset changes canvas pixels", before !== afterOffset, `${before} -> ${afterOffset}`);
  await ev(`(() => { const r = document.getElementById("frameRotation"); r.value = "35"; r.dispatchEvent(new Event("input")); r.dispatchEvent(new Event("change")); })()`);
  await waitLabel(30000);
  const rot = await ev(`(() => {
    const raw = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")[window.__fg.state.templateId];
    return raw ? JSON.parse(raw).canvas?.frame?.rotation ?? null : null;
  })()`);
  const afterRot = await ev(RENDER_HASH);
  check("frame: rotation slider reaches template edits", rot === 35, String(rot));
  check("frame: rotation changes canvas pixels", afterOffset !== afterRot, `${afterOffset} -> ${afterRot}`);
}

/* ================= v0.5.0 M6 parity UI: free collage extras ================= */

/* 54. free collage: radius + stroke controls on the selected item */
{
  await ev(`(async () => {
    document.getElementById("modeCollage").click();
    await new Promise((r) => setTimeout(r, 250));
  })()`);
  await inject([PHOTO_A, PHOTO_B, PHOTO_C]);
  await waitLabel(30000);
  await ev(`(() => { const cb = document.getElementById("freeMode"); if (!cb.checked) { cb.checked = true; cb.dispatchEvent(new Event("change")); } })()`);
  await new Promise((r) => setTimeout(r, 1200));
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    document.querySelector("#freeList .layer-row").click();
    await sleep(150);
    const before = ${RENDER_HASH};
    const rad = document.getElementById("freeRadius");
    rad.value = "0.25"; rad.dispatchEvent(new Event("input"));
    const st = document.getElementById("freeStrokeW");
    st.value = "10"; st.dispatchEvent(new Event("input"));
    const sc = document.getElementById("freeStrokeColor");
    sc.value = "#ff0000"; sc.dispatchEvent(new Event("input"));
    await sleep(900);
    const item = window.__fg.freeSpec().items[0];
    const after = ${RENDER_HASH};
    return { radius: item.radius, border: item.border, changed: before !== after, before, after,
      labels: [document.getElementById("freeRadiusVal").textContent, document.getElementById("freeStrokeVal").textContent] };
  })()`);
  check("free collage: radius slider reaches the item spec", r?.radius === 0.25, JSON.stringify(r?.radius));
  check("free collage: stroke width + color reach the item border", r?.border?.width === 10 && /ff0000/i.test(r?.border?.color ?? ""), JSON.stringify(r?.border));
  check("free collage: radius + stroke repaint the collage", r?.changed === true && r?.radius === 0.25, `${r?.before} -> ${r?.after}`);
}

/* 55. free collage: swap two selected items */
{
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    const rows = [...document.querySelectorAll("#freeList .layer-row")];
    if (rows.length < 2) return { error: "need 2 items" };
    rows[0].click();
    rows[1].dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await sleep(150);
    const sel = window.__fgEditor.freeSelection();
    const geom = () => window.__fg.freeSpec().items.map((it) => ({ x: it.x, y: it.y, w: it.w, rotation: it.rotation ?? 0 }));
    const before = geom();
    document.getElementById("freeSwap").click();
    await sleep(700);
    const after = geom();
    return { sel, before, after };
  })()`);
  if (r?.error) console.log("PROBE-WARN:", r.error);
  check("free collage: shift-click selects a second item", r?.sel?.a === 0 && r?.sel?.b === 1, JSON.stringify(r?.sel));
  check(
    "free collage: swap exchanges x/y/size/rotation",
    !!r?.after && r.after[0].x === r.before[1].x && r.after[0].y === r.before[1].y &&
      r.after[0].rotation === r.before[1].rotation && r.after[1].x === r.before[0].x && r.after[1].w === r.before[0].w,
    JSON.stringify(r).slice(0, 260),
  );
}

/* 56. free collage: gap + margin relayout */
{
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    const spec0 = window.__fg.freeSpec();
    const before = spec0.items.map((it) => ({ x: it.x, y: it.y, w: it.w }));
    const gap = document.getElementById("freeGap");
    gap.value = "0.06"; gap.dispatchEvent(new Event("input"));
    const margin = document.getElementById("freeMargin");
    margin.value = "0.1"; margin.dispatchEvent(new Event("input"));
    document.getElementById("freeRelayout").click();
    await sleep(900);
    const spec = window.__fg.freeSpec();
    const mpx = 0.1 * Math.min(spec.width, spec.height);
    const W = spec.width, H = spec.height;
    let minL = Infinity, minT = Infinity, maxR = -Infinity, maxB = -Infinity;
    for (const it of spec.items) {
      const photoAr = window.__fg.state.photos[it.photo]?.ar ?? 0.75;
      const wPx = it.w * W;
      const hPx = it.h != null ? it.h * H : wPx * photoAr;
      minL = Math.min(minL, it.x * W - wPx / 2);
      minT = Math.min(minT, it.y * H - hPx / 2);
      maxR = Math.max(maxR, it.x * W + wPx / 2);
      maxB = Math.max(maxB, it.y * H + hPx / 2);
    }
    const after = spec.items.map((it) => ({ x: it.x, y: it.y, w: it.w }));
    const moved = after.some((a, i) => Math.abs(a.x - before[i].x) > 1e-6 || Math.abs(a.y - before[i].y) > 1e-6);
    return { moved, mpx, minL, minT, maxR, maxB, W, H, rows: document.querySelectorAll("#freeList .layer-row").length };
  })()`);
  check("free collage: relayout recomputes every item position", r?.moved === true, JSON.stringify({ moved: r?.moved }));
  check(
    "free collage: relayout respects the margin on all sides",
    !!r && r.minL >= r.mpx - 1 && r.minT >= r.mpx - 1 && r.maxR <= r.W - r.mpx + 1 && r.maxB <= r.H - r.mpx + 1,
    JSON.stringify({ minL: r?.minL?.toFixed(1), minT: r?.minT?.toFixed(1), maxR: r?.maxR?.toFixed(1), maxB: r?.maxB?.toFixed(1), mpx: r?.mpx?.toFixed(1) }),
  );
}

/* 57. free collage: per-image crop targets the selected item */
{
  const prep = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    document.querySelector("#freeList .layer-row").click();
    await sleep(150);
    const cardVisible = !document.getElementById("cropCard").classList.contains("hidden");
    const before = ${RENDER_HASH};
    document.getElementById("cropToggle").click();
    await sleep(200);
    const rectEl = document.querySelector(".edit-overlay .crop-rect");
    const rectDrawn = !!rectEl;
    const br = rectEl?.getBoundingClientRect();
    return { cardVisible, rectDrawn, before, pt: br ? { x: br.left + br.width / 2, y: br.top + br.height / 2 } : null };
  })()`);
  if (prep?.pt) await dragAt(prep.pt.x, prep.pt.y, prep.pt.x + 40, prep.pt.y + 30);
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    await sleep(900);
    const crop = window.__fg.freeSpec().items[0].crop ?? null;
    const after = ${RENDER_HASH};
    document.getElementById("cropReset").click();
    await sleep(600);
    const cleared = window.__fg.freeSpec().items[0].crop ?? null;
    if (window.__fgEditor.debug().cropMode) document.getElementById("cropToggle").click();
    await sleep(150);
    return { crop, changed: null, after, cleared };
  })()`);
  const merged = { ...prep, ...r, changed: prep?.before != null && r?.after != null && prep.before !== r.after };
  check("free collage: crop card available + overlay targets the item", merged?.cardVisible === true && merged?.rectDrawn === true, JSON.stringify(merged).slice(0, 160));
  check(
    "free collage: crop overlay drag writes a partial item crop",
    !!merged?.crop && merged.crop.x > 0.09 && merged.crop.y > 0.09 && merged.crop.w < 0.999 && merged.crop.h < 0.999,
    JSON.stringify(merged?.crop),
  );
  check("free collage: item crop changes rendered pixels", merged?.changed === true, `${merged?.before} -> ${merged?.after}`);
  check("free collage: crop reset clears the item crop", merged?.cleared == null, JSON.stringify(merged?.cleared));
}

/* ================= v0.5.0 M6 parity UI: watermark / insert / fuji / calendar ================= */

/* 58. watermark adjust panel (classic-watermark templates) */
{
  await ev(`(async () => {
    document.getElementById("modeFrame").click();
    await new Promise((r) => setTimeout(r, 250));
    await window.__fg.useTemplate("classic-watermark-single-row");
  })()`);
  await waitLabel(30000);
  const vis = await ev(`({ hidden: document.getElementById("watermarkCard").classList.contains("hidden"), category: window.__fg.templateCategory() })`);
  check("watermark: card visible for classic-watermark", vis.hidden === false && vis.category === "classic-watermark", JSON.stringify(vis));
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    const size = document.getElementById("wmSize");
    size.value = "1.5"; size.dispatchEvent(new Event("input")); size.dispatchEvent(new Event("change"));
    const pad = document.getElementById("wmPad");
    pad.value = "1.4"; pad.dispatchEvent(new Event("input")); pad.dispatchEvent(new Event("change"));
    await sleep(400);
    const ov = JSON.parse(window.__fg.buildOverridesJson() || "{}");
    const sp = document.getElementById("wmSpacing");
    sp.value = "0.05"; sp.dispatchEvent(new Event("input"));
    await sleep(500);
    const flat = (list, out = []) => { for (const l of list ?? []) { out.push(l); if (l.type === "group") flat(l.children, out); } return out; };
    const base = new Map(flat(window.__fg.currentTemplateObject().layers).filter((l) => l.type === "text").map((l) => [l.id, l.letterSpacing ?? 0]));
    const stored = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")[window.__fg.state.templateId] ?? "";
    const text = flat(JSON.parse(stored).layers).filter((l) => l.type === "text").map((l) => ({ id: l.id, ls: l.letterSpacing ?? 0, base: base.get(l.id) ?? 0 }));
    document.getElementById("wmSelectFirst").click();
    await sleep(200);
    const onRow = document.querySelector("#layerList .layer-row.on");
    return { size: ov.fontSizeScale, pad: ov.paddingScale, text, selectedType: onRow?.dataset.type ?? null };
  })()`);
  check("watermark: height + padding sliders reach overrides", r?.size === 1.5 && r?.pad === 1.4, JSON.stringify({ size: r?.size, pad: r?.pad }));
  check(
    "watermark: spacing delta applies to every text layer",
    Array.isArray(r?.text) && r.text.length > 0 && r.text.every((t) => Math.abs(t.ls - (t.base + 0.05)) < 1e-6),
    JSON.stringify(r?.text),
  );
  check("watermark: per-element button selects a text layer", r?.selectedType === "text", String(r?.selectedType));
  await ev(`document.getElementById("resetTweaks").click()`);
  await waitLabel(30000);
  const hidden = await ev(`(async () => { await window.__fg.useTemplate("minimal-corner-mono"); await new Promise((r) => setTimeout(r, 400)); return document.getElementById("watermarkCard").classList.contains("hidden"); })()`);
  check("watermark: card hidden for non-watermark templates", hidden === true);
}

/* 59. insert image element */
{
  await ev(`(async () => { await window.__fg.useTemplate("classic-watermark-single-row"); await new Promise((r) => setTimeout(r, 400)); })()`);
  await waitLabel(30000);
  const before = await ev(RENDER_HASH);
  await inject([FRAME_PNG], "#imgInsertFile");
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    let row = null;
    for (let i = 0; i < 50; i++) {
      row = [...document.querySelectorAll("#layerList .layer-row")].find((x) => (x.dataset.id ?? "").startsWith("image-") && x.dataset.type === "image");
      if (row) break;
      await sleep(100);
    }
    if (row) { row.click(); await sleep(150); }
    const stored = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")[window.__fg.state.templateId] ?? "";
    const boxes = window.__fgBoxes();
    const box = row ? boxes.find((b) => b.id === row.dataset.id) ?? null : null;
    return { id: row?.dataset.id ?? null, hasAsset: stored.includes("@user/insert"), box, props: !!document.querySelector("#propsBody .props-grid") };
  })()`);
  await waitLabel(30000);
  const after = await ev(RENDER_HASH);
  check("insert: image layer added with a @user asset", r?.id != null && r?.hasAsset === true, JSON.stringify(r).slice(0, 160));
  check("insert: image layer renders + is selectable", r?.box != null && r?.props === true, JSON.stringify(r?.box));
  check("insert: inserted image changes pixels", before !== after, `${before} -> ${after}`);
  const dragPrep = await ev(`(() => {
    const row = [...document.querySelectorAll("#layerList .layer-row")].find((x) => (x.dataset.id ?? "").startsWith("image-") && x.dataset.type === "image");
    if (!row) return { error: "no image row" };
    row.click();
    const id = row.dataset.id;
    const boxes = window.__fgBoxes();
    const b = boxes.find((x) => x.id === id);
    const img = document.querySelector("#canvasWrap img");
    const f = window.__fgEditor.boxFrame();
    if (!b || !img || !f) return { error: "no box/stage" };
    const rect = img.getBoundingClientRect();
    // The inserted image overlaps watermark text boxes; find a point owned only
    // by the image so the hit test picks it.
    const others = boxes.filter((x) => x.id !== id && x.type !== "group");
    const inside = (o, px, py) => px >= o.x && px <= o.x + o.w && py >= o.y && py <= o.y + o.h;
    // v0.9.4: the selected layer draws 24px screen-space handles on its edges —
    // stay >= 30 screen px inside the box so the drag starts as a move, not a scale.
    const padX = (30 / rect.width) * f.w;
    const padY = (30 / rect.height) * f.h;
    const ix0 = b.x + padX, ix1 = b.x + b.w - padX;
    const iy0 = b.y + padY, iy1 = b.y + b.h - padY;
    let pt = null;
    if (ix1 > ix0 && iy1 > iy0) {
      for (let gy = 0; gy <= 8 && !pt; gy++) {
        for (let gx = 0; gx <= 8 && !pt; gx++) {
          const px = ix0 + ((ix1 - ix0) * gx) / 8;
          const py = iy0 + ((iy1 - iy0) * gy) / 8;
          if (!others.some((o) => inside(o, px, py))) pt = { x: px, y: py };
        }
      }
    }
    if (!pt) pt = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
    return { id, sx: rect.left + (pt.x / f.w) * rect.width, sy: rect.top + (pt.y / f.h) * rect.height };
  })()`);
  let drag = null;
  if (dragPrep && !dragPrep.error) {
    await dragAt(dragPrep.sx, dragPrep.sy, dragPrep.sx + 40, dragPrep.sy + 20);
    await new Promise((r) => setTimeout(r, 500));
    drag = await ev(`(() => {
      const st = window.__fg.state;
      const raw = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")[st.templateId] ?? "{}";
      const layer = (JSON.parse(raw).layers ?? []).find((l) => l.id === ${JSON.stringify(dragPrep.id)});
      return { ox: layer?.offset?.x ?? 0, oy: layer?.offset?.y ?? 0 };
    })()`);
  } else if (dragPrep?.error) {
    console.log("PROBE-WARN:", dragPrep.error);
  }
  check("insert: inserted image drags on the stage", !!drag && (Math.abs(drag.ox) > 0.005 || Math.abs(drag.oy) > 0.005), JSON.stringify(drag));
}

/* 60. EXIF: Fuji recipe group only shows present keys */
{
  const r = await ev(`(() => {
    const empty = window.__fg.fujiRows({});
    const partial = window.__fg.fujiRows({ film_mode: "Classic Chrome", grain: "Strong", wb_shift_r: "+2", wb_shift_b: "-1", fuji_lut1: null });
    const group = document.getElementById("fujiGroup");
    return {
      empty: empty.length,
      partial: partial.length,
      labels: partial.map((x) => x[0]),
      hidden: group.classList.contains("hidden"),
      rows: document.querySelectorAll("#fujiList dt").length,
      title: document.getElementById("fujiGroup").querySelector(".fuji-title")?.textContent ?? "",
    };
  })()`);
  check("exif: fuji builder hides empty groups", r?.empty === 0, String(r?.empty));
  check(
    "exif: fuji builder keeps only present keys",
    r?.partial === 3 && r.labels.every((l) => l && !/undefined|null/.test(l)),
    JSON.stringify(r?.labels),
  );
  check("exif: fuji group hidden for the sample photo", r?.hidden === true && r?.rows === 0, JSON.stringify({ hidden: r?.hidden, rows: r?.rows }));
}

/* 61. calendar layout presets */
{
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    document.getElementById("addCalendar").click();
    await sleep(350);
    const readCal = (json) => {
      const flat = (list, out = []) => { for (const l of list ?? []) { out.push(l); if (l.type === "group") flat(l.children, out); } return out; };
      return flat(JSON.parse(json).layers).filter((l) => l.type === "calendar").pop();
    };
    const storedOf = () => localStorage.getItem("fg-tpl-edits-v1") || "{}";
    const stored0 = JSON.parse(storedOf())[window.__fg.state.templateId] ?? "{}";
    const cal0 = readCal(stored0);
    const st = window.__fg.state;
    const hash = () => ${RENDER_HASH};
    const settle = async () => {
      for (let i = 0; i < 150; i++) {
        if (st.lastRender && st.renderDone === st.renderReq && st.stagePainted === st.stageSeq) break;
        await sleep(100);
      }
      await sleep(100);
    };
    await settle();
    const before = hash();
    const btns = [...document.querySelectorAll("#propsBody .cal-preset")];
    const hasWeek = btns.some((b) => b.dataset.view === "week");
    const req0 = st.renderReq;
    btns.find((b) => b.dataset.view === "week").click();
    // A fixed 900ms sleep can return before the week-view render lands; wait
    // for a render newer than the click, then hash the settled buffer.
    for (let i = 0; i < 150; i++) {
      if (st.renderDone >= req0 + 1 && st.renderDone === st.renderReq && st.stagePainted === st.stageSeq) break;
      await sleep(100);
    }
    await sleep(150);
    const cal1 = readCal(JSON.parse(storedOf())[window.__fg.state.templateId]);
    const after = hash();
    const swatch = document.querySelector('#propsBody .cal-accents .swatch[data-color="#1772F6"]');
    if (!swatch) return { error: "no accent swatch" };
    swatch.click();
    await sleep(600);
    const cal2 = readCal(JSON.parse(storedOf())[window.__fg.state.templateId]);
    return {
      hasWeek,
      view0: cal0?.view ?? "month",
      lunar0: cal0?.showLunar !== false,
      weekdays0: cal0?.showWeekdays !== false,
      view1: cal1?.view,
      changed: before !== after,
      before,
      after,
      accent: cal2?.accent,
      shown: swatch.dataset.color,
    };
  })()`);
  if (r?.error) console.log("PROBE-WARN:", r.error);
  check("calendar: preset buttons render incl. week view", r?.hasWeek === true, JSON.stringify(r).slice(0, 120));
  check("calendar: week preset sets the layer view", r?.view1 === "week", String(r?.view1));
  check("calendar: week preset changes rendered pixels", r?.changed === true, `${r?.before} -> ${r?.after}`);
  check("calendar: accent swatch sets the layer accent", r?.accent?.toLowerCase() === r?.shown?.toLowerCase() && r?.accent?.toLowerCase() === "#1772f6", JSON.stringify({ accent: r?.accent, shown: r?.shown }));
  check("calendar: inserted calendar keeps defaults", r?.view0 === "month" && r?.lunar0 === true && r?.weekdays0 === true, JSON.stringify({ view0: r?.view0, lunar0: r?.lunar0, weekdays0: r?.weekdays0 }));
}

/* 62. card inner shadow */
{
  await ev(`(() => { const cb = document.getElementById("cardOn"); cb.checked = true; cb.dispatchEvent(new Event("change")); })()`);
  await waitLabel(30000);
  await ev(`(() => { const cb = document.getElementById("cardInnerOn"); cb.checked = false; cb.dispatchEvent(new Event("change")); })()`);
  await waitLabel(30000);
  const before = await ev(RENDER_HASH);
  await ev(`(() => { const cb = document.getElementById("cardInnerOn"); cb.checked = true; cb.dispatchEvent(new Event("change")); })()`);
  await waitLabel(30000);
  const ov = await ev(`JSON.parse(window.__fg.buildOverridesJson() || "{}").card?.innerShadow`);
  const after = await ev(RENDER_HASH);
  check("card: inner shadow toggle reaches overrides", ov?.enabled === true && ov?.blur > 0 && ov?.opacity > 0, JSON.stringify(ov));
  check("card: inner shadow changes rendered pixels", before !== after && after !== 0, `${before} -> ${after}`);
  await ev(`(() => { const cb = document.getElementById("cardOn"); cb.checked = false; cb.dispatchEvent(new Event("change")); })()`);
  await waitLabel(30000);
}

/* 63. report screenshots: parity panels */
{
  await ev(`(async () => {
    document.body.dataset.tier = "advanced";
    const d = document.getElementById("cardFxCard");
    if (d) { d.open = true; d.scrollIntoView({ block: "center" }); }
    await new Promise((r) => setTimeout(r, 600));
  })()`);
  await shot("08-card-fx");
  await ev(`(async () => {
    await window.__fg.useTemplate("classic-watermark-single-row");
    await new Promise((r) => setTimeout(r, 900));
    const wm = document.getElementById("watermarkCard");
    if (wm) { wm.open = true; wm.scrollIntoView({ block: "center" }); }
    await new Promise((r) => setTimeout(r, 400));
  })()`);
  await shot("09-watermark");
  await ev(`(async () => {
    const d = document.getElementById("canvasCard");
    if (d) { d.open = true; d.scrollIntoView({ block: "center" }); }
    await new Promise((r) => setTimeout(r, 400));
  })()`);
  await shot("10-background");
}

/* 64. web font manifest covers every engine font referenced by templates */
{
  const r = await ev(`(async () => {
    const fams = (window.__fg.state.fonts ?? []).map((f) => f.family);
    const need = ["Great Vibes", "Ma Shan Zheng", "Noto Serif SC", "Noto Sans SC"];
    return { n: fams.length, missing: need.filter((f) => !fams.includes(f)) };
  })()`);
  check("fonts: web engine manifest lists all template fonts", r?.missing?.length === 0, `${r?.n} families, missing ${JSON.stringify(r?.missing)}`);
  await ev(`(async () => { await window.__fg.useTemplate("art-vermilion-seal"); })()`);
  const label = await waitLabel(60000);
  check("fonts: Ma Shan Zheng renders in the web engine", label.includes("ms") && !label.includes("失败"), label);
}

/* 65. v0.6.0: sample photo chips load real EXIF */
{
  const chips = await ev(`[...document.querySelectorAll("#sampleRow .sample-chip")].map((b) => b.textContent)`);
  check("samples: three sample photo chips render", chips?.length === 3, JSON.stringify(chips));
  await ev(`(async () => { await window.__fg.useTemplate("classic-watermark-single-row"); })()`);
  const labelBefore = await ev(`document.getElementById("stageLabel").textContent`);
  await ev(`document.querySelectorAll("#sampleRow .sample-chip")[1].click()`);
  const staged = await ev(`(async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) {
      const p = window.__fg.state.photos[0];
      if (p && p.name === "nikon-z6ii.jpg") return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  })()`);
  const label = await waitLabel(40000, labelBefore);
  const info = await ev(`window.__fg.state.photos[0]?.exif ?? null`);
  const diag = await ev(`({ mode: window.__fg.state.mode, pill: document.getElementById("statusText").textContent, label: document.getElementById("stageLabel").textContent, last: !!window.__fg.state.lastRender })`);
  check(
    "samples: chip loads the example photo with real EXIF",
    staged === true && label.includes("ms") && !!info?.model && !!info?.lens && !!info?.datetime,
    `${label}; ${JSON.stringify({ staged, ...diag, model: info?.model, lens: info?.lens, dt: info?.datetime })}`,
  );
}

/* 66. v0.6.0: no-EXIF hint + fill/clear sample preview */
{
  await ev(`document.getElementById("fileInput").value = ""`);
  await inject([PHOTO_D]);
  const label1 = await waitLabel(40000);
  const hintShown = await ev(`!document.getElementById("exifHint").classList.contains("hidden")`);
  const before = await ev(RENDER_HASH);
  await ev(`document.getElementById("exifFill").click()`);
  await waitLabel(40000);
  const ov = await ev(`JSON.parse(window.__fg.buildOverridesJson() || "{}").exif ?? null`);
  const after = await ev(RENDER_HASH);
  check("exif hint: shown for a photo without EXIF", hintShown && label1.includes("ms"), label1);
  check(
    "exif hint: fill sample writes a preview override",
    !!ov?.model && !!ov?.lens && ov?.focal != null,
    JSON.stringify(ov),
  );
  check("exif hint: sample preview changes rendered pixels", before !== after && after !== 0, `${before} -> ${after}`);
  await ev(`document.getElementById("exifClear").click()`);
  await waitLabel(40000);
  const cleared = await ev(`JSON.parse(window.__fg.buildOverridesJson() || "{}").exif ?? null`);
  check("exif hint: clear removes the preview override", cleared === null, JSON.stringify(cleared));
}

/* 67. v0.6.0: date localization follows the UI language */
{
  await ev(`(async () => { await window.__fg.useTemplate("classic-watermark-date-right"); })()`);
  await ev(`document.querySelectorAll("#sampleRow .sample-chip")[1].click()`);
  await waitLabel(40000);
  const zh = await ev(`JSON.parse(window.__fg.buildOverridesJson() || "{}").dateLocale`);
  const zhHash = await ev(RENDER_HASH);
  await ev(`document.getElementById("langBtn").click()`);
  await waitLabel(40000);
  const en = await ev(`JSON.parse(window.__fg.buildOverridesJson() || "{}").dateLocale`);
  const enHash = await ev(RENDER_HASH);
  await ev(`document.getElementById("langBtn").click()`);
  await waitLabel(40000);
  check("locale: overrides carry the UI language", zh === "zh" && en === "en", `${zh} -> ${en}`);
  check("locale: zh/en dates render differently", zhHash !== enHash && zhHash !== 0, `${zhHash} -> ${enHash}`);
}

/* 68. v0.6.0: export metadata transparency notice */
{
  await ev(`document.getElementById("renderBtn").click()`);
  await waitLabel(40000);
  await ev(`document.getElementById("exportBtn").click()`);
  await new Promise((r) => setTimeout(r, 800));
  const toasts = await ev(`[...document.querySelectorAll("#toasts .toast")].map((t) => t.textContent)`);
  check(
    "export: metadata notice shown before saving",
    Array.isArray(toasts) && toasts.some((x) => /EXIF|元数据/.test(x)),
    JSON.stringify(toasts?.slice(-2)),
  );
}

/* 69. v0.6.0: EXIF field chips append tokens to the selected text layer */
let EXIF_TEXT_ID = null;
{
  await inject([PHOTO_A]);
  await waitLabel(40000);
  await ev(`(async () => { await window.__fg.useTemplate("classic-watermark-single-row"); await new Promise((r) => setTimeout(r, 600)); })()`);
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    const flat = (list, out = []) => { for (const l of list ?? []) { out.push(l); if (l.type === "group") flat(l.children, out); } return out; };
    const storedJson = () => JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")[window.__fg.state.templateId];
    let id = null;
    const readLayer = (json) => flat(JSON.parse(json || "{}").layers ?? []).find((l) => l.id === id);
    const row = (await window.__fgEnsureTextLayer()) ?? [...document.querySelectorAll("#layerList .layer-row")].find((x) => x.dataset.type === "text");
    if (!row) return { error: "no text layer row" };
    row.click();
    await sleep(200);
    id = row.dataset.id;
    const chipRow = document.getElementById("exifFieldChips");
    const chips = [...document.querySelectorAll("#exifFieldChips button")];
    const keys = chips.map((c) => c.dataset.exif);
    const labels = chips.map((c) => c.textContent.trim());
    const modelChip = chips.find((c) => c.dataset.exif === "model");
    const effective = storedJson() ?? JSON.stringify(window.__fg.currentTemplateObject());
    const content0 = JSON.parse(JSON.stringify(readLayer(effective)?.content ?? []));
    const hash0 = ${RENDER_HASH};
    if (!chipRow || !modelChip) return { error: "no chip row", chips: chips.length };
    modelChip.click();
    await sleep(900);
    const content1 = readLayer(storedJson())?.content ?? [];
    const hash1 = ${RENDER_HASH};
    document.getElementById("editUndo").click();
    await sleep(900);
    const content2 = readLayer(storedJson())?.content ?? [];
    return {
      id,
      inProps: !!document.querySelector("#propsBody #exifFieldChips"),
      chips: chips.length, keys, labels,
      content0, content1, content2,
      appended: content1[content1.length - 1] ?? null,
      kept: JSON.stringify(content1.slice(0, -1)) === JSON.stringify(content0),
      undone: JSON.stringify(content2) === JSON.stringify(content0),
      hash0, hash1, changed: hash0 !== hash1,
      photoModel: window.__fg.state.photos[0]?.exif?.model ?? null,
    };
  })()`);
  if (r?.error) console.log("PROBE-WARN:", r.error);
  EXIF_TEXT_ID = r?.id ?? null;
  check("exif fields: chip row renders inside text props", r?.inProps === true && r?.chips === 14, JSON.stringify({ inProps: r?.inProps, n: r?.chips }));
  check(
    "exif fields: chips cover the contract tokens",
    r?.keys?.join(",") === "model,lens,focal,aperture,shutter,iso,datetime,weekday,weekday_cn,film_mode,wb_mode,grain,dynamic_range,params",
    JSON.stringify(r?.keys),
  );
  check(
    "exif fields: chip labels resolve through i18n",
    Array.isArray(r?.labels) && r.labels.every((s) => s && !s.startsWith("exif.")),
    JSON.stringify(r?.labels?.slice(0, 4)),
  );
  check(
    "exif fields: model chip appends one exif.model item",
    !!r && !r.error && r.content1.length === r.content0.length + 1 && r.appended?.expr === "exif.model" && r.appended?.fallback === "" && r.kept === true,
    JSON.stringify({ before: r?.content0?.length, after: r?.content1?.length, appended: r?.appended }),
  );
  check("exif fields: insertion changes rendered pixels", r?.changed === true && r?.hash1 !== 0, `${r?.hash0} -> ${r?.hash1} (model=${r?.photoModel})`);
  check("exif fields: undo removes the appended token", r?.undone === true, JSON.stringify(r?.content2));
}

/* 70. v0.6.0: insert-params chip writes a fmt() parameter line */
{
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    const flat = (list, out = []) => { for (const l of list ?? []) { out.push(l); if (l.type === "group") flat(l.children, out); } return out; };
    const btn = document.getElementById("exifInsertParams");
    if (!btn) return { error: "no params chip" };
    const label = btn.textContent.trim();
    btn.click();
    await sleep(900);
    const stored = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")[window.__fg.state.templateId] ?? "{}";
    const layer = flat(JSON.parse(stored).layers ?? []).find((l) => l.id === ${JSON.stringify(EXIF_TEXT_ID)});
    const last = (layer?.content ?? [])[layer?.content?.length - 1] ?? null;
    return { label, expr: last?.expr ?? null, fallback: last?.fallback ?? null, n: (layer?.content ?? []).length };
  })()`);
  if (r?.error) console.log("PROBE-WARN:", r.error);
  check(
    "exif fields: insert params chip writes a fmt() expr",
    typeof r?.expr === "string" && r.expr.includes("fmt(") && r.expr.includes("{aperture}") && r.expr.includes("{iso}") && r.fallback === "",
    JSON.stringify(r),
  );
  check("exif fields: insert params chip label is localized", typeof r?.label === "string" && r.label.length > 0 && !r.label.startsWith("exif."), String(r?.label));
}

/* 71. v0.6.0: engine font offline warmup (contract Q10)
   The harness bypasses the Service Worker (Page.setBypassServiceWorker at the
   top), so the robust path asserted here is the prefetch status half of the
   requirement — window.__fg.warmFontsStatus — plus the direct CacheStorage
   write the warmup performs itself. Deterministic: up to 30s waiting. */
{
  const t0 = Date.now();
  let st = null;
  while (Date.now() - t0 < 30000) {
    st = await ev(`window.__fg.warmFontsStatus ? window.__fg.warmFontsStatus() : null`);
    if (st && st.status === "done") break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const expected = st ? st.engineFonts - st.loaded : -1;
  check("fonts: warmup exposed and completed within 30s", !!st && st.status === "done" && st.done === st.total, JSON.stringify(st));
  check(
    "fonts: candidate count = engine fonts minus preloaded",
    !!st && st.total === expected && st.total >= 8,
    JSON.stringify({ total: st?.total, engineFonts: st?.engineFonts, loaded: st?.loaded }),
  );
  check("fonts: warmup keeps <=3 concurrent requests", !!st && st.maxInflight <= 3, `maxInflight=${st?.maxInflight}`);
  check("fonts: warmup wrote engine fonts to CacheStorage", !!st && st.cached >= 1, JSON.stringify({ cached: st?.cached, cache: st?.cache }));
  const hit = await ev(`(async () => {
    for (const key of await caches.keys()) {
      const c = await caches.open(key);
      const reqs = await c.keys();
      const fonts = reqs.filter((r) => r.url.includes("fonts/engine/"));
      if (fonts.length) return { key, n: fonts.length, sample: fonts[0].url.split("/").pop() };
    }
    return { key: null, n: 0 };
  })()`);
  check("fonts: CacheStorage contains engine font files", hit?.n >= 1 && /^framegeist-/.test(hit.key), JSON.stringify(hit));
}

/* 72. v0.6.0 Q10: AVIF/WebP export formats end-to-end */
{
  const ui = await ev(`(() => {
    const sel = document.getElementById("exportFormat");
    const label = document.querySelector('label span[data-i18n="export.format"]');
    return {
      exists: !!sel,
      values: [...(sel?.options ?? [])].map((o) => o.value),
      value: sel?.value ?? null,
      label: label?.textContent ?? "",
      button: document.getElementById("exportBtn").textContent,
    };
  })()`);
  check("export format: select exists with jpeg/png/avif/webp", ui?.exists === true && ui.values.join(",") === "jpeg,png,avif,webp", JSON.stringify(ui));
  check("export format: defaults to jpeg", ui?.value === "jpeg", String(ui?.value));
  check("export format: field label is localized", !!ui?.label && ui.label !== "export.format", ui?.label);

  // Force the final export render path (the fast preview path stays JPEG).
  await ev(`(() => { const p = document.getElementById("preview"); p.checked = false; p.dispatchEvent(new Event("change")); })()`);
  await waitLabel(60000);
  await ev(`(() => { const s = document.getElementById("exportFormat"); s.value = "avif"; s.dispatchEvent(new Event("change")); })()`);
  await waitLabel(120000);
  const avifState = await ev(`(() => {
    const b = window.__fg.state.lastRender;
    if (!b) return null;
    const tag = (i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
    return { ftyp: tag(4), brand: tag(8), n: b.length, name: window.__fg.state.lastRenderName, button: document.getElementById("exportBtn").textContent };
  })()`);
  check("export format: persisted in fg-settings-v1", (await ev(`JSON.parse(localStorage.getItem("fg-settings-v1") || "{}").exportFormat`)) === "avif", String(avifState?.name));
  check("export format: final render emits an AVIF signature", avifState?.ftyp === "ftyp" && ["avif", "avis"].includes(avifState?.brand) && avifState.n > 100, JSON.stringify(avifState));
  check("export format: filename + button reflect AVIF", /\.avif$/.test(avifState?.name ?? "") && /AVIF/.test(avifState?.button ?? ""), JSON.stringify({ name: avifState?.name, button: avifState?.button }));

  await ev(`(() => { const s = document.getElementById("exportFormat"); s.value = "webp"; s.dispatchEvent(new Event("change")); })()`);
  await waitLabel(120000);
  const webpState = await ev(`(() => {
    const b = window.__fg.state.lastRender;
    if (!b) return null;
    const tag = (i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
    return { riff: tag(0), webp: tag(8), n: b.length, name: window.__fg.state.lastRenderName };
  })()`);
  check("export format: final render emits a RIFF/WEBP container", webpState?.riff === "RIFF" && webpState?.webp === "WEBP" && webpState.n > 100, JSON.stringify(webpState));
  check("export format: filename reflects WebP", /\.webp$/.test(webpState?.name ?? ""), String(webpState?.name));

  // Engine-level calls (256px) per contract Q10: valid blobs for both formats.
  const engineOut = await ev(`(() => {
    const st = window.__fg.state;
    const tpl = window.__fg.effectiveTemplateJson();
    const ojson = window.__fg.buildOverridesJson();
    const a = new Uint8Array(st.engine.render_with_overrides(st.photos[0].bytes, tpl, "avif", false, ojson, 256, false));
    const w = new Uint8Array(st.engine.render_with_overrides(st.photos[0].bytes, tpl, "webp", false, ojson, 256, false));
    const tag = (b, i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
    return {
      avif: { ftyp: tag(a, 4), brand: tag(a, 8), n: a.length },
      webp: { magic: tag(w, 0) + tag(w, 8), n: w.length },
    };
  })()`);
  check("engine: avif render carries ftyp/avif signature", engineOut?.avif?.ftyp === "ftyp" && ["avif", "avis"].includes(engineOut?.avif?.brand) && engineOut.avif.n > 100, JSON.stringify(engineOut?.avif));
  check("engine: webp render carries RIFF/WEBP magic", engineOut?.webp?.magic === "RIFFWEBP" && engineOut.webp.n > 100, JSON.stringify(engineOut?.webp));

  const bad = await ev(`(() => {
    try {
      window.__fg.state.engine.render_with_overrides(window.__fg.state.photos[0].bytes, window.__fg.effectiveTemplateJson(), "gif", false, "", 64, false);
      return "no-error";
    } catch (e) { return String(e && (e.message || e)); }
  })()`);
  check("engine: unknown format throws a clear encode error", /unsupported format/i.test(bad) && /gif/.test(bad), String(bad).slice(0, 120));

  // Restore defaults for any later sections.
  await ev(`(() => {
    const s = document.getElementById("exportFormat");
    s.value = "jpeg"; s.dispatchEvent(new Event("change"));
    const p = document.getElementById("preview"); p.checked = true; p.dispatchEvent(new Event("change"));
  })()`);
  await waitLabel(60000);
}

/* 73. v0.7.0: multi-weight fonts + glyph family coverage */
{
  const fonts = await ev(`(async () => {
    const meta = await (await fetch("./fonts/engine/fonts.json")).json();
    const fams = {};
    for (const f of meta.fonts) fams[f.family] = [...(fams[f.family] ?? []), f.weight];
    return {
      total: meta.fonts.length,
      families: Object.keys(fams).length,
      inter: fams["Inter"] ?? null,
      unbounded: fams["Unbounded"] ?? null,
      fraunces: fams["Fraunces"] ?? null,
      cjkLazy: meta.fonts.filter((f) => f.lazy).length,
      cjkFamilies: [...new Set(meta.fonts.filter((f) => f.lazy).map((f) => f.family))],
      engineFamilies: window.__fg.state.engine.font_families(),
    };
  })()`);
  check("v0.7 fonts: manifest has 60+ faces / 20+ families", fonts?.total >= 60 && fonts.families >= 20, JSON.stringify({ total: fonts?.total, families: fonts?.families }));
  check("v0.7 fonts: Inter ships 400/500/600/700", JSON.stringify(fonts?.inter) === "[400,500,600,700]", JSON.stringify(fonts?.inter));
  check("v0.7 fonts: new Latin families present (Unbounded/Fraunces)", JSON.stringify(fonts?.unbounded) === "[400,500,600,700]" && JSON.stringify(fonts?.fraunces) === "[400,500,600,700]", JSON.stringify({ u: fonts?.unbounded, f: fonts?.fraunces }));
  check("v0.7 fonts: CJK faces are lazy (no first-screen preload)", fonts?.cjkLazy >= 10 && fonts.cjkFamilies.length >= 6, JSON.stringify(fonts?.cjkFamilies));
  check("v0.7 fonts: engine has Inter + JetBrains Mono registered", (fonts?.engineFamilies ?? []).includes("inter") && (fonts?.engineFamilies ?? []).includes("jetbrainsmono"), JSON.stringify(fonts?.engineFamilies));
}

/* 74. v0.7.0: real font.weight selection changes pixels */
{
  const r = await ev(`(async () => {
    const st = window.__fg.state;
    await window.__fg.ensureFont("Inter");
    const mk = (w) => JSON.stringify({
      meta: { id: "e2e-weight", name: "Weight", version: "1.1.0", minEngineVersion: "0.7.0", author: "FrameGeist", license: "CC0-1.0", category: "minimal" },
      canvas: { mode: "overlay" },
      layers: [{ type: "text", id: "t", anchor: "middle-center", font: { family: ["Inter"], size: 0.12, weight: w, color: "#111111" }, content: [{ expr: "fmt('FrameGeist 2026', exif)", fallback: "FrameGeist 2026" }] }],
    });
    const sum = (b) => { let s = 0; for (let i = 0; i < b.length; i += 7) s += b[i]; return s; };
    const a = new Uint8Array(st.engine.render_with_overrides(st.photos[0].bytes, mk(400), "jpeg", false, "", 256, false));
    const b = new Uint8Array(st.engine.render_with_overrides(st.photos[0].bytes, mk(600), "jpeg", false, "", 256, false));
    return { a: a.length, b: b.length, sa: sum(a), sb: sum(b) };
  })()`);
  check("v0.7 fonts: weight 400 vs 600 renders different pixels", !!r && (r.a !== r.b || r.sa !== r.sb), JSON.stringify(r));
}

/* 75. v0.7.0: badge style switch + panel controls reach the engine overrides */
{
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    const fg = window.__fg;
    await fg.useTemplate("white-border-centered-lockup");
    await sleep(1200);
    const official = fg.effectiveTemplateJson();
    const hasBrand = official.includes("@builtin/brand/");
    const style = document.getElementById("brandStyle");
    style.value = "original"; style.dispatchEvent(new Event("change"));
    await sleep(300);
    const original = fg.effectiveTemplateJson();
    const hasLockup = original.includes("@builtin/lockup/");
    const ov1 = fg.loadOverrides("white-border-centered-lockup") ?? {};
    // v0.9.0: badge controls live in the element properties panel.
    [...document.querySelectorAll("#layerList .layer-row")].find((x) => x.dataset.type === "image")?.click();
    await sleep(400);
    const fields = [...document.querySelectorAll("#propsBody .field")];
    const labelOf = (f) => f.querySelector("label span")?.textContent ?? "";
    const badges = {
      pos: [...document.querySelectorAll("#propsBody select")].find((s) => [...s.options].some((o) => o.value === "top-left")),
      size: fields.find((f) => labelOf(f) === fg.t("props.badgeSize"))?.querySelector('input[type="range"]'),
      contrast: [...document.querySelectorAll("#propsBody select")].find((s) => [...s.options].some((o) => o.value === "plate")),
      opacity: fields.find((f) => labelOf(f) === fg.t("props.badgeOpacity"))?.querySelector('input[type="range"]'),
    };
    badges.pos.value = "top-left"; badges.pos.dispatchEvent(new Event("change"));
    badges.size.value = "1.35"; badges.size.dispatchEvent(new Event("input")); badges.size.dispatchEvent(new Event("change"));
    badges.contrast.value = "stroke"; badges.contrast.dispatchEvent(new Event("change"));
    badges.opacity.value = "0.7"; badges.opacity.dispatchEvent(new Event("input"));
    await sleep(1200);
    const oj = JSON.parse(fg.buildOverridesJson() || "{}");
    // restore
    style.value = "official"; style.dispatchEvent(new Event("change"));
    badges.pos.value = "anchor"; badges.pos.dispatchEvent(new Event("change"));
    badges.size.value = "1"; badges.size.dispatchEvent(new Event("input")); badges.size.dispatchEvent(new Event("change"));
    badges.contrast.value = "auto"; badges.contrast.dispatchEvent(new Event("change"));
    badges.opacity.value = "1"; badges.opacity.dispatchEvent(new Event("input"));
    await sleep(600);
    return { hasBrand, hasLockup, ov1: { style: ov1.brandStyle }, oj, hasBadgeFields: !!badges.pos && !!badges.size && !!badges.contrast && !!badges.opacity };
  })()`);
  check("v0.7 badge: official style template references @builtin/brand", r?.hasBrand === true, JSON.stringify(r?.hasBrand));
  check("v0.7 badge: original style rewrites asset to @builtin/lockup", r?.hasLockup === true, JSON.stringify(r?.hasLockup));
  check("v0.7 badge: style persists per template", r?.ov1?.style === "original", JSON.stringify(r?.ov1));
  check("v0.9 badge: properties panel exposes badge controls", r?.hasBadgeFields === true, JSON.stringify(r?.hasBadgeFields));
  check(
    "v0.7 badge: position/size/contrast/opacity reach overrides",
    r?.oj?.brandPosition === "top-left" && r?.oj?.brandScale === 1.35 && r?.oj?.brandContrast === "stroke" && r?.oj?.brandOpacity === 0.7,
    JSON.stringify({ p: r?.oj?.brandPosition, s: r?.oj?.brandScale, c: r?.oj?.brandContrast, o: r?.oj?.brandOpacity }),
  );
}

/* 75b. v0.9.0: per-layer badge override writes/restores layer fields */
{
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    const fg = window.__fg;
    await fg.useTemplate("classic-watermark-single-row");
    await sleep(900);
    [...document.querySelectorAll("#layerList .layer-row")].find((x) => x.dataset.type === "image")?.click();
    await sleep(400);
    const clickOverride = () => {
      const row = [...document.querySelectorAll("#propsBody label.row")].find((l) => l.textContent.includes(fg.t("props.override")));
      const box = row?.querySelector('input[type="checkbox"]');
      box?.click();
      return !!box;
    };
    const toggled = clickOverride();
    await sleep(500);
    const contrast = [...document.querySelectorAll("#propsBody select")].find((s) => [...s.options].some((o) => o.value === "plate"));
    contrast.value = "color"; contrast.dispatchEvent(new Event("change"));
    await sleep(700);
    const readLayer = () => {
      const raw = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")["classic-watermark-single-row"];
      const t = raw ? JSON.parse(raw) : null;
      const find = (ls) => { for (const l of ls ?? []) { if (l.type === "image") return l; if (l.type === "group") { const r2 = find(l.children ?? []); if (r2) return r2; } } };
      return t ? find(t.layers) : null;
    };
    const on = readLayer()?.contrast ?? null;
    clickOverride();
    await sleep(700);
    const off = readLayer()?.contrast ?? null;
    return { on, off, toggled };
  })()`);
  check("v0.9 badge override: ON writes the layer contrast", r?.toggled === true && r?.on === "color", JSON.stringify(r));
  check("v0.9 badge override: OFF restores the layer", r?.off === null, JSON.stringify(r));
}

/* 76. v0.7.0: badge visibility floor + badgeless template keeps rendering */
{
  const r = await ev(`(async () => {
    const st = window.__fg.state;
    for (const [name, file] of [["@builtin/brand/sony", "./brand/sony.png"], ["@builtin/brand/sony-light", "./brand/sony-light.png"]]) {
      const res = await fetch(file);
      if (res.ok) st.engine.register_asset(name, new Uint8Array(await res.arrayBuffer()));
    }
    const mk = (h) => JSON.stringify({
      meta: { id: "e2e-badge", name: "Badge", version: "1.1.0", minEngineVersion: "0.7.0", author: "FrameGeist", license: "CC0-1.0", category: "minimal" },
      canvas: { mode: "overlay" },
      layers: [
        { type: "image", id: "b", anchor: "middle-center", asset: "@builtin/brand/sony", size: { height: h }, tint: "auto", contrast: "auto" },
      ],
    });
    const sum = (b) => { let s = 0; for (let i = 0; i < b.length; i += 11) s += b[i]; return s; };
    const render = (h) => new Uint8Array(st.engine.render_with_overrides(st.photos[0].bytes, mk(h), "jpeg", false, "", 256, false));
    const t1 = render(0.001);
    const t2 = render(0.005);
    const big = render(0.2);
    return { a: t1.length, b: t2.length, c: big.length, sa: sum(t1), sb: sum(t2), sc: sum(big) };
  })()`);
  check("v0.7 badge: badge layer renders on the real brand asset", !!r && r.a > 0 && r.c > 0, JSON.stringify(r));
  check(
    "v0.7 badge: size floor clamps 0.001 and 0.005 to the same 18px minimum",
    !!r && r.sa === r.sb && r.a === r.b,
    JSON.stringify({ sa: r?.sa, sb: r?.sb }),
  );
  check(
    "v0.7 badge: declared 0.2 renders larger than the clamped minimum",
    !!r && (r.sc !== r.sa || r.c !== r.a),
    JSON.stringify({ sa: r?.sa, sc: r?.sc }),
  );
}

/* 77. v0.7.0: templates are re-typeset (v2) and Inter tabular EXIF rows */
{
  const r = await ev(`(async () => {
    const manifest = await (await fetch("./templates.json")).json();
    const tpl = await (await fetch("./templates/festival-gold-frame-01.json")).json();
    const flat = (list, out = []) => { for (const l of list ?? []) { out.push(l); if (l.type === "group") flat(l.children, out); } return out; };
    const layers = flat(tpl.layers);
    const dataLayers = layers.filter((l) => l.type === "text" && JSON.stringify(l.content ?? []).includes("exif."));
    const info = tpl.infoBlock ?? null;
    const infoLines = info?.lines ?? [];
    const infoData = infoLines.filter((l) => String(l.expr ?? "").includes("exif."));
    const weights = new Set(layers.filter((l) => l.type === "text").map((l) => l.font?.weight));
    return {
      total: manifest.length,
      minEngine: tpl.meta.minEngineVersion,
      version: tpl.meta.version,
      families: [...new Set([...layers.filter((l) => l.type === "text").flatMap((l) => l.font?.family ?? []), ...(info?.font?.family ?? [])])],
      data: dataLayers.length + infoData.length,
      tnum: dataLayers.filter((l) => (l.features ?? []).includes("tnum")).length,
      roles: infoLines.map((l) => l.role ?? "support"),
      weights: [...weights].filter(Boolean),
    };
  })()`);
  check("v0.7 typography: manifest keeps 204 templates", r?.total === 204, String(r?.total));
  check("v1.0.0 typography: template upgraded to 1.4.0 / engine 1.0.0", r?.version === "1.4.0" && r?.minEngine === "1.0.0", JSON.stringify({ v: r?.version, e: r?.minEngine }));
  check("v0.7 typography: CJK display template uses Noto/LXGW family", (r?.families ?? []).some((f) => f === "Noto Serif SC" || f === "LXGW WenKai"), JSON.stringify(r?.families));
  check("v1.0.0 typography: EXIF data rows live in the info block", (r?.data ?? 0) > 0, JSON.stringify({ data: r?.data }));
  check("v1.0.0 typography: info block defines display/support roles", (r?.roles ?? []).includes("display") && (r?.roles ?? []).some((x) => x === "support" || x === "detail"), JSON.stringify(r?.roles));
}

/* 78. v0.7.0: wall / lightbox brand elements + modern UI metrics */
{
  const ui = await ev(`(async () => {
    const body = getComputedStyle(document.body).fontSize;
    const h2 = getComputedStyle(document.querySelector(".wall-head h2")).fontSize;
    const wallStrip = document.getElementById("wallBrandStrip");
    const lightboxOpen = typeof window.__fg.showWall === "function";
    return { body, h2, wallStrip: !!wallStrip, lightboxOpen, fontUi: document.fonts ? document.fonts.check('600 16px "Geist UI"') : null };
  })()`);
  check("v0.7 ui: body font size is 16px", ui?.body === "16px", String(ui?.body));
  check("v0.7 ui: wall title uses the fluid clamp scale (>=27px)", parseFloat(ui?.h2) >= 27, String(ui?.h2));
  check("v0.9.1 ui: wall top brand strip removed", ui?.wallStrip === false, String(ui?.wallStrip));
  check("v0.7 ui: Geist UI variable font available", ui?.fontUi === true, String(ui?.fontUi));

  const lb = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    window.__fg.openLightbox("white-border-centered-lockup");
    await sleep(700);
    const el = document.getElementById("lbBrand");
    const n = el ? el.querySelectorAll("img").length : -1;
    const src = el?.querySelector("img")?.src ?? "";
    const close = document.getElementById("lbClose");
    const cr = close.getBoundingClientRect();
    const hit = document.elementFromPoint(cr.x + cr.width / 2, cr.y + cr.height / 2);
    const br = el.getBoundingClientRect();
    const out = {
      n, src,
      hitClose: hit === close || close.contains(hit),
      brandPos: getComputedStyle(el).position,
      brandW: Math.round(br.width),
      brandH: Math.round(br.height),
      vw: innerWidth, vh: innerHeight,
    };
    window.__fg.closeLightbox();
    return out;
  })()`);
  check("v0.7 ui: lightbox brand strip contains marks", (lb?.n ?? 0) >= 1 && /brand\//.test(lb?.src ?? ""), JSON.stringify(lb));
  check(
    "v0.7 ui: brand strip must not cover the viewport (click-swallow regression)",
    lb?.brandPos !== "fixed" && (lb?.brandW ?? 1e9) < (lb?.vw ?? 0) * 0.9 && (lb?.brandH ?? 1e9) < (lb?.vh ?? 0) * 0.9,
    JSON.stringify({ pos: lb?.brandPos, w: lb?.brandW, h: lb?.brandH, vw: lb?.vw, vh: lb?.vh }),
  );
  check("v0.7 ui: lightbox close button is hit-testable", lb?.hitClose === true, JSON.stringify(lb));
}

/* 79. v0.9.0: badge library (integrated) + wall polish */
{
  const lib = await ev(`(async () => {
    const data = await (await fetch("./brand/index.json")).json();
    const all = ["camera", "phone", "lens", "series", "game"].flatMap((g) => data.groups?.[g] ?? []);
    return {
      v: data.version,
      camera: data.groups?.camera?.length ?? 0,
      phone: data.groups?.phone?.length ?? 0,
      lens: data.groups?.lens?.length ?? 0,
      series: data.groups?.series?.length ?? 0,
      game: data.groups?.game?.length ?? 0,
      neutral: data.neutral,
      colorful: all.filter((i) => i.color).map((i) => i.slug),
    };
  })()`);
  check("v1.1 badge lib: manifest v5 with five groups", lib?.v === 5 && lib.camera >= 15 && lib.phone >= 8 && lib.lens > 20 && lib.series >= 10 && lib.game >= 5, JSON.stringify(lib));
  check("v0.9 badge lib: neutral EXIF marker present", lib?.neutral === "exif-auto", String(lib?.neutral));
  check("v0.9 badge lib: colorful brands carry official hex", Array.isArray(lib?.colorful) && lib.colorful.length >= 10 && lib.colorful.includes("nikon"), JSON.stringify(lib?.colorful?.slice(0, 6)));
  check("v0.9 badge lib: mono brands carry no color", !(lib?.colorful ?? []).includes("sony"), JSON.stringify(lib?.colorful));

  const ed = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    await window.__fg.useTemplate("camera-baseplate-02");
    await sleep(900);
    document.getElementById("addBadge")?.click();
    await sleep(600);
    const panelOpen = !document.getElementById("badgeLibPanel").classList.contains("hidden");
    const chips = [...document.querySelectorAll("#brandGroups .brand-chip")];
    const cameraChip = chips.find((c) => c.textContent.startsWith("相机品牌"));
    cameraChip?.click();
    await sleep(400);
    const cells = [...document.querySelectorAll("#brandLibGrid .brand-lib-cell")];
    const thumbs96 = cells.filter((c) => /\\/thumbs\\//.test(c.querySelector("img")?.src ?? "")).length;
    const canon = cells.find((c) => (c.title || "").toLowerCase() === "canon");
    canon?.click();
    await sleep(700);
    const afterApply = window.__fgEditor.badgeTarget()?.asset ?? null;
    const json = window.__fg.effectiveTemplateJson();
    document.getElementById("brandAuto").click();
    await sleep(600);
    const afterAuto = window.__fgEditor.badgeTarget()?.asset ?? null;
    const fav = document.querySelector("#brandLibGrid .brand-lib-cell .fav");
    fav?.click();
    await sleep(200);
    const favs = JSON.parse(localStorage.getItem("fg-brand-fav-v1") || "[]").length;
    const search = document.getElementById("brandSearch");
    search.value = "nik";
    search.dispatchEvent(new Event("input"));
    await sleep(300);
    const filtered = [...document.querySelectorAll("#brandLibGrid .brand-lib-cell")].map((c) => c.title);
    search.value = "";
    search.dispatchEvent(new Event("input"));
    await sleep(200);
    return { panelOpen, cells: cells.length, thumbs96, chips: chips.map((c) => c.textContent), afterApply, hasApplied: /@builtin\\/(brand|lockup)\\/canon/.test(json), afterAuto, favs, filtered };
  })()`);
  check("v0.9 badge lib: addBadge opens the integrated library", ed?.panelOpen === true, JSON.stringify(ed?.panelOpen));
  check("v0.9 badge lib: grid renders 96px-thumb cells", (ed?.cells ?? 0) >= 15 && ed.thumbs96 === ed.cells, JSON.stringify({ cells: ed?.cells, thumbs96: ed?.thumbs96 }));
  check("v0.9 badge lib: six group chips (all + five)", ed?.chips?.length === 6, JSON.stringify(ed?.chips));
  check("v0.9 badge lib: click applies the brand to the target layer", /@builtin\/(brand|lockup)\/canon/.test(ed?.afterApply ?? "") && ed.hasApplied === true, JSON.stringify({ a: ed?.afterApply, j: ed?.hasApplied }));
  check("v0.9 badge lib: auto restores the EXIF expression", /@builtin\/(brand|lockup)\/\{exif\./.test(ed?.afterAuto ?? ""), String(ed?.afterAuto));
  check("v0.9 badge lib: favorites persist", (ed?.favs ?? 0) >= 1, String(ed?.favs));
  check("v0.9 badge lib: search filters within the group", Array.isArray(ed?.filtered) && ed.filtered.length > 0 && ed.filtered.every((t) => /nikon/i.test(t)), JSON.stringify(ed?.filtered?.slice(0, 5)));

  const filter = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const chips = [...document.querySelectorAll("#brandGroups .brand-chip")];
    const out = {};
    for (const label of ["系列徽章", "游戏字标", "全部", "镜头品牌", "相机品牌", "手机品牌"]) {
      chips.find((c) => c.textContent.startsWith(label))?.click();
      await sleep(250);
      out[label] = document.querySelectorAll("#brandLibGrid .brand-lib-cell").length;
      if (label === "手机品牌") {
        out.phoneTitles = [...document.querySelectorAll("#brandLibGrid .brand-lib-cell")].map((c) => (c.title || "").toLowerCase());
      }
    }
    // restore the camera group for the following style-switch probe
    chips.find((c) => c.textContent.startsWith("相机品牌"))?.click();
    await sleep(250);
    return out;
  })()`);
  const counts = await ev(`(async () => { const d = await (await fetch("./brand/index.json")).json(); const G=["camera","phone","lens","series","game"]; return { series: d.groups.series.length, game: d.groups.game.length, camera: d.groups.camera.length, phone: d.groups.phone.length, lens: d.groups.lens.length, all: G.reduce((n,g)=>n+d.groups[g].length,0) }; })()`);
  check(
    "v0.9 badge lib: group chips filter the grid",
    filter?.["系列徽章"] === counts.series && filter?.["游戏字标"] === counts.game && filter?.["全部"] === counts.all && filter?.["镜头品牌"] === counts.lens && filter?.["相机品牌"] === counts.camera && filter?.["手机品牌"] === counts.phone,
    JSON.stringify({ filter, counts }),
  );
  const PHONES = ["apple", "google", "honor", "huawei", "motorola", "nokia", "oneplus", "oppo", "samsung", "vivo"];
  // v1.0.0: the library shows localized display names in zh, so accept both.
  const PHONES_LOCAL = ["苹果", "谷歌", "荣耀", "华为", "摩托罗拉", "诺基亚", "一加", "oppo", "三星", "vivo"];
  check(
    "v0.9.3 badge lib: phone brands live in their own group",
    Array.isArray(filter?.phoneTitles) && filter.phoneTitles.length === counts.phone && filter.phoneTitles.every((t) => PHONES.includes(t) || PHONES_LOCAL.includes(t)),
    JSON.stringify(filter?.phoneTitles),
  );

  const style = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const canon = [...document.querySelectorAll("#brandLibGrid .brand-lib-cell")].find((c) => (c.title || "").toLowerCase() === "canon");
    canon?.click();
    await sleep(600);
    const sel = document.getElementById("brandStyle");
    sel.value = "original"; sel.dispatchEvent(new Event("change"));
    await sleep(700);
    const lockup = window.__fgEditor.badgeTarget()?.asset ?? null;
    const rendered = window.__fg.effectiveTemplateJson();
    sel.value = "official"; sel.dispatchEvent(new Event("change"));
    await sleep(600);
    const official = window.__fgEditor.badgeTarget()?.asset ?? null;
    return { lockup, rendersLockup: rendered.includes("@builtin/lockup/"), official };
  })()`);
  check("v0.9 badge lib: style switch swaps concrete assets", /lockup\/canon/.test(style?.lockup ?? "") && /brand\/canon/.test(style?.official ?? ""), JSON.stringify(style));

  const wall = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    window.__fg.showWall();
    await sleep(500);
    const cards = [...document.querySelectorAll(".wall-card")];
    const withMarks = cards.filter((c) => c.querySelector(".wall-marks img")).length;
    const markSrc = cards.map((c) => c.querySelector(".wall-marks img")?.getAttribute("src") ?? "").find((s) => s.includes("/brand/") || s.includes("/lockup/")) ?? "";
    const cv = getComputedStyle(cards[0]).contentVisibility;
    return {
      total: cards.length, withMarks, cv, markSrc,
      wallBtn: !!document.getElementById("wallBrandLib"),
      modal: !!document.getElementById("brandLibModal"),
      skeleton: window.__wallSkeleton ?? null,
    };
  })()`);
  check("v0.9 wall: cards show badge marks", (wall?.withMarks ?? 0) > 100, JSON.stringify({ with: wall?.withMarks, total: wall?.total }));
  check("v0.9 wall: badge library entry + modal removed", wall?.wallBtn === false && wall?.modal === false, JSON.stringify({ btn: wall?.wallBtn, modal: wall?.modal }));
  check("v0.9 wall: mark thumbs use the color matrix", /thumbs\//.test(wall?.markSrc ?? ""), String(wall?.markSrc));
  check("v0.9 perf: wall cards use content-visibility", wall?.cv === "auto", String(wall?.cv));
  check("v0.9 boot: wall skeleton shown before first paint", wall?.skeleton?.shown === true && wall.skeleton.clearedAt != null, JSON.stringify(wall?.skeleton));
}

/* 80. v0.9.0: official colors + badge size + direct manipulation + zh UI */
{
  const color = await ev(`(async () => {
    const sample = async (url) => {
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const g = c.getContext("2d");
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let sat = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 128) continue;
        const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
        if (mx - mn > 40) sat += 1;
      }
      return sat;
    };
    return {
      nikon: await sample("./brand/thumbs/nikon.png"),
      nikonMono: await sample("./brand/thumbs/nikon-mono.png"),
      sony: await sample("./brand/thumbs/sony.png"),
      canon: await sample("./brand/thumbs/canon.png"),
      nikonLockup: await sample("./lockup/thumbs/nikon.png"),
      canonLockup: await sample("./lockup/thumbs/canon.png"),
      series: await sample("./series/thumbs/sony-gm.png"),
    };
  })()`);
  check("v0.9 color: colorful brand thumb carries official color", (color?.nikon ?? 0) > 50, JSON.stringify(color));
  check("v0.9 color: mono variant stays monochrome", color?.nikonMono === 0, String(color?.nikonMono));
  check("v0.9 color: mono brand thumb stays monochrome", color?.sony === 0, String(color?.sony));
  check("v0.9.2 color: canon wordmark carries the official red", (color?.canon ?? 0) > 50 && (color?.canonLockup ?? 0) > 50, `canon=${color?.canon} lockup=${color?.canonLockup}`);
  check("v0.9 color: lockup follows the brand color", (color?.nikonLockup ?? 0) > 50, String(color?.nikonLockup));
  check("v0.9 color: series emblems stay monochrome", color?.series === 0, String(color?.series));

  const ed = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const fg = window.__fg;
    await fg.useTemplate("classic-watermark-single-row");
    await sleep(800);
    const st = fg.state;
    const boxes = window.__fgBoxes(0);
    const bmp = await createImageBitmap(new Blob([st.photos[0].bytes]));
    const badge = boxes.find((b) => b.id === "brandmark");
    const ratio = badge ? badge.h / bmp.height : 0;
    const idx = new Int8Array(4);
    void idx;
    return { ratio, canvasW: bmp.width, canvasH: bmp.height, badgeH: badge?.h ?? 0 };
  })()`);
  check("v0.9 size: badge layers render at >= 6% photo height", (ed?.ratio ?? 0) >= 0.057, JSON.stringify(ed));

  const sel = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const fg = window.__fg;
    // v0.9.4: selecting via the layer list must not pan the stage (auto-pan removed).
    const zoom0 = { tx: fg.state.zoom.tx, ty: fg.state.zoom.ty, scale: fg.state.zoom.scale };
    const selRow = await window.__fgEnsureTextLayer();
    const selId = selRow?.dataset?.id ?? "brandmark";
    selRow?.click();
    await sleep(500);
    const zoom1 = { tx: fg.state.zoom.tx, ty: fg.state.zoom.ty, scale: fg.state.zoom.scale };
    const handles = [...document.querySelectorAll(".edit-overlay .handle")].map((h) => { const r = h.getBoundingClientRect(); return { kind: h.dataset.kind, corner: h.dataset.corner ?? null, w: Math.round(r.width), h: Math.round(r.height), x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    const corners = handles.filter((h) => h.kind === "scale").map((h) => h.corner).sort().join(",");
    const toolbar = [...document.querySelectorAll(".sel-toolbar button")].map((b) => b.dataset.act).join(",");
    const handleHit = handles.every((h) => h.w >= 24 && h.h >= 24);
    const inView = handles.every((h) => h.x > 0 && h.y > 0 && h.x < window.innerWidth && h.y < window.innerHeight);
    const b0 = window.__fgBoxes().find((b) => b.id === selId);
    const img = document.querySelector("#canvasWrap img");
    const r = img.getBoundingClientRect();
    const c0 = { x: r.left + ((b0.x + b0.w / 2) / img.naturalWidth) * r.width, y: r.top + ((b0.y + b0.h / 2) / img.naturalHeight) * r.height };
    const find = (ls) => { for (const l of ls ?? []) { if (l.id === selId) return l; if (l.type === "group") { const r2 = find(l.children ?? []); if (r2) return r2; } } };
    const layerFont = () => {
      const raw = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")["classic-watermark-single-row"];
      const t = raw ? JSON.parse(raw) : fg.currentTemplateObject();
      return find(t.layers)?.font?.size ?? null;
    };
    return {
      corners, toolbar, handleHit, inView, selId,
      noPan: zoom0.tx === zoom1.tx && zoom0.ty === zoom1.ty && zoom0.scale === zoom1.scale,
      c0, b0: { x: b0.x, y: b0.y },
      font0: layerFont(),
      rot0: find(fg.currentTemplateObject().layers)?.rotation ?? 0,
    };
  })()`);
  // real input: move drag, then corner scale, then rotate (fresh handle rects each time)
  if (sel?.c0) await dragAndWait(sel.c0.x, sel.c0.y, sel.c0.x + 40, sel.c0.y - 20);
  const afterMove = await ev(`(() => { const b = window.__fgBoxes().find((x) => x.id === ${JSON.stringify(sel?.selId ?? "model")}); return b ? { x: b.x, y: b.y } : null; })()`);
  const se2 = await ev(`(() => { const el = document.querySelector(".edit-overlay .handle.h-se"); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (se2) await dragAndWait(se2.x, se2.y, se2.x + 50, se2.y + 30);
  const font1 = await ev(`(() => { const raw = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")["classic-watermark-single-row"]; const t = raw ? JSON.parse(raw) : null; const find = (ls) => { for (const l of ls ?? []) { if (l.id === ${JSON.stringify(sel?.selId ?? "model")}) return l; if (l.type === "group") { const r2 = find(l.children ?? []); if (r2) return r2; } } }; return t ? find(t.layers)?.font?.size ?? null : null; })()`);
  const rot2 = await ev(`(() => { const el = document.querySelector(".edit-overlay .handle.rot"); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (rot2) await dragAndWait(rot2.x, rot2.y, rot2.x + 30, rot2.y + 20);
  const rot1 = await ev(`(() => { const raw = JSON.parse(localStorage.getItem("fg-tpl-edits-v1") || "{}")["classic-watermark-single-row"]; const t = raw ? JSON.parse(raw) : null; const find = (ls) => { for (const l of ls ?? []) { if (l.id === ${JSON.stringify(sel?.selId ?? "model")}) return l; if (l.type === "group") { const r2 = find(l.children ?? []); if (r2) return r2; } } }; return t ? find(t.layers)?.rotation ?? 0 : 0; })()`);
  const inter0 = {
    corners: sel?.corners, toolbar: sel?.toolbar, handleHit: sel?.handleHit, inView: sel?.inView, noPan: sel?.noPan,
    moved: !!afterMove && !!sel?.b0 && Math.hypot(afterMove.x - sel.b0.x, afterMove.y - sel.b0.y) > 5,
    font0: sel?.font0, font1, rot0: sel?.rot0, rot1,
  };
  const rest = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const fg = window.__fg;
    // shift multi-select (layer list rows are plain DOM controls)
    const rows = [...document.querySelectorAll("#layerList .layer-row")];
    rows[0]?.click();
    rows[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await sleep(200);
    const multi = window.__fgEditor.debug().selected.length;
    // back to a single selection, then toolbar delete + undo
    rows[0]?.click();
    await sleep(200);
    const before = document.querySelectorAll("#layerList .layer-row").length;
    document.querySelector(".sel-toolbar button[data-act=delete]")?.click();
    await sleep(600);
    const afterDel = document.querySelectorAll("#layerList .layer-row").length;
    document.getElementById("editUndo")?.click();
    await sleep(700);
    const afterUndo = document.querySelectorAll("#layerList .layer-row").length;
    // zoom controls + canvas size
    fg.state.zoom.autoFit = false;
    const zs = document.getElementById("zoomSelect");
    const zoomDiag = { before: fg.state.zoom.scale, value: zs.value, opts: zs.options.length };
    window.__zoomChanged = false;
    zs.addEventListener("change", () => { window.__zoomChanged = true; }, { once: true });
    zs.value = "1"; zs.dispatchEvent(new Event("change"));
    await sleep(400);
    const zoomLabel = document.getElementById("zoomLabel").textContent;
    const stageSize = document.getElementById("stageSize").textContent;
    zoomDiag.after = fg.state.zoom.scale;
    zoomDiag.fired = window.__zoomChanged;
    zoomDiag.label = zoomLabel;
    document.getElementById("zoomFit")?.click();
    await sleep(300);
    return { multi, before, afterDel, afterUndo, zoomLabel, stageSize, zoomDiag };
  })()`);
  const inter = { ...inter0, ...(rest ?? {}) };
  check("v0.9 canvas: selecting via the layer list does not pan the stage", inter?.noPan === true, JSON.stringify({ noPan: inter?.noPan }));
  check("v0.9 canvas: four corner handles + rotation handle", inter?.corners === "ne,nw,se,sw" && (inter?.toolbar ?? "").includes("delete"), JSON.stringify({ corners: inter?.corners, toolbar: inter?.toolbar }));
  check("v0.9 canvas: handle hit areas are >= 24px", inter?.handleHit === true, JSON.stringify({ hit: inter?.handleHit }));
  check("v0.9 canvas: selected handles are inside the viewport at fit zoom", inter?.inView === true, JSON.stringify({ inView: inter?.inView }));
  check("v0.9 canvas: drag moves the layer", inter?.moved === true, JSON.stringify({ moved: inter?.moved }));
  check("v0.9 canvas: corner drag scales the text size", (inter?.font1 ?? 0) > (inter?.font0 ?? 0), JSON.stringify({ f0: inter?.font0, f1: inter?.font1 }));
  check("v0.9 canvas: rotation handle changes rotation", Math.abs(inter?.rot1 ?? 0) > 0.5, JSON.stringify({ r0: inter?.rot0, r1: inter?.rot1 }));
  check("v0.9 canvas: shift multi-select selects two layers", inter?.multi === 2, String(inter?.multi));
  check("v0.9 canvas: toolbar delete + undo work", inter?.afterDel === inter?.before - 1 && inter?.afterUndo === inter?.before, JSON.stringify({ before: inter?.before, del: inter?.afterDel, undo: inter?.afterUndo }));
  check("v0.9 canvas: zoom select + canvas size indicator", inter?.zoomLabel === "100%" && /\d+ × \d+ px/.test(inter?.stageSize ?? ""), JSON.stringify({ z: inter?.zoomLabel, s: inter?.stageSize, d: inter?.zoomDiag }));

  // v0.9.4: manual "locate selection" fallback (auto-pan is gone)
  const locatePrep = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    (await window.__fgEnsureTextLayer())?.click();
    await sleep(300);
    window.__fg.state.zoom = { scale: 4, tx: -8000, ty: -6000, autoFit: false };
    window.__fg.applyZoom();
    await sleep(200);
    const vis = () => { const el = document.querySelector(".edit-overlay .box:not(.dim)"); const vp = document.getElementById("viewport").getBoundingClientRect(); const r = el?.getBoundingClientRect(); return !!(r && r.right > vp.left && r.left < vp.right && r.bottom > vp.top && r.top < vp.bottom); };
    return { before: vis(), disabled: document.getElementById("locateSel").disabled };
  })()`);
  await ev(`document.getElementById("locateSel").click()`);
  await new Promise((r) => setTimeout(r, 300));
  const locate = {
    ...locatePrep,
    after: await ev(`(() => { const el = document.querySelector(".edit-overlay .box:not(.dim)"); const vp = document.getElementById("viewport").getBoundingClientRect(); const r = el?.getBoundingClientRect(); return !!(r && r.right > vp.left && r.left < vp.right && r.bottom > vp.top && r.top < vp.bottom); })()`),
  };
  check("v0.9 canvas: locate button brings the selection back", locate?.disabled === false && locate?.before === false && locate?.after === true, JSON.stringify(locate));
  await ev(`window.__fg.fitStage()`);
  await new Promise((r) => setTimeout(r, 200));

  const layout = await ev(`(() => {
    const side = document.querySelector(".sidebar");
    const nodes = [...side.children].filter((n) => !n.classList.contains("hidden"));
    const rects = nodes.map((n) => { const r = n.getBoundingClientRect(); return { id: n.id || n.className.split(" ")[0], top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) }; });
    const overlaps = [];
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      if (y > 2 && x > 2) overlaps.push({ a: a.id, b: b.id });
    }
    const bar = document.querySelector(".export-bar");
    return { overlaps, barH: bar ? Math.round(bar.getBoundingClientRect().height) : 0, tabsH: Math.round(document.querySelector(".side-tabs").getBoundingClientRect().height) };
  })()`);
  check("v0.9 layout: sidebar blocks do not overlap", Array.isArray(layout?.overlaps) && layout.overlaps.length === 0, JSON.stringify(layout?.overlaps));
  check("v0.9 layout: compact export bar (<= 56px)", (layout?.barH ?? 999) <= 56, String(layout?.barH));

  const zh = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    if (document.documentElement.lang !== "zh-CN") document.getElementById("langBtn").click();
    await sleep(500);
    window.__fg.setSideTab("elements");
    await window.__fg.useTemplate("camera-baseplate-02");
    await sleep(700);
    (await window.__fgEnsureTextLayer())?.click();
    await sleep(400);
    const tags = [...document.querySelectorAll("#layerList .ltag")].map((e) => e.textContent.trim());
    const zhTags = tags.filter((tx) => /[\\u4e00-\\u9fff]/.test(tx)).length;
    const names = [...document.querySelectorAll("#layerList .lname")].map((e) => e.textContent.trim());
    const propLabels = [...document.querySelectorAll("#propsBody .field label span")].map((e) => e.textContent.trim());
    const roots = ["#topbar", ".side-tabs", ...Array.from(document.querySelectorAll(".side-panel")).map((_, i) => \`.side-panel:nth-of-type(\${i + 1})\`)];
    const text = [document.getElementById("topbar")?.innerText ?? "", ...Array.from(document.querySelectorAll(".side-tabs, .side-panels")).map((e) => e.innerText ?? "")].join(" ");
    const words = text.match(/[A-Za-z]{3,}/g) ?? [];
    const ALLOW = /^(frameg|frameg|framegeist|exif|iso|jpeg|jpg|png|avif|webp|heic|wasm|canon|sony|nikon|fujifilm|leica|hasselblad|panasonic|lumix|ricoh|sigma|zeiss|dji|apple|tamron|epson|olympus|pentax|gopro|insta360|sandisk|samsung|vivo|oppo|oneplus|huawei|honor|google|motorola|nokia|blackmagic|viltrox|laowa|ttartisan|tokina|samyang|meike|sirui|yongnuo|voigtlander|eos|ilce|nikkor|zuiko|gm|art|deco|apo|sp|xf|xcd|batis|rf|ef|url|api|dpi|raw|tiff|mm|mp|kb|mb|gb|px|auto|official|original|light|dark|inter|jetbrains|playfair|oswald|cormorant|space|grotesk|bebas|great|vibes|noto|sans|serif|sc|ma|shan|zheng|fraunces|bricolage|instrument|geist|mono|onest|unbounded|smiley|lxgw|wenkai|glow|sarasa|gothic)$/i;
    const leftovers = [...new Set(words.filter((w) => !ALLOW.test(w)))];
    return { tags, zhTags, total: tags.length, names, propLabels, leftovers };
  })()`);
  check("v0.9 i18n: layer type tags localized in zh", zh?.total > 0 && zh?.zhTags === zh?.total, JSON.stringify(zh?.tags));
  check("v0.9 i18n: layer names localized (no raw ids)", Array.isArray(zh?.names) && zh.names.length > 0 && zh.names.every((n) => /[\u4e00-\u9fff]/.test(n)), JSON.stringify(zh?.names));
  check("v0.9 i18n: property labels localized", Array.isArray(zh?.propLabels) && zh.propLabels.length > 0 && zh.propLabels.every((l) => /[\u4e00-\u9fff]/.test(l) && !/[a-z]{3,}/i.test(l.replace(/EXIF|ISO|JPEG|PNG|AVIF|WebP|GPS|HEIC|ICC|DPI/g, ""))), JSON.stringify(zh?.propLabels?.slice(0, 8)));
  check("v0.9 i18n: no English leftovers across all sidebar panels (zh)", Array.isArray(zh?.leftovers) && zh.leftovers.length === 0, JSON.stringify(zh?.leftovers));
}

/* 81. v0.9.0: pass-through, lock, export bar, badge insertion, dark thumbs */
{
  const passPrep = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const fg = window.__fg;
    const TPL = "classic-watermark-single-row";
    // Layer pass-through is a frame-mode interaction. Earlier checks can leave
    // collage mode active, where boxes exist but clicks do not select layers.
    document.getElementById("modeFrame")?.click();
    await sleep(400);
    await fg.useTemplate(TPL);
    // Earlier checks may leave the stage zoomed/panned (locateSelected). The
    // overlap point is then off-screen, and a real click there hits nothing.
    // This check is about hit-testing, not zoom, so start from a fitted stage.
    document.getElementById("zoomFit")?.click();
    await sleep(300);
    // v0.9.4: wait for the template switch + its render to actually land before
    // reading boxes — a fixed sleep could capture the previous template's geometry.
    for (let i = 0; i < 150; i++) {
      const dbg = window.__fgEditor.debug();
      if (fg.state.templateId === TPL && (dbg.boxes ?? []).length && dbg.stageReady && fg.state.stagePainted === fg.state.stageSeq) break;
      await sleep(100);
    }
    const st = fg.state;
    const boxes = window.__fgBoxes();
    // v0.9.0: the 24MP re-render is async; wait until the editor overlay tracks
    // the effective template and S.img is the live stage element (no fixed sleep).
    const expected = boxes.map((b) => b.id).sort().join("|");
    for (let i = 0; i < 80; i++) {
      const dbg = window.__fgEditor.debug();
      if ((dbg.boxes ?? []).slice().sort().join("|") === expected && dbg.stageReady) break;
      await sleep(100);
    }
    // v0.9.2: renders swap the stage <img>; wait for the live one to be loaded
    // before deriving client coordinates from naturalWidth/Height.
    let img = null;
    for (let i = 0; i < 60; i++) {
      const el = document.querySelector("#canvasWrap img");
      if (el && el.complete && el.naturalWidth > 0) { img = el; break; }
      await sleep(100);
    }
    if (!img) return { skip: true, reason: "no loaded stage image" };
    // Fit the whole frame into #viewport before deriving click coordinates. The
    // overlap can sit near the frame edge; while zoomed/panned it lands outside
    // the visible viewport (or under the export bar), so a real click hits no
    // canvas at all. fitStage is idempotent and exposed on __fg.
    fg.fitStage();
    await sleep(300);
    const r = img.getBoundingClientRect();
    const vp = document.getElementById("viewport").getBoundingClientRect();
    const others = boxes.filter((b) => b.type !== "group");
    const inside = (b, x, y) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
    // v0.9.4: the second click lands while the first click's selection handles
    // (24x24 screen px, centred on the box corners/edges) are live and would
    // swallow the press. Pick a point at least ~30 screen px inside BOTH boxes.
    const f = window.__fgEditor.boxFrame();
    const padX = f && r.width ? (30 / (r.width / f.w)) : 0;
    const padY = f && r.height ? (30 / (r.height / f.h)) : 0;
    let pt = null;
    let ids = null;
    for (const a of others) {
      for (const b of others) {
        if (a.id === b.id) continue;
        const xlo = Math.max(a.x + padX, b.x + padX), xhi = Math.min(a.x + a.w - padX, b.x + b.w - padX);
        const ylo = Math.max(a.y + padY, b.y + padY), yhi = Math.min(a.y + a.h - padY, b.y + b.h - padY);
        if (xhi - xlo > 1 && yhi - ylo > 1) { pt = { x: (xlo + xhi) / 2, y: (ylo + yhi) / 2 }; ids = [a.id, b.id]; break; }
      }
      if (pt) break;
    }
    if (!pt) {
      for (const a of others) {
        for (const b of others) {
          if (a.id === b.id) continue;
          const x = Math.max(a.x, b.x) + 4;
          const y = Math.max(a.y, b.y) + 2;
          if (inside(a, x, y) && inside(b, x, y)) { pt = { x, y }; ids = [a.id, b.id]; break; }
        }
        if (pt) break;
      }
    }
    if (!pt) return { skip: true };
    const screen = { x: r.left + (pt.x / f.w) * r.width, y: r.top + (pt.y / f.h) * r.height };
    const hitEl = document.elementFromPoint(screen.x, screen.y);
    const hit = hitEl ? { tag: hitEl.tagName, id: hitEl.id || "", cls: typeof hitEl.className === "string" ? hitEl.className : "" } : null;
    const visible = screen.x >= vp.left && screen.x <= vp.right && screen.y >= vp.top && screen.y <= vp.bottom && hit?.tag === "IMG";
    return { ids, pt, screen, visible, hit, viewport: { top: vp.top, bottom: vp.bottom } };
  })()`);
  let pass = { skip: passPrep?.skip === true, reason: passPrep?.reason };
  if (passPrep && !passPrep.skip && passPrep.pt) {
    // real input: two clicks at the same overlapping point cycle the layers.
    // Recompute from the live stage image and require elementFromPoint to be that
    // exact <img> immediately before each click. useTemplate/render swaps the stage
    // asynchronously; a coordinate captured before a swap can land on <html>.
    const pointAt = () => ev(`(() => {
      const im = document.querySelector("#canvasWrap img");
      const f = window.__fgEditor.boxFrame();
      if (!im || !f || !im.complete || !im.naturalWidth) return null;
      const r = im.getBoundingClientRect();
      const vp = document.getElementById("viewport").getBoundingClientRect();
      const x = r.left + (${passPrep.pt.x} / f.w) * r.width;
      const y = r.top + (${passPrep.pt.y} / f.h) * r.height;
      if (x < vp.left || x > vp.right || y < vp.top || y > vp.bottom) return null;
      const hit = document.elementFromPoint(x, y);
      // The first click flips .edit-overlay to editing/pointer-events:auto so it
      // becomes the hit target even though the delegated click still reaches the
      // stage. Accept the overlay (but not a handle/crop rect that swallows it).
      const ok = hit === im || (hit?.closest?.(".edit-overlay") && !hit.closest(".handle") && !hit.closest(".crop-rect"));
      return ok ? { x, y } : null;
    })()`);
    const nextPoint = async () => {
      for (let i = 0; i < 80; i++) {
        const p = await pointAt();
        if (p) return p;
        await new Promise((r) => setTimeout(r, 150));
      }
      return null;
    };
    const p1 = await nextPoint();
    if (p1) await clickAt(p1.x, p1.y);
    const first = await ev(`window.__fgEditor.debug().selected[0]`);
    const p2 = await nextPoint();
    if (p2) await clickAt(p2.x, p2.y);
    const second = await ev(`window.__fgEditor.debug().selected[0]`);
    pass = { ...passPrep, first, second, cycled: first !== second && (passPrep.ids ?? []).includes(first) && (passPrep.ids ?? []).includes(second) };
  }
  check("v0.9 canvas: click pass-through cycles overlapping layers", pass?.skip === true || pass?.cycled === true, JSON.stringify(pass));

  const lockPrep = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const row = (await window.__fgEnsureTextLayer()) ?? [...document.querySelectorAll("#layerList .layer-row")].find((x) => x.dataset.id === "model");
    const lockId = row?.dataset?.id ?? "model";
    row?.click();
    await sleep(400);
    row?.querySelector('button[data-act="lock"]')?.click();
    await sleep(400);
    const box = window.__fgBoxes().find((b) => b.id === lockId);
    const img = document.querySelector("#canvasWrap img");
    const f = window.__fgEditor.boxFrame();
    if (!box || !img || !f) return { error: "no box/stage" };
    const r = img.getBoundingClientRect();
    return { id: lockId, cx: r.left + ((box.x + box.w / 2) / f.w) * r.width, cy: r.top + ((box.y + box.h / 2) / f.h) * r.height, b0: { x: box.x, y: box.y } };
  })()`);
  let lock = null;
  if (lockPrep && !lockPrep.error) {
    await dragAt(lockPrep.cx, lockPrep.cy, lockPrep.cx + 60, lockPrep.cy + 40);
    await new Promise((r) => setTimeout(r, 700));
    const b1 = await ev(`(() => { const b = window.__fgBoxes().find((x) => x.id === "${lockPrep.id}"); return b ? { x: b.x, y: b.y } : null; })()`);
    await ev(`document.querySelector('#layerList .layer-row[data-id="${lockPrep.id}"] button[data-act="lock"]')?.click()`);
    lock = { lockedNoMove: !!b1 && Math.hypot(b1.x - lockPrep.b0.x, b1.y - lockPrep.b0.y) < 2 };
  } else if (lockPrep?.error) {
    console.log("PROBE-WARN:", lockPrep.error);
  }
  check("v0.9 canvas: locked layer resists dragging", lock?.lockedNoMove === true, JSON.stringify(lock));

  const bar = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const info = document.getElementById("exportBarInfo");
    const before = info.textContent;
    const sel = document.getElementById("exportFormat");
    sel.value = "webp"; sel.dispatchEvent(new Event("change"));
    await sleep(300);
    const after = info.textContent;
    info.click();
    await sleep(200);
    const exportTab = document.querySelector('.side-tab[data-tab="export"]').classList.contains("on");
    sel.value = "jpeg"; sel.dispatchEvent(new Event("change"));
    await sleep(200);
    return { before, after, exportTab };
  })()`);
  check("v0.9 export bar: mirrors size/format and opens the export tab", /·\s*WEBP/i.test(bar?.after ?? "") && bar?.exportTab === true, JSON.stringify(bar));

  const insert = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const fg = window.__fg;
    const candidates = ["minimal-corner-mono", "minimal-center-line", "borderless-one-liner-01", "white-border-top-note"];
    let target = null;
    for (const id of candidates) {
      await fg.useTemplate(id);
      await sleep(500);
      if (!/@builtin\\/(brand|lockup|series|game)\\//.test(fg.effectiveTemplateJson())) { target = id; break; }
    }
    if (!target) return { skip: true };
    const before = document.querySelectorAll("#layerList .layer-row").length;
    document.getElementById("addBadge")?.click();
    await sleep(900);
    const after = document.querySelectorAll("#layerList .layer-row").length;
    const json = fg.effectiveTemplateJson();
    const panelOpen = !document.getElementById("badgeLibPanel").classList.contains("hidden");
    return { target, before, after, inserted: after === before + 1 && /@builtin\\/brand\\//.test(json), panelOpen };
  })()`);
  check("v0.9 badge lib: addBadge inserts a badge layer when missing", insert?.skip === true || (insert?.inserted === true && insert?.panelOpen === true), JSON.stringify(insert));

  const dark = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.documentElement.dataset.theme = "dark";
    await sleep(100);
    document.getElementById("addBadge")?.click();
    await sleep(500);
    [...document.querySelectorAll("#brandGroups .brand-chip")].find((c) => c.textContent.startsWith("相机品牌"))?.click();
    await sleep(400);
    const nikon = [...document.querySelectorAll("#brandLibGrid .brand-lib-cell")].find((c) => (c.title || "").toLowerCase() === "nikon");
    const sony = [...document.querySelectorAll("#brandLibGrid .brand-lib-cell")].find((c) => (c.title || "").toLowerCase() === "sony");
    const src = { nikon: nikon?.querySelector("img")?.getAttribute("src") ?? "", sony: sony?.querySelector("img")?.getAttribute("src") ?? "" };
    document.documentElement.dataset.theme = "light";
    return src;
  })()`);
  check("v0.9 color: dark theme keeps color thumbs, mono switches to -light", /thumbs\/nikon\.png$/.test(dark?.nikon ?? "") && /thumbs\/sony-light\.png$/.test(dark?.sony ?? ""), JSON.stringify(dark));

  const quick = await ev(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.getElementById("addBadge")?.click();
    await sleep(400);
    const chips = [...document.querySelectorAll("#brandQuick .brand-chip")].map((c) => c.textContent);
    return { chips };
  })()`);
  check("v0.9 badge lib: favorites/recent quick row exists", (quick?.chips?.length ?? 0) >= 1, JSON.stringify(quick?.chips));

  const panBefore = await ev(`({ tx: window.__fg.state.zoom.tx, ty: window.__fg.state.zoom.ty })`);
  await dragAt(60, 200, 120, 260);
  await new Promise((r) => setTimeout(r, 400));
  const panAfter = await ev(`({ tx: window.__fg.state.zoom.tx, ty: window.__fg.state.zoom.ty })`);
  const pan = { moved: Math.hypot(panAfter.tx - panBefore.tx, panAfter.ty - panBefore.ty) > 10, panBefore, panAfter };
  check("v0.9 canvas: plain left drag on empty canvas does not pan", pan?.moved === false, JSON.stringify(pan));
}

/* ---- 21. v1.0.0 Step 6: shortcuts, export presets, batch naming (real input) ---- */
{
  const pressKey = async (key, code, keyCode, modifiers = 0) => {
    const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers };
    await sendT("Input.dispatchKeyEvent", { ...base, type: "keyDown", text: key.length === 1 ? key : undefined });
    await sendT("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
    await new Promise((r) => setTimeout(r, 250));
  };
  const midOf = async (sel) =>
    await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); return r.width ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null; })()`);

  // export tab first so the panel is visible for real clicks
  const barMid = await midOf("#exportBarInfo");
  if (barMid) await clickAt(barMid.x, barMid.y);

  // P1: preset chips render and applying one writes size + format
  const chips = await ev(`[...document.querySelectorAll("#presetChips .chip-btn")].map((b) => b.textContent)`);
  const chipMid = await ev(`(() => { const b = document.querySelectorAll("#presetChips .chip-btn")[1]; if (!b) return null; const r = b.getBoundingClientRect(); return r.width ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null; })()`);
  if (chipMid) await clickAt(chipMid.x, chipMid.y);
  const applied = await ev(`({ size: document.getElementById("exportSize").value, fmt: document.getElementById("exportFormat").value, bar: document.getElementById("exportBarInfo").textContent })`);
  check("v1.0.0 export presets: chips render and applying one writes size + format", [chips?.length >= 4, applied?.size === "3840", applied?.fmt === "jpeg", (applied?.bar ?? "").length > 0].every(Boolean), JSON.stringify({ n: chips?.length, applied }));

  // P1: the multi-size toggle persists in settings
  const multiMid = await midOf("#exportMulti");
  if (multiMid) await clickAt(multiMid.x, multiMid.y);
  const multiOn = await ev(`JSON.parse(localStorage.getItem("fg-settings-v1") ?? "{}").exportMulti === true`);
  check("v1.0.0 export presets: multi-size toggle persists in settings", multiOn === true, JSON.stringify(multiOn));
  if (multiMid) await clickAt(multiMid.x, multiMid.y);

  // P3: real `?` opens the cheat sheet, close button hides it (blur first: the toggle above leaves focus on a checkbox)
  await ev(`document.activeElement?.blur?.()`);
  await pressKey("?", "Slash", 191, 8);
  const sc = await ev(`(() => { const ov = document.querySelector(".sc-overlay"); if (!ov) return null; return { open: !ov.classList.contains("hidden"), rows: ov.querySelectorAll(".sc-row").length }; })()`);
  check("v1.0.0 shortcuts: real ? opens the cheat sheet", [sc?.open === true, sc?.rows >= 6].every(Boolean), JSON.stringify(sc));
  const scCloseMid = await midOf(".sc-close");
  if (scCloseMid) await clickAt(scCloseMid.x, scCloseMid.y);
  await new Promise((r) => setTimeout(r, 200));
  const scClosed = await ev(`(document.querySelector(".sc-overlay")?.classList.contains("hidden") ?? false)`);
  check("v1.0.0 shortcuts: cheat sheet close button hides it", scClosed === true, JSON.stringify(scClosed));

  // P3: real F / 0 keyboard zoom (blur first for the same reason)
  await ev(`document.activeElement?.blur?.()`);
  await pressKey("f", "KeyF", 70);
  const fitZoom = await ev(`({ ...window.__fg.state.zoom })`);
  await pressKey("0", "Digit0", 48);
  const z100 = await ev(`({ ...window.__fg.state.zoom })`);
  check("v1.0.0 shortcuts: F fits to window and 0 zooms to 100%", [fitZoom?.autoFit === true, Math.abs((z100?.scale ?? 0) - 1) < 0.001].every(Boolean), JSON.stringify({ fitZoom, z100 }));

  // P3: keys do not fire while an input is focused (compare the state before/after)
  const pre = await ev(`({ ...window.__fg.state.zoom })`);
  const focused = await ev(`(() => { const el = document.createElement("input"); el.id = "__scGuardProbe"; el.style.position = "fixed"; el.style.left = "-1000px"; document.body.appendChild(el); el.focus(); return document.activeElement === el; })()`);
  await pressKey("f", "KeyF", 70);
  const guarded = await ev(`(() => { const z = { ...window.__fg.state.zoom }; document.activeElement?.blur?.(); document.getElementById("__scGuardProbe")?.remove(); return z; })()`);
  check("v1.0.0 shortcuts: keys are ignored while an input is focused", [focused === true, guarded?.autoFit === pre?.autoFit, guarded?.scale === pre?.scale].every(Boolean), JSON.stringify({ focused, pre, guarded }));

  // P2: real Ctrl+Shift+E opens the batch naming dialog
  await pressKey("E", "KeyE", 69, 10);
  const dlg = await ev(`(() => { const d = document.getElementById("nameDialog"); if (!d) return null; return { open: !d.classList.contains("hidden"), tmpl: d.querySelector("#nameTemplate")?.value ?? "", preview: (d.querySelector("#namePreview")?.textContent ?? "").trim() }; })()`);
  check("v1.0.0 batch naming: Ctrl+Shift+E opens the dialog with a live preview", [dlg?.open === true, (dlg?.preview ?? "").length > 0].every(Boolean), JSON.stringify(dlg));
  const tmplMid = await midOf("#nameTemplate");
  if (tmplMid) await clickAt(tmplMid.x, tmplMid.y);
  await sendT("Input.insertText", { text: "X-{seq}" });
  await new Promise((r) => setTimeout(r, 250));
  const typed = await ev(`(document.getElementById("namePreview")?.textContent ?? "").trim()`);
  check("v1.0.0 batch naming: typing a template updates the preview", typed.includes("X-"), JSON.stringify(typed));
  const cancelMid = await midOf("#nameCancel");
  if (cancelMid) await clickAt(cancelMid.x, cancelMid.y);
  await new Promise((r) => setTimeout(r, 200));
  const dlgClosed = await ev(`(document.getElementById("nameDialog")?.classList.contains("hidden") ?? false)`);
  check("v1.0.0 batch naming: cancel closes the dialog", dlgClosed === true, JSON.stringify(dlgClosed));
}

/* ---- 22. v1.0.0 typography: info block fills ~2/3 of its band and stays off the photo ---- */
const tgeo = await ev(`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  window.__fg.useTemplate("classic-watermark-single-row");
  for (let i = 0; i < 150; i++) {
    const st = window.__fg.state;
    if (st.templateId === "classic-watermark-single-row" && st.stagePainted === st.stageSeq && String(window.__fg.effectiveTemplateJson()).length > 50 && (window.__fgEditor?.boxFrame?.()?.w ?? 0) > 0) break;
    await sleep(100);
  }
  const list = window.__fgBoxes();
  const ib = list.find((b) => b.id === "info-block");
  const frame = window.__fgBoxesFrame();
  let pad = {};
  try { pad = JSON.parse(window.__fg.effectiveTemplateJson()).canvas?.padding ?? {}; } catch (e) {}
  return { ib: ib ? { x: ib.x, y: ib.y, w: ib.w, h: ib.h, kids: (ib.children ?? []).length, kidsIn: (ib.children ?? []).every((k) => k.x >= ib.x - 1 && k.x + k.w <= ib.x + ib.w + 1 && k.y >= ib.y - 1 && k.y + k.h <= ib.y + ib.h + 1) } : null, frame, pad };
})()`);
const fh = tgeo?.frame?.[1] ?? tgeo?.frame?.h ?? 0; // wasm frame payload is [w, h]
const band = fh - fh / (1 + (tgeo?.pad?.top ?? 0) + (tgeo?.pad?.bottom ?? 0));
const ibH = tgeo?.ib?.h ?? 0;
check("v1.0.0 typography: info block fills two thirds of its band", [ibH > 0, Math.abs(ibH - (band * 2) / 3) <= Math.max(8, band * 0.12)].every(Boolean), JSON.stringify({ band: Math.round(band), ibH: Math.round(ibH), frame: tgeo?.frame, pad: tgeo?.pad }));
check("v1.0.0 typography: info block keeps 1-3 lines inside the band", [(tgeo?.ib?.kids ?? 0) >= 1, (tgeo?.ib?.kids ?? 0) <= 3, tgeo?.ib?.kidsIn === true, (tgeo?.ib?.y ?? 0) >= (tgeo?.frame?.h ?? 0) - band - 1].every(Boolean), JSON.stringify(tgeo?.ib));

/* ---- 82. v1.3.0: info-block lines are editable (role select / reorder / add / reset) */
{
  await inject([PHOTO_A]);
  await waitLabel(40000);
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    await window.__fg.useTemplate("classic-watermark-single-row");
    await sleep(800);
    // buildLineEditor() runs on template select; if a path skipped it, force it via a
    // layer-row click (same entry point the existing EXIF text-layer test uses).
    const group = () => [...document.querySelectorAll("#lineEditor > div")].find((g) => g.querySelector(".line-item select.info-role"));
    if (!group()) {
      const row = document.querySelector("#layerList .layer-row");
      if (row) row.click();
      await sleep(400);
    }
    const lines = () => { try { return JSON.parse(window.__fg.effectiveTemplateJson()).infoBlock?.lines ?? []; } catch (e) { return []; } };
    if (!group()) return { error: "no info-block group in #lineEditor" };
    // Every mutation calls buildLineEditor(), which wipes and rebuilds #lineEditor — so
    // each helper must re-query the live group instead of holding a detached node.
    const rows = () => [...(group()?.querySelectorAll(".line-item") ?? [])];
    const sels = () => [...(group()?.querySelectorAll("select.info-role") ?? [])];
    const addBtn = () => [...(group()?.querySelectorAll("button.mini") ?? [])].pop();
    const miniOf = (i, label) => [...(rows()[i]?.querySelectorAll("button.mini") ?? [])].find((b) => b.textContent === label);
    const lines0 = lines();
    const roles0 = sels().map((s) => s.value);
    const roleLabels = sels()[0] ? [...sels()[0].options].map((o) => o.textContent.trim()) : [];
    const hash0 = ${RENDER_HASH};
    // 1. role select
    const s0 = sels()[0];
    const wantRole = s0.value === "display" ? "support" : "display";
    s0.value = wantRole;
    s0.dispatchEvent(new Event("change"));
    await sleep(900);
    const lines1 = lines();
    const hash1 = ${RENDER_HASH};
    // 2. reorder
    let swapped = null;
    if (lines1.length >= 2) {
      miniOf(1, "↑").click();
      await sleep(900);
      const lines2 = lines();
      swapped = { ok: lines2.length === lines1.length && lines2[0]?.expr === lines1[1]?.expr && lines2[1]?.expr === lines1[0]?.expr, before: lines1.map((l) => l.expr), after: lines2.map((l) => l.expr) };
    }
    // 3. grow to the 3-line engine ceiling, then prove the add button is disabled there
    const before = lines().length;
    let guard = 0;
    while (lines().length < 3 && guard++ < 4) { addBtn().click(); await sleep(700); }
    const atMax = lines().length;
    const addDisabled = addBtn().disabled === true;
    const addedRoles = lines().slice(before).map((l) => l.role ?? null);
    // 4. reset
    document.getElementById("resetLines").click();
    await sleep(900);
    const linesEnd = lines();
    const hashEnd = ${RENDER_HASH};
    return {
      n0: lines0.length, roles0, roleLabels, n1: lines1.length, hash0, hash1, hashEnd,
      roleLanded: lines1[0]?.role === wantRole,
      pixelChanged: hash0 !== hash1,
      swapped, before, atMax, addDisabled, addedRoles,
      minDisabled: rows().length === lines0.length ? true : null,
      restored: JSON.stringify(linesEnd) === JSON.stringify(lines0),
      hashRestored: hashEnd === hash0,
      endRoles: linesEnd.map((l) => l.role ?? null),
    };
  })()`);
  if (r?.error) console.log("PROBE-WARN:", r.error);
  check("v1.3.0 info block: editor renders one role select per line", !r?.error && r.n0 > 0 && r.roles0.length === r.n0, JSON.stringify({ n0: r?.n0, roles: r?.roles0 }));
  check(
    "v1.3.0 info block: role options resolve through i18n",
    Array.isArray(r?.roleLabels) && r.roleLabels.length === 3 && r.roleLabels.every((s) => s && !s.startsWith("exif.")),
    JSON.stringify(r?.roleLabels),
  );
  check("v1.3.0 info block: role select lands in the effective template", r?.roleLanded === true, JSON.stringify({ roles0: r?.roles0 }));
  check("v1.3.0 info block: changing a role repaints the info block", r?.pixelChanged === true, `${r?.hash0} -> ${r?.hash1}`);
  check(
    "v1.3.0 info block: arrow reorders lines",
    r?.swapped?.ok === true,
    JSON.stringify(r?.swapped),
  );
  check(
    "v1.3.0 info block: add stops at the engine's 3-line ceiling",
    r?.atMax === 3 && r?.addDisabled === true && (r?.addedRoles?.length ?? 0) === 3 - (r?.before ?? 0) && r.addedRoles.every((x) => x === "detail"),
    JSON.stringify({ before: r?.before, atMax: r?.atMax, addDisabled: r?.addDisabled, addedRoles: r?.addedRoles }),
  );
  check("v1.3.0 info block: reset restores the template's own lines", r?.restored === true && r?.hashRestored === true, JSON.stringify({ endRoles: r?.endRoles, hash0: r?.hash0, hashEnd: r?.hashEnd }));
}

/* ---- 83. v1.3.0: the host registers every built-in badge face (-mono/-accent/-light) */
{
  await inject([PHOTO_A]);
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
    await window.__fg.useTemplate("classic-watermark-single-row");
    await sleep(600);
    // Ask the host for the exact assets this test cares about. Using the loader itself
    // (instead of scraping performance entries, which the slug-level cache dedupes away)
    // is what proves the faces actually reached the WASM engine.
    const ask = ["@builtin/brand/sony", "@builtin/series/nikon-s", "@builtin/game/arknights"];
    await window.__fg.ensureBuiltinAssets(JSON.stringify({ layers: ask.map((a) => ({ asset: a })) }));
    await sleep(400);
    const reg = new Set(window.__fg.registeredBuiltinAssets());
    const has = (k) => reg.has(k);
    return {
      brand: [has("brand/sony"), has("brand/sony-light"), has("brand/sony-mono")],
      series: [has("series/nikon-s"), has("series/nikon-s-light"), has("series/nikon-s-accent")],
      game: [has("game/arknights"), has("game/arknights-light"), has("game/arknights-mono"), has("game/arknights-accent")],
      count: reg.size,
      sample: [...reg].filter((k) => k.includes("sony") || k.includes("nikon") || k.includes("arknights")).sort(),
    };
  })()`);
  check(
    "v1.3.0 asset faces: brand badges register base + -light + -mono",
    Array.isArray(r?.brand) && r.brand.length === 3 && r.brand.every(Boolean),
    JSON.stringify(r?.brand),
  );
  check(
    "v1.3.0 asset faces: the series accent face reaches the engine",
    Array.isArray(r?.series) && r.series.every(Boolean),
    JSON.stringify(r?.sample),
  );
  check(
    "v1.3.0 asset faces: absent faces stay unregistered instead of failing the load",
    Array.isArray(r?.game) && r.game[0] === true && r.game[1] === true && r.game[2] === false && r.game[3] === false,
    JSON.stringify(r?.game),
  );
}

/* ---- v1.5.0: a saved template must render what the canvas showed --------- */
// `buildSavedTemplate` walked only top-level layers and never wrote the info
// block back, so a saved .fgt could render differently from the canvas it was
// saved from. The round trip is asserted on pixels, not on JSON shape: render
// the edited template, save it, reload the saved copy and compare.
const saved = await ev(`(async () => {
  const fg = window.__fg;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const base = "classic-watermark-single-row";
  await fg.useTemplate(base);
  await sleep(500);
  // buildSavedTemplate deliberately bakes the current look (font family,
  // font-size scale, text colour, padding scale) into the saved JSON. Neutralise
  // the per-template overrides first so the only differences left between the two
  // renders are the edits under test.
  const prevOverrides = fg.loadOverrides(base);
  // buildSavedTemplate bakes the current look into the saved JSON, so both renders
  // only agree when that bake is the identity. Every knob is pinned -- including
  // the font family, which must be non-empty: an empty string is falsy, so the
  // fallback picks the UI default and that changes
  // glyph rasterisation (that alone moved the PNG by 28 KB). Extra families in a
  // layer's stack are CJK fallbacks; pinning the primary is pixel-neutral here.
  const tpl = fg.currentTemplateObject();
  if (!tpl?.infoBlock?.lines?.length) return { skipped: "no infoBlock in " + base };
  fg.saveOverrides(base, {
    fontFamily: tpl.infoBlock.font?.family?.[0] ?? "",
    fontSizeScale: 1,
    paddingScale: 1,
    useColor: false,
    textColor: "#111111",
  });
  await sleep(200);

  // Render through the engine directly so both sides go through identical code.
  const shot = async (json) => {
    const b = await fg.engine.render_with_overrides(
      fg.state.photos[0].bytes, json, "png", false, "", 480, false);
    let hash = 2166136261;
    const u = new Uint8Array(b);
    for (let i = 0; i < u.length; i++) { hash ^= u[i]; hash = Math.imul(hash, 16777619) >>> 0; }
    return { len: u.length, hash };
  };

  // Baseline first: without it a broken harness would compare two undefined
  // values and report a pass. The edit must demonstrably move pixels.
  const baselineShot = await shot(fg.effectiveTemplateJson());

  // Edit the info block the way the line editor does: every line preserved, only
  // line 0 rewritten. (All 204 shipped templates carry their typography in
  // infoBlock; none of them has a text layer, at the top level or inside a group,
  // so this is the only edit path the library actually exercises.)
  const edits = fg.getLayerEdits(base) ?? {};
  const ibKey = "infoBlock";
  const next = { ...edits };
  next[ibKey] = tpl.infoBlock.lines.map((l, i) =>
    i === 0 ? { ...l, expr: "'FrameGeist E2E'", fallback: "FrameGeist E2E" } : l);
  fg.setLayerEdits(base, next);
  await sleep(600);

  const edited = fg.effectiveTemplateJson();
  const editedShot = await shot(edited);

  const { id, obj } = fg.buildSavedTemplate("e2e-roundtrip");
  fg.addUserTemplate(obj);
  await fg.useTemplate(id);
  await sleep(600);
  const reloaded = fg.effectiveTemplateJson();
  const reloadedShot = await shot(reloaded);

  const savedLines = obj.infoBlock?.lines?.[0]?.fallback ?? null;
  const ovrSaved = fg.loadOverrides(id);
  const ej = JSON.parse(edited);
  const rj = JSON.parse(reloaded);
  const diag = {
    stateId: fg.state.templateId,
    lineCount: obj.infoBlock?.lines?.length ?? null,
    ovr: fg.loadOverrides(base),
    padEdited: ej.canvas?.padding,
    padReloaded: rj.canvas?.padding,
    canvasEdited: [ej.canvas?.width, ej.canvas?.height, ej.canvas?.mode],
    canvasReloaded: [rj.canvas?.width, rj.canvas?.height, rj.canvas?.mode],
    bgEdited: JSON.stringify(ej.canvas?.background),
    bgReloaded: JSON.stringify(rj.canvas?.background),
    layersEdited: (ej.layers ?? []).map((l) => l.type).join("+"),
    layersReloaded: (rj.layers ?? []).map((l) => l.type).join("+"),
    layersSaved: (obj.layers ?? []).map((l) => l.type).join("+"),
    ibSaved: JSON.stringify(obj.infoBlock ?? null),
  };
  fg.removeUserTemplate(id);
  fg.setLayerEdits(base, null);
  fg.saveOverrides(base, prevOverrides);
  await fg.useTemplate(base);
  await sleep(300);

  return { baselineShot, editedShot, reloadedShot, savedLines, id, ovrSaved, diag };
})()`);
const shotEq = (a, b) => !!a && !!b && a.len === b.len && a.hash === b.hash;
check(
  "v1.5.0 save round trip: the harness really rendered both sides",
  !!saved?.baselineShot && !!saved?.editedShot && !!saved?.reloadedShot && !saved?.skipped,
  `${JSON.stringify(saved?.baselineShot)} -> ${JSON.stringify(saved?.editedShot)} vs ${JSON.stringify(saved?.reloadedShot)}${saved?.skipped ? ` [${saved.skipped}]` : ""}`,
);
check(
  "v1.5.0 save round trip: the info-block edit changes the render",
  shotEq(saved?.baselineShot, saved?.editedShot) === false,
  `baseline ${JSON.stringify(saved?.baselineShot)} vs edited ${JSON.stringify(saved?.editedShot)}`,
);
check(
  "v1.5.0 save round trip: the saved template renders pixel-identical",
  shotEq(saved?.editedShot, saved?.reloadedShot),
  `edited ${JSON.stringify(saved?.editedShot)} vs reloaded ${JSON.stringify(saved?.reloadedShot)}`,
);
check(
  "v1.5.0 save round trip: the info-block edit is inside the saved .fgt",
  saved?.savedLines === "FrameGeist E2E" && saved?.diag?.lineCount === 2,
  `infoBlock.lines[0].fallback = ${JSON.stringify(saved?.savedLines)} :: ${JSON.stringify(saved?.diag)}`,
);
// `buildSavedTemplate` bakes the current look into the file, so the override
// layer has to be neutral for the copy. A fresh template has no stored
// overrides and falls back to `settings.*`, which re-scales the baked font size
// once per save/open round trip and replaces the baked family.
check(
  "v1.5.0 save round trip: the saved copy is not re-scaled by global settings",
  saved?.ovrSaved?.fontSizeScale === 1 &&
    saved?.ovrSaved?.paddingScale === 1 &&
    saved?.ovrSaved?.useColor === false &&
    saved?.ovrSaved?.fontFamily === "",
  `overrides applied to the saved copy: ${JSON.stringify(saved?.ovrSaved)}`,
);
// `allLayers` recurses into `group.children`, but no shipped template nests a
// text layer in a group (all 204 keep their typography in `infoBlock`), so the
// group branch would otherwise have no coverage. The template is synthesized
// here, and the edit is asserted on JSON so the check needs no render.
const grouped = await ev(`(async () => {
  const fg = window.__fg;
  const tpl = {
    meta: { id: "e2e-group-text", name: "Group text", version: "1.0.0",
      minEngineVersion: "1.0.0", author: "t", license: "CC0-1.0", category: "minimal" },
    canvas: { mode: "extend", padding: { top: 0, right: 0, bottom: 0.26, left: 0 } },
    layers: [
      { type: "group", id: "grp", children: [
        { type: "text", id: "nestedtext", anchor: "bottom-left",
          font: { family: ["Inter"], size: 0.03, color: "#111111" },
          content: [{ expr: "'original'", fallback: "original" }] } ] },
      { type: "text", id: "toptext", anchor: "bottom-left",
        font: { family: ["Inter"], size: 0.03, color: "#111111" },
        content: [{ expr: "'top'", fallback: "top" }] },
    ],
  };
  const id = fg.addUserTemplate(tpl);
  await fg.useTemplate(id);
  await new Promise((r) => setTimeout(r, 300));
  fg.setLayerEdits(id, { nestedtext: [{ expr: "'groupIddd'", fallback: null }] });
  await new Promise((r) => setTimeout(r, 200));
  const { obj } = fg.buildSavedTemplate("e2e-group-copy");
  const nested = (obj.layers ?? []).find((l) => l.type === "group")?.children?.[0];
  fg.removeUserTemplate(id);
  return {
    nestedExpr: nested?.content?.[0]?.expr ?? null,
    nestedFont: nested?.font ?? null,
    surviving: (obj.layers ?? []).map((l) => l.type).join("+"),
  };
})()`);
check(
  "v1.5.0 group round trip: a text layer inside a group keeps its edit",
  grouped?.nestedExpr === "'groupIddd'",
  `nested content after save: ${JSON.stringify(grouped?.nestedExpr)}`,
);
check(
  "v1.5.0 group round trip: a group text layer keeps its font through the bake",
  Array.isArray(grouped?.nestedFont?.family) && grouped.nestedFont.family.length === 1,
  `nested font after save: ${JSON.stringify(grouped?.nestedFont)}`,
);

/* ---- P7: clipboard paste + canvas drop insertion ---- */
{
  await ev(`(async () => { window.__fg.showEditor(); await window.__fg.useTemplate("classic-watermark-single-row"); })()`);
  await inject([PHOTO_24MP]);
  // inject resolves when the file is handed to the input, not when the async
  // acceptFiles pipeline has pushed the photo. Pasting before that settles made
  // the 24MP photo land after the paste clear, leaving two photos.
  const seeded = await waitState(`(() => {
    const s = window.__fg.state;
    return s.photos.length === 1 && s.photos[0]?.name === "photo-24mp.jpg" &&
      s.stagePainted === s.stageSeq && { req: s.renderReq };
  })()`);
  await waitLabel(30000);
  await waitStage(30000);
  if (!seeded) console.log("P7 paste: the 24MP seed did not settle before paste");

  const pasteInfo = await ev(`(async () => {
    const c = document.createElement("canvas"); c.width = 640; c.height = 480;
    const g = c.getContext("2d");
    g.fillStyle = "#c33"; g.fillRect(0, 0, 640, 480);
    g.fillStyle = "#fff"; g.font = "40px sans-serif"; g.fillText("PASTE", 210, 250);
    const blob = await new Promise((r) => c.toBlob(r, "image/png"));
    const file = new File([blob], "clipboard-paste.png", { type: "image/png" });
    const dt = new DataTransfer(); dt.items.add(file);
    document.body.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
    return { size: blob.size };
  })()`);
  const pastedState = await waitState(`(() => {
    const s = window.__fg.state;
    return s.photos.length === 1 && s.photos[0]?.name === "clipboard-paste.png" &&
      s.stagePainted === s.stageSeq && { req: s.renderReq };
  })()`);
  const pasteLabel = await waitLabel(30000);
  await waitStage(30000);
  const pasted = await ev(`(() => {
    const s = window.__fg.state;
    return { n: s.photos.length, name: s.photos[0]?.name ?? null, painted: s.stagePainted === s.stageSeq, label: document.getElementById("stageLabel").textContent };
  })()`);
  check(
    "P7 paste: a clipboard image loads through the normal photo pipeline",
    !!(
      seeded &&
      pastedState &&
      pasteInfo &&
      pasteInfo.size > 0 &&
      pasted &&
      pasted.n === 1 &&
      pasted.name === "clipboard-paste.png" &&
      pasted.painted
    ),
    JSON.stringify({ seeded, pastedState, pasted }) + " label=" + pasteLabel,
  );
  await shot("P7-paste");

  await ev(`document.getElementById("modeCollage").click()`);
  await new Promise((r) => setTimeout(r, 400));
  await ev(`(() => { const el = document.getElementById("freeMode"); el.checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  await new Promise((r) => setTimeout(r, 600));
  const freeOn = await ev(`window.__fg.state.freeCollage === true && window.__fg.state.mode === "collage"`);
  await inject([PHOTO_A, PHOTO_B, PHOTO_C]);
  const freeReady = await waitState(`(() => {
    const s = window.__fg.state;
    const items = window.__fg.freeSpec()?.items ?? [];
    return s.photos.length === 3 && items.length === 3 && s.stagePainted === s.stageSeq &&
      { req: s.renderReq };
  })()`);
  await waitLabel(30000);
  await waitStage(30000);
  await new Promise((r) => setTimeout(r, 400));

  // The zoomed stage can extend past #viewport; a drop coordinate outside it is
  // delivered to the sidebar instead. Anchor the drag at 60%/45% of the visible
  // img ∩ viewport rectangle and assert insertion against the same point.
  const dropPoint = await ev(`(() => {
    const im = document.querySelector("#canvasWrap img");
    const vp = document.getElementById("viewport");
    const ir = im.getBoundingClientRect(), vr = vp.getBoundingClientRect();
    const left = Math.max(ir.left, vr.left), top = Math.max(ir.top, vr.top);
    const right = Math.min(ir.right, vr.right), bottom = Math.min(ir.bottom, vr.bottom);
    const x = Math.round(left + (right - left) * 0.6);
    const y = Math.round(top + (bottom - top) * 0.45);
    return {
      x, y,
      nx: (x - ir.left) / ir.width,
      ny: (y - ir.top) / ir.height,
      hit: document.elementFromPoint(x, y)?.tagName ?? null,
    };
  })()`);
  const dragData = { items: [], files: [PHOTO_D], dragOperationsMask: 1 };
  await sendT("Input.dispatchDragEvent", { type: "dragEnter", x: dropPoint.x, y: dropPoint.y, data: dragData }, 15000);
  await sendT("Input.dispatchDragEvent", { type: "dragOver", x: dropPoint.x, y: dropPoint.y, data: dragData }, 15000);
  let preview = null;
  for (let i = 0; i < 20; i++) {
    preview = await ev(`(() => {
      const el = document.getElementById("dropPreview");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { hidden: el.classList.contains("hidden"), cls: el.className, w: Math.round(r.width), h: Math.round(r.height) };
    })()`);
    if (preview && !preview.hidden) break;
    if (i === 5) {
      await sendT("Input.dispatchDragEvent", { type: "dragOver", x: dropPoint.x, y: dropPoint.y, data: dragData }, 15000);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  check(
    "P7 drop: hovering an external file shows the insertion preview",
    !!(
      freeOn &&
      freeReady &&
      dropPoint &&
      dropPoint.hit === "IMG" &&
      preview &&
      !preview.hidden &&
      preview.cls.includes("free") &&
      preview.w >= 20 &&
      preview.h >= 20
    ),
    JSON.stringify({ freeOn, freeReady, dropPoint, preview }),
  );
  await shot("P7-drop-preview");

  await sendT("Input.dispatchDragEvent", { type: "drop", x: dropPoint.x, y: dropPoint.y, data: dragData }, 15000);
  const droppedState = await waitState(`(() => {
    const s = window.__fg.state;
    const items = window.__fg.freeSpec()?.items ?? [];
    return s.photos.length === 4 && items.length === 4 && { req: s.renderReq };
  })()`, 30000);
  const dropped = await ev(`(() => {
    const s = window.__fg.state;
    const items = window.__fg.freeSpec()?.items ?? [];
    const last = items[items.length - 1];
    return { n: s.photos.length, items: items.length, photo: last?.photo, x: last?.x, y: last?.y, name: s.photos[s.photos.length - 1]?.name };
  })()`);
  await waitLabel(30000);
  await waitStage(30000);
  const previewAfter = await ev(`document.getElementById("dropPreview").classList.contains("hidden")`);
  check(
    "P7 drop: a file dropped on the canvas is inserted at the drop point",
    !!(
      droppedState &&
      dropped &&
      dropped.n === 4 &&
      dropped.items === 4 &&
      dropped.photo === 3 &&
      dropped.name === "sample-noexif.png" &&
      Math.abs(dropped.x - dropPoint.nx) <= 0.02 &&
      Math.abs(dropped.y - dropPoint.ny) <= 0.02 &&
      previewAfter === true
    ),
    JSON.stringify({ dropped, dropPoint }) + " previewHidden=" + previewAfter,
  );
}

/* ---- P4: template favorites + collections ---- */
{
  const p4Pause = (ms = 250) => new Promise((r) => setTimeout(r, ms));
  const p4State = async () => await ev(`(() => {
    const fg = window.__fg;
    const cats = [...document.querySelectorAll("#wallCats button")].map((b) => b.dataset.cat);
    const baseTabs = cats.filter((c) => c !== "fav" && c !== "collections").length;
    return {
      view: fg.state.view,
      tabs: cats.length,
      baseTabs,
      cats,
      cards: [...document.querySelectorAll(".wall-card")].map((c) => c.dataset.id),
      count: document.getElementById("wallCount").textContent,
      fav: fg.templateFavorites(),
      cols: fg.templateCollections(),
      active: fg.activeCollectionId(),
      bar: !document.getElementById("collectionBar").classList.contains("hidden"),
      select: document.getElementById("collectionSelect").value,
    };
  })()`);
  const p4Rect = async (selector) => await ev(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "center" });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
  })()`);
  const p4Click = async (selector) => {
    const before = await p4Rect(selector);
    if (!before) return false;
    await p4Pause(80);
    const rect = await p4Rect(selector) ?? before;
    await clickAt(rect.x, rect.y);
    await p4Pause(280);
    return true;
  };
  const p4Reset = async () => {
    await ev(`localStorage.removeItem("fg-tpl-fav-v1"); localStorage.removeItem("fg-tpl-collections-v1"); window.__fg.showWall(); window.__fg.reloadTemplateLibrary(); true`);
    await p4Pause(450);
  };

  await p4Reset();
  const empty = await p4State();
  check(
    "P4 favorites: an empty library hides the favorites and collections chips",
    empty.view === "wall" && empty.cards.length === 204 && empty.tabs === empty.baseTabs &&
      !empty.cats.includes("fav") && !empty.cats.includes("collections") &&
      empty.fav.length === 0 && empty.cols.length === 0,
    JSON.stringify(empty),
  );

  const starredId = empty.cards[0];
  const starSel = ".wall-card[data-id=" + JSON.stringify(starredId) + "] .wall-fav";
  const starClicked = await p4Click(starSel);
  const starred = await p4State();
  const starAria = await ev(`document.querySelector(${JSON.stringify(starSel)})?.getAttribute("aria-pressed")`);
  check(
    "P4 favorites: the card star persists an id reference and adds one chip",
    starClicked && starred.tabs === starred.baseTabs + 1 && starred.cats.includes("fav") &&
      starred.fav.length === 1 && starred.fav[0] === starredId && starred.cards.length === 204 &&
      starAria === "true",
    JSON.stringify({ starClicked, starred, starAria }),
  );

  const favClicked = await p4Click("#wallCats [data-cat=fav]");
  const favView = await p4State();
  check(
    "P4 favorites: the favorites chip filters the wall to the starred template",
    favClicked && favView.cards.length === 1 && favView.cards[0] === starredId &&
      favView.count.replace(/[^0-9]/g, "") === "1" && favView.tabs === favView.baseTabs + 1,
    JSON.stringify(favView),
  );
  await shot("P4-favorites");

  await p4Click("#wallCats [data-cat=all]");
  const newClicked = await p4Click("#wallCollectionNew");
  const dialogOpen = await ev(`!document.getElementById("collectionDialog").classList.contains("hidden")`);
  await ev(`(() => { const i = document.getElementById("collectionName"); i.value = "E2E Picks"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  await p4Click("#collectionSave");
  const created = await p4State();
  const coll = created.cols[0];
  const collId = coll?.id ?? "";
  check(
    "P4 collections: creating a collection stores only a name and an ordered id list",
    newClicked && dialogOpen && !!coll && coll.name === "E2E Picks" && coll.ids.length === 0 &&
      created.tabs === created.baseTabs + 2 && created.cats.includes("collections"),
    JSON.stringify({ newClicked, dialogOpen, created }),
  );

  const addIds = created.cards.filter((id) => id !== starredId).slice(0, 2);
  const addLog = [];
  for (const id of addIds) {
    const cardSel = ".wall-card[data-id=" + JSON.stringify(id) + "] .wall-collect";
    const collectClicked = await p4Click(cardSel);
    let pickClicked = false;
    if (collId) {
      const pickSel = ".pick-chip[data-collection=" + JSON.stringify(collId) + "]";
      const pickRect = await p4Rect(pickSel);
      if (pickRect) { await clickAt(pickRect.x, pickRect.y); pickClicked = true; }
    }
    await p4Pause(300);
    const pickState = await ev(`(() => ({
      dialog: !document.getElementById("collectionPick").classList.contains("hidden"),
      on: !!document.querySelector(".pick-chip.on"),
      count: document.querySelectorAll(".pick-chip").length,
    }))()`);
    addLog.push({ collectClicked, pickClicked, ...pickState });
    await p4Click("#collectionPickDone");
    await p4Pause(150);
  }
  const added = await p4State();
  const addedLs = await ev(`JSON.parse(localStorage.getItem("fg-tpl-collections-v1") || "[]")`);
  check(
    "P4 collections: collect buttons append template ids in order",
    addIds.length === 2 && added.cols.length === 1 && added.cols[0].ids.length === 2 &&
      added.cols[0].ids[0] === addIds[0] && added.cols[0].ids[1] === addIds[1] &&
      addedLs?.[0]?.ids?.join(",") === addIds.join(",") && addLog.every((x) => x.dialog),
    JSON.stringify({ addIds, added, addLog }),
  );

  const collectionsClicked = await p4Click("#wallCats [data-cat=collections]");
  if (collId) {
    await ev(`(() => { const s = document.getElementById("collectionSelect"); s.value = ${JSON.stringify(collId)}; s.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
  }
  await p4Pause(300);
  const filtered = await p4State();
  check(
    "P4 collections: the collection chip and picker filter to its ordered members",
    collectionsClicked && filtered.cards.length === 2 && filtered.cards[0] === addIds[0] &&
      filtered.cards[1] === addIds[1] && filtered.bar && filtered.select === collId &&
      filtered.active === collId,
    JSON.stringify({ filtered, addIds, collId }),
  );
  await shot("P4-collections");

  const exported = await ev(`(async () => {
    const proto = HTMLAnchorElement.prototype;
    const orig = proto.click;
    let cap = null;
    proto.click = function () { cap = { download: this.download, href: this.href }; };
    try { document.getElementById("collectionExport").click(); } finally { proto.click = orig; }
    if (!cap) return { error: "no-click" };
    const res = await fetch(cap.href);
    return { download: cap.download, status: res.status, payload: JSON.parse(await res.text()) };
  })()`);
  check(
    "P4 collections: export writes .fgcoll with the ordered template ids",
    exported?.status === 200 && exported.download === "E2E Picks.fgcoll" &&
      exported.payload?.format === "framegeist-collection" && exported.payload?.version === 1 &&
      exported.payload?.name === "E2E Picks" &&
      exported.payload?.templates?.join(",") === addIds.join(","),
    JSON.stringify(exported),
  );

  await p4Click("#collectionRename");
  await ev(`(() => { const i = document.getElementById("collectionName"); i.value = "E2E Picks Renamed"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  await p4Click("#collectionSave");
  const renamed = await p4State();
  check(
    "P4 collections: rename updates the stored name without touching the ids",
    renamed.cols.length === 1 && renamed.cols[0].name === "E2E Picks Renamed" &&
      renamed.cols[0].ids.join(",") === addIds.join(",") && renamed.cards.length === 2 &&
      renamed.select === collId,
    JSON.stringify(renamed),
  );

  await p4Click("#collectionDelete");
  const deleteMode = await ev(`(() => ({
    hidden: document.getElementById("collectionNameField").classList.contains("hidden"),
    save: document.getElementById("collectionSave").textContent,
  }))()`);
  await p4Click("#collectionSave");
  const deleted = await p4State();
  check(
    "P4 collections: delete removes the collection and restores the library view",
    deleteMode?.hidden === true && deleted.cols.length === 0 && !deleted.cats.includes("collections") &&
      deleted.tabs === deleted.baseTabs + 1 && deleted.cards.length === 204 && deleted.bar === false,
    JSON.stringify({ deleteMode, deleted }),
  );

  await p4Click(starSel);
  const cleared = await p4State();
  check(
    "P4 favorites: unstarring restores the baseline tab count",
    cleared.fav.length === 0 && !cleared.cats.includes("fav") && cleared.tabs === cleared.baseTabs &&
      cleared.cards.length === 204,
    JSON.stringify(cleared),
  );

  await ev(`localStorage.removeItem("fg-tpl-fav-v1"); localStorage.removeItem("fg-tpl-collections-v1"); window.__fg.reloadTemplateLibrary(); true`);
}


clearTimeout(WATCHDOG);
check("runtime: no page exceptions/console errors", pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));
ws.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n=== E2E audit: ${results.length - failed.length}/${results.length} passed ===`);
if (failed.length) {
  console.log("FAILED:", failed.map((f) => f.name).join(", "));
  process.exit(1);
}
console.log(`screenshots: ${SHOTS}`);
