// P5 brand kit E2E: "apply a brand kit → export" on the real web shell.
//
// Prereq (isolated headless Edge + local server, see AGENTS.md):
//   node tools/serve.mjs 8350
//   msedge --headless=new --remote-debugging-port=9241 \
//     --user-data-dir=target/edge-cdp-profile --no-first-run \
//     http://localhost:8350/web/
//   $env:FG_CDP_PORT=9241; node tools/e2e-brand-kit.mjs
//
// The script seeds legacy brand-kit/settings shapes, drives the settings panel,
// uploads a real logo file through the file input, exports the JPEG, and proves
// the kit landed by finding the logo's magenta pixels in the exported pixels.
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve as pathResolve, join } from "node:path";
import { deflateSync } from "node:zlib";

const SHOTS = process.argv[2] ?? "target/brandkit-shots";
mkdirSync(SHOTS, { recursive: true });
const CDP_PORT = process.env.FG_CDP_PORT ?? "9241";
const APP_URL = process.env.FG_APP_URL ?? "http://localhost:8350/web/";
const PHOTO = pathResolve("templates/assets/test-photos/sample-landscape.jpg");
const TEMPLATE = "classic-watermark-single-row";

/* ---------------------------------------------------- logo fixture (magenta) */
function makeLogoPng(path, size = 64) {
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
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  let o = 0;
  for (let y = 0; y < size; y++) {
    raw[o++] = 0;
    for (let x = 0; x < size; x++) {
      raw[o++] = 255; raw[o++] = 0; raw[o++] = 255; raw[o++] = 255;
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
const LOGO = makeLogoPng(pathResolve(join(SHOTS, "fixture-logo.png")));

/* --------------------------------------------------------------- CDP plumbing */
const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
const isAppUrl = (t) => /localhost|127\.0\.0\.1|tauri\.localhost|framegeist/i.test(t.url);
const candidates = [
  ...list.filter((t) => t.type === "page" && isAppUrl(t) && !/\/sw\.js(\?|$)/.test(t.url)),
  ...list.filter((t) => t.type === "page" && !isAppUrl(t) && !/^edge:/.test(t.url)),
];
if (!candidates.length) {
  console.error(`no usable page target on ${CDP_PORT}; start the isolated headless Edge first.`);
  process.exit(2);
}
const page = candidates[0];
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
const pageErrors = [];
const send = (method, params) => new Promise((res) => {
  const mid = ++id;
  const timer = setTimeout(() => {
    if (!pending.has(mid)) return;
    pending.delete(mid);
    res({ error: { message: `CDP timeout: ${method}` } });
  }, 60000);
  pending.set(mid, (result) => { clearTimeout(timer); res(result); });
  ws.send(JSON.stringify({ id: mid, method, params: params ?? {} }));
});
const sendT = (method, params, ms = 30000) =>
  Promise.race([send(method, params), new Promise((res) => setTimeout(() => res({}), ms))]);
// Node's WebSocket occasionally glues two CDP documents into one message; a
// plain JSON.parse then drops both responses and the script waits forever.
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
      const text = JSON.stringify(m.params.exceptionDetails).slice(0, 400);
      pageErrors.push(text);
      console.log("PAGE-EXC:", text);
    }
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      const text = m.params.args.map((a) => a.value ?? a.description).join(" ").slice(0, 300);
      pageErrors.push(text);
      console.log("CONSOLE-ERR:", text);
    }
  }
};
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; setTimeout(rej, 5000); });
await send("Runtime.enable");
await send("Page.enable");
await send("DOM.enable");
await send("Network.enable").catch(() => {});
await send("Network.setCacheDisabled", { cacheDisabled: true }).catch(() => {});
await send("Page.setBypassServiceWorker", { bypass: true }).catch(() => {});
await send("Network.setBypassServiceWorker", { bypass: true }).catch(() => {});
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

const ev = async (expr) => {
  const r = await Promise.race([
    send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }),
    new Promise((res) => setTimeout(() => res({ timeout: true }), 90000)),
  ]);
  if (r?.timeout) { console.log("EVAL-TIMEOUT:", String(expr).slice(0, 140)); return undefined; }
  if (r?.exceptionDetails) {
    console.log("EVAL-THREW:", String(expr).slice(0, 140), "->", r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return undefined;
  }
  return r?.result?.value;
};
const waitFor = async (expr, timeoutMs = 30000, step = 200) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await ev(expr);
    if (v) return v;
    await new Promise((r) => setTimeout(r, step));
  }
  return null;
};
const waitBoot = async () => waitFor('!!(window.__fg && window.__fg.state.engine && window.__bootMs)', 60000);
const waitRender = async (prev) => waitFor(`window.__fg.state.renderDone > ${prev} && window.__fg.state.view === "editor"`, 90000);
const inject = async (files, selector) => {
  await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 15000);
  const handle = await sendT("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(selector)})` });
  const objectId = handle?.result?.objectId;
  if (!objectId) throw new Error(`${selector} not found`);
  const r = await sendT("DOM.setFileInputFiles", { files, objectId });
  if (r?.error) throw new Error(`setFileInputFiles(${selector}): ${r.error.message}`);
};
const shot = async (name) => {
  const r = await sendT("Page.captureScreenshot", { format: "png" }, 60000);
  if (r?.data) writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(r.data, "base64"));
};

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const step = (name) => console.log(`STEP ${name}`);
const WATCHDOG = setTimeout(() => {
  console.log(results.map((r) => `${r.ok ? "PASS" : "FAIL"} ${r.name}`).join("\n"));
  console.log("WATCHDOG: brand-kit E2E exceeded 12 minutes");
  process.exit(3);
}, 12 * 60 * 1000);

try {
  step("boot + migration seed");
  /* 1. fresh app, then seed legacy shapes and reload to exercise migration. */
  await sendT("Page.navigate", { url: APP_URL }, 15000);
  if (!(await waitBoot())) throw new Error("app did not boot");
  await ev(`(() => {
    localStorage.setItem("fg-brand-kits-v1", JSON.stringify({
      "bk-legacy": { name: "Legacy Studio", watermark: { enabled: true, text: "LEGACY" } }
    }));
    localStorage.setItem("fg-settings-v1", JSON.stringify({
      exportPresets: [{ id: "legacy-preset", name: "Legacy preset", size: "2048", format: "jpeg" }]
    }));
    localStorage.removeItem("fg-recent-v1");
    return true;
  })()`);
  await sendT("Page.reload", {}, 5000);
  if (!(await waitBoot())) throw new Error("app did not boot after reload");

  const migrated = await ev(`({ kits: window.__fg.brandKits(), settings: window.__fg.settings })`);
  check("迁移：旧对象映射 → 合法品牌包 id", migrated?.kits?.length === 1 && migrated.kits[0].id === "bk-legacy", JSON.stringify(migrated?.kits?.[0]?.id));
  check("迁移：旧导出预设补 brandKitId（空引用）", migrated?.settings?.exportPresets?.[0]?.brandKitId === "", JSON.stringify(migrated?.settings?.exportPresets?.[0]));
  check("迁移：activeBrandKit 默认空字符串", migrated?.settings?.activeBrandKit === "", JSON.stringify(migrated?.settings?.activeBrandKit));

  /* 2. photo + template */
  await inject([PHOTO], "#fileInput");
  const editorReady = await waitFor('window.__fg.state.view === "editor" && window.__fg.state.photos.length === 1', 60000);
  check("照片载入编辑器", !!editorReady);
  await ev(`window.__fg.useTemplate(${JSON.stringify(TEMPLATE)})`);
  const beforeKit = await ev("window.__fg.state.renderDone");
  check("模板就绪：" + TEMPLATE, !!(await waitFor(`window.__fg.state.templateId === ${JSON.stringify(TEMPLATE)} && window.__fg.state.renderDone > ${beforeKit}`, 60000)));

  /* 3. drive the real settings panel */
  const kitBaseRender = await ev("window.__fg.state.renderDone");
  step("settings: create kit + watermark + logo");
  await ev(`document.getElementById("settingsBtn").click()`);
  check("设置面板打开", !!(await waitFor('!document.getElementById("settings").classList.contains("hidden")')));
  await ev(`document.getElementById("brandKitNew").click()`);
  const created = await waitFor("window.__fg.brandKits().length === 2");
  const kitId = await ev("window.__fg.activeBrandKit()?.id");
  check("新建品牌包并自动激活", !!created && !!kitId, kitId ?? "");
  await ev(`(() => {
    const w = document.getElementById("brandKitWmOn");
    w.checked = true; w.dispatchEvent(new Event("change", { bubbles: true }));
    const txt = document.getElementById("brandKitWmText");
    txt.value = "© {year} E2E Studio"; txt.dispatchEvent(new Event("input", { bubbles: true }));
    const pos = document.getElementById("brandKitWmPos");
    pos.value = "bottom-right"; pos.dispatchEvent(new Event("change", { bubbles: true }));
    const name = document.getElementById("brandKitName");
    name.value = "E2E Studio"; name.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await inject([LOGO], "#brandKitLogoFile");
  const logoReady = await waitFor(`window.__fg.brandKits().find(k => k.id === ${JSON.stringify(kitId)})?.logo === true`, 20000);
  check("Logo 经文件输入写入 IndexedDB 并注册", !!logoReady);
  const kitNow = await ev(`window.__fg.brandKits().find(k => k.id === ${JSON.stringify(kitId)})`);
  check("品牌包字段保存（名称/水印/位置）", kitNow?.name === "E2E Studio" && kitNow?.watermark?.enabled === true && kitNow?.watermark?.position === "bottom-right", JSON.stringify(kitNow));
  /* export-preset linkage: kit → preset and preset → kit, without a loop */
  await ev(`(() => {
    const s = document.getElementById("brandKitPreset");
    s.value = "wechat-2k"; s.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  check("品牌包关联导出预设", (await ev(`window.__fg.brandKits().find(k => k.id === ${JSON.stringify(kitId)})?.exportPresetId`)) === "wechat-2k");
  await ev(`(() => {
    const sel = document.getElementById("brandKitActive");
    sel.value = ""; sel.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await waitFor("window.__fg.activeBrandKit() === null", 10000);
  await ev(`(() => {
    const sel = document.getElementById("brandKitActive");
    sel.value = ${JSON.stringify(kitId)}; sel.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  check("重新激活品牌包时套用关联预设", (await ev("window.__fg.settings.exportSize")) === "2048", await ev("window.__fg.settings.exportSize"));
  await ev(`document.getElementById("presetSave").click()`);
  const customPreset = await ev("window.__fg.settings.exportPresets.at(-1)");
  check("自定义导出预设记录 brandKitId 引用", customPreset?.brandKitId === kitId, JSON.stringify(customPreset));
  await shot("01-settings-kit");
  await ev(`document.getElementById("settingsClose").click()`);

  /* 4. resolver + template JSON assertions */
  step("resolver + template JSON");
  check("应用品牌包后重新渲染", !!(await waitRender(kitBaseRender)));
  const res = await ev("window.__fg.brandKitResolution()");
  check("优先级：Logo 来自品牌包", res?.logo?.source === "kit" && res?.logo?.asset === `@user/brand-kit/${kitId}`, JSON.stringify(res?.logo));
  check("优先级：水印覆盖模板", res?.watermark?.source === "kit" && res?.watermark?.layer?.id === "brandkit-watermark", JSON.stringify(res?.watermark?.source));
  const tpl = await ev("JSON.parse(window.__fg.effectiveTemplateJson())");
  const wmLayer = tpl?.layers?.find((l) => l.id === "brandkit-watermark");
  const brandLayer = tpl?.layers?.find((l) => l.id === "brandmark");
  check("模板 JSON：水印层已注入（含年份）", !!wmLayer && /202\d/.test(wmLayer?.content?.[0]?.expr ?? ""), JSON.stringify(wmLayer?.content?.[0]?.expr));
  check("模板 JSON：模板徽标被替换为品牌包 Logo", brandLayer?.asset === `@user/brand-kit/${kitId}`, brandLayer?.asset ?? "");
  check("模板 JSON：brandKit 引用被剥除（引擎兼容）", tpl && !("brandKit" in tpl));
  const saved = await ev(`(() => {
    const { obj } = window.__fg.buildSavedTemplate("Kit Save");
    try { window.__fg.state.engine.validate_template(JSON.stringify(obj)); }
    catch (e) { return { ok: false, err: String(e) }; }
    const bm = obj.layers.find((l) => l.id === "brandmark");
    return {
      ok: true,
      asset: bm?.asset ?? "",
      wm: obj.layers.some((l) => l.id === "brandkit-watermark"),
      brandKit: "brandKit" in obj,
    };
  })()`);
  check("保存模板：品牌包已烘焙且引擎校验通过", !!saved?.ok && saved.wm && saved.asset.startsWith("@user/brand-kit/") && saved.brandKit === false, JSON.stringify(saved));

  /* showLogo:false 是硬开关 */
  await ev("window.__fg.setShowLogo(false)");
  const disabled = await ev("window.__fg.brandKitResolution()");
  check("showLogo:false 压过品牌包 Logo", disabled?.logo?.source === "disabled", JSON.stringify(disabled?.logo?.source));
  await ev("window.__fg.setShowLogo(true)");
  const restorePrev = await ev("window.__fg.state.renderDone");
  await waitRender(restorePrev);

  /* 5. export with kit, decode pixels, require the magenta logo */
  step("export with kit");
  const exportRender = await ev("window.__fg.state.renderDone");
  await ev(`(() => {
    window.__fgCaptures = [];
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) window.__fgCaptures.push({ download: this.download, href: this.href });
    };
    const p = document.getElementById("preview");
    p.checked = false; p.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await waitFor(`window.__fg.state.renderDone > ${exportRender}`, 120000);
  await ev(`document.getElementById("exportBtn").click()`);
  const capture = await waitFor("window.__fgCaptures.length > 0 && { ...window.__fgCaptures[0] }", 60000);
  check("导出触发下载且文件名含模板 id", !!capture && /classic-watermark-single-row\.jpg$/.test(capture.download), capture?.download ?? "");
  const pixelsWithKit = await ev(`(async () => {
    const cap = window.__fgCaptures[0];
    const blob = await (await fetch(cap.href)).blob();
    const buf = new Uint8Array(await blob.arrayBuffer());
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const bmp = await createImageBitmap(blob);
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext("2d");
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    let magenta = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 2] > 200 && d[i + 1] < 80) magenta++;
    // Watermark band: template extend padding is white; kit copy must put dark
    // pixels in the bottom-right corner.
    let watermarkInk = 0;
    const x0 = Math.max(0, bmp.width - 520), y0 = Math.max(0, bmp.height - 95);
    for (let y = y0; y < bmp.height; y++) {
      for (let x = x0; x < bmp.width; x++) {
        const i = (y * bmp.width + x) * 4;
        if (d[i] < 200 || d[i + 1] < 200 || d[i + 2] < 200) watermarkInk++;
      }
    }
    bmp.close();
    return { w: c.width, h: c.height, bytes: buf.length, digest, magenta, watermarkInk };
  })()`);
  check("导出字节有效", !!pixelsWithKit && pixelsWithKit.bytes > 1000, JSON.stringify({ w: pixelsWithKit?.w, h: pixelsWithKit?.h, bytes: pixelsWithKit?.bytes }));
  check("导出像素：品牌包水印墨迹出现在右下角（≥100px）", (pixelsWithKit?.watermarkInk ?? 0) >= 100, String(pixelsWithKit?.watermarkInk));
  await shot("02-export-with-kit");

  /* 6. same export without kit → pixels must differ and lose the magenta logo */
  step("export without kit");
  const noKitPrev = await ev("window.__fg.state.renderDone");
  await ev(`(() => {
    window.__fgCaptures = [];
    document.getElementById("settingsBtn").click();
    return true;
  })()`);
  await waitFor('!document.getElementById("settings").classList.contains("hidden")');
  await ev(`(() => {
    const sel = document.getElementById("brandKitActive");
    sel.value = ""; sel.dispatchEvent(new Event("change", { bubbles: true }));
    document.getElementById("settingsClose").click();
    return true;
  })()`);
  await waitRender(noKitPrev);
  const noKitRender = await ev("window.__fg.state.renderDone");
  await ev(`(() => {
    const p = document.getElementById("preview");
    p.checked = false; p.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await waitFor(`window.__fg.state.renderDone > ${noKitRender}`, 120000);
  await ev(`document.getElementById("exportBtn").click()`);
  const capture2 = await waitFor("window.__fgCaptures.length > 0 && { ...window.__fgCaptures[0] }", 60000);
  const pixelsNoKit = await ev(`(async () => {
    const cap = window.__fgCaptures[0];
    const blob = await (await fetch(cap.href)).blob();
    const buf = new Uint8Array(await blob.arrayBuffer());
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const bmp = await createImageBitmap(blob);
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext("2d");
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    let magenta = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 2] > 200 && d[i + 1] < 80) magenta++;
    let watermarkInk = 0;
    const x0 = Math.max(0, bmp.width - 520), y0 = Math.max(0, bmp.height - 95);
    for (let y = y0; y < bmp.height; y++) {
      for (let x = x0; x < bmp.width; x++) {
        const i = (y * bmp.width + x) * 4;
        if (d[i] < 200 || d[i + 1] < 200 || d[i + 2] < 200) watermarkInk++;
      }
    }
    bmp.close();
    return { bytes: buf.length, digest, magenta, watermarkInk };
  })()`);
  const logoDelta = (pixelsWithKit?.magenta ?? 0) - (pixelsNoKit?.magenta ?? 0);
  check("停用品牌包后水印墨迹消失", !!pixelsNoKit && pixelsNoKit.watermarkInk === 0, String(pixelsNoKit?.watermarkInk));
  check("导出像素：品牌包 Logo 上屏（品红像素增量 ≥2000）", logoDelta >= 2000, String(logoDelta));
  check("应用/停用品牌包导出字节不同（矩阵真的生效）", !!capture2 && pixelsNoKit?.digest !== pixelsWithKit?.digest);
  await shot("03-export-without-kit");

  /* 7. delete kit (confirm auto-accepted) → list empty */
  step("delete kit");
  await ev("window.__fgCaptures = []; window.confirm = () => true;");
  await ev(`window.__fg.deleteBrandKit(${JSON.stringify(kitId)})`);
  const deleted = await waitFor("window.__fg.brandKits().length === 1 && window.__fg.brandKits()[0].id === 'bk-legacy'", 10000);
  check("删除品牌包（保留旧数据迁移的那一个）", !!deleted, JSON.stringify(await ev("window.__fg.brandKits()")));
  check("旧数据迁移后仍可解析", (await ev("window.__fg.brandKits()[0].name")) === "Legacy Studio");

  /* 8. template-level optional reference: import a template that carries a kit
        snapshot; the host must migrate it, keep only the id and resolve it. */
  step("template brand-kit reference");
  const imported = await ev(`(async () => {
    const tpl = await (await fetch("templates/classic-watermark-single-row.json")).json();
    tpl.meta.id = "kit-import-test";
    tpl.meta.name = "Kit import test";
    tpl.brandKit = {
      id: "bk-imported",
      name: "Imported Studio",
      watermark: { enabled: true, text: "IMPORTED", position: "top-left" },
      textDefaults: { fontFamily: "Inter" },
    };
    const file = new File([JSON.stringify(tpl)], "kit-import-test.fgt", { type: "application/json" });
    await window.__fg.importTemplateFile(file);
    const entry = window.__fg.state.userTemplates.find((u) => u.id === "kit-import-test");
    return {
      kitRef: entry?.json?.brandKit,
      kit: window.__fg.brandKits().find((k) => k.id === "bk-imported"),
    };
  })()`);
  check("导入：模板内嵌品牌包迁移到本地库", imported?.kit?.name === "Imported Studio" && imported?.kit?.watermark?.text === "IMPORTED", JSON.stringify(imported?.kit));
  check("导入：模板只保留品牌包 id 引用", imported?.kitRef?.id === "bk-imported" && !("watermark" in (imported?.kitRef ?? {})), JSON.stringify(imported?.kitRef));
  await ev(`window.__fg.useTemplate("kit-import-test")`);
  await waitFor('window.__fg.state.templateId === "kit-import-test"', 20000);
  const importedRes = await ev("window.__fg.brandKitResolution()");
  check("模板引用（无激活品牌包时）生效", importedRes?.kit?.id === "bk-imported" && importedRes?.watermark?.source === "kit", JSON.stringify(importedRes?.kit?.id));

  check("页面无未捕获异常", pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));
} catch (e) {
  check("E2E 执行未抛异常", false, String(e?.message || e));
} finally {
  clearTimeout(WATCHDOG);
  try { ws.close(); } catch { /* ignore */ }
}

const passed = results.filter((r) => r.ok).length;
console.log(`\nbrand-kit E2E: ${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
