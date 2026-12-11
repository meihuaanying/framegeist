// P4 (v1.6.0): `.fgcoll` import round-trip on the real web shell.
//
// Prereq (isolated headless Edge + local server, see AGENTS.md):
//   node tools/serve.mjs 8350
//   msedge --headless=new --remote-debugging-port=9241 \
//     --user-data-dir=target/edge-cdp-profile --no-first-run \
//     http://localhost:8350/web/
//   $env:FG_CDP_PORT=9241; node tools/e2e-collection-import.mjs
//
// The test seeds one collection, exports it through the real download path,
// writes that exact payload to a `.fgcoll` file, deletes the collection,
// imports the file through the hidden file input, then exports again and
// asserts the two manifests are identical. Negative imports prove that bad
// formats / ids are rejected loudly and never mutate the library.
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve as pathResolve, join } from "node:path";

const SHOTS = process.argv[2] ?? "target/fgcoll-shots";
const FIXTURES = pathResolve("target/fgcoll-e2e");
mkdirSync(SHOTS, { recursive: true });
mkdirSync(FIXTURES, { recursive: true });
const CDP_PORT = process.env.FG_CDP_PORT ?? "9241";
const APP_URL = process.env.FG_APP_URL ?? "http://localhost:8350/web/";
const SEED_IDS = ["classic-watermark-single-row", "minimal-brand-right"];
const SEED_NAME = "往返集合";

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
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = () => rej(new Error("CDP websocket failed"));
});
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
const setFile = async (selector, file) => {
  await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 15000);
  const handle = await sendT("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(selector)})` });
  const objectId = handle?.result?.objectId;
  if (!objectId) throw new Error(`${selector} not found`);
  const r = await sendT("DOM.setFileInputFiles", { files: [file], objectId });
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
  console.log("WATCHDOG: collection-import E2E exceeded 10 minutes");
  process.exit(3);
}, 10 * 60 * 1000);

// Capture the next anchor download as {download, payload}. The blob URL is
// fetched while it is still alive (export revokes it after 1.5 s).
const captureExport = () => ev(`(async () => {
  const proto = HTMLAnchorElement.prototype;
  const orig = proto.click;
  let cap = null;
  proto.click = function () { cap = { download: this.download, href: this.href }; };
  try { document.getElementById("collectionExport").click(); } finally { proto.click = orig; }
  if (!cap) return { error: "no-click" };
  const res = await fetch(cap.href);
  return { download: cap.download, payload: JSON.parse(await res.text()) };
})()`);

try {
  step("boot");
  await sendT("Page.navigate", { url: APP_URL }, 15000);
  if (!(await waitBoot())) throw new Error("app did not boot");
  if (!(await waitFor("window.__fg.state.templates.length >= 200", 60000))) {
    throw new Error("template library did not load");
  }

  step("seed one collection and export it");
  await ev(`(() => {
    localStorage.setItem("fg-lang", "zh");
    localStorage.setItem("fg-tpl-collections-v1", JSON.stringify([{
      id: "col-seed", name: ${JSON.stringify(SEED_NAME)}, ids: ${JSON.stringify(SEED_IDS)}
    }]));
    localStorage.removeItem("fg-tpl-fav-v1");
    localStorage.removeItem("fg-recent-v1");
    return true;
  })()`);
  await sendT("Page.reload", {}, 5000);
  if (!(await waitBoot())) throw new Error("app did not boot after seed reload");
  await ev("window.__fg.reloadTemplateLibrary(); true");
  await waitFor("window.__fg.templateCollections().length === 1", 10000);
  await ev(`document.querySelector('#wallCats [data-cat=collections]').click()`);
  await waitFor(`document.getElementById("collectionSelect").value === ""`, 5000);
  await ev(`(() => {
    const s = document.getElementById("collectionSelect");
    s.value = "col-seed"; s.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  const seeded = await waitFor(`(() => {
    const cards = [...document.querySelectorAll(".wall-card")].map((c) => c.dataset.id);
    return { cards, select: document.getElementById("collectionSelect").value,
      active: window.__fg.activeCollectionId(), exportDisabled: document.getElementById("collectionExport").disabled };
  })()`);
  check(
    "seed: collection selected and wall shows its ordered members",
    seeded?.cards?.join(",") === SEED_IDS.join(",") && seeded.select === "col-seed" &&
      seeded.active === "col-seed" && seeded.exportDisabled === false,
    JSON.stringify(seeded),
  );

  const first = await captureExport();
  check(
    "export: .fgcoll has format/version/name/ordered ids",
    first?.payload?.format === "framegeist-collection" && first?.payload?.version === 1 &&
      first?.payload?.name === SEED_NAME && first?.payload?.templates?.join(",") === SEED_IDS.join(",") &&
      first?.download === SEED_NAME + ".fgcoll",
    JSON.stringify(first),
  );
  const firstFile = join(FIXTURES, "roundtrip.fgcoll");
  writeFileSync(firstFile, JSON.stringify(first.payload, null, 2), "utf8");

  step("delete the original collection");
  await ev(`document.getElementById("collectionDelete").click()`);
  const deleteMode = await ev(`!document.getElementById("collectionDialog").classList.contains("hidden")`);
  await ev(`document.getElementById("collectionSave").click()`);
  const deleted = await waitFor("window.__fg.templateCollections().length === 0 && true", 10000);
  check("delete: original collection is gone before import", deleteMode && !!deleted, JSON.stringify(deleted));

  step("import the exported file");
  await setFile("#collectionImportFile", firstFile);
  const imported = await waitFor(`(() => {
    const cols = window.__fg.templateCollections();
    if (cols.length !== 1) return null;
    return { cols, active: window.__fg.activeCollectionId(),
      cards: [...document.querySelectorAll(".wall-card")].map((c) => c.dataset.id),
      stored: JSON.parse(localStorage.getItem("fg-tpl-collections-v1") || "[]") };
  })()`, 20000);
  const importedColl = imported?.cols?.[0];
  check(
    "import: creates a new collection with the same name and order",
    importedColl?.name === SEED_NAME && importedColl?.ids?.join(",") === SEED_IDS.join(",") &&
      imported?.active === importedColl?.id && imported?.cards?.join(",") === SEED_IDS.join(","),
    JSON.stringify(imported),
  );
  check(
    "import: storage keeps references only (id/name/ids, no template JSON)",
    imported?.stored?.length === 1 &&
      Object.keys(imported.stored[0]).sort().join(",") === "id,ids,name" &&
      JSON.stringify(imported.stored[0]).includes('"json"') === false,
    JSON.stringify(imported?.stored),
  );
  await shot("01-imported");

  const second = await captureExport();
  check(
    "round-trip: export → import → export is identical",
    !!second?.payload && JSON.stringify(second.payload) === JSON.stringify(first.payload) &&
      second.download === SEED_NAME + ".fgcoll",
    JSON.stringify(second?.payload),
  );

  step("negative imports must fail loudly and change nothing");
  const baselineCount = await ev("window.__fg.templateCollections().length");
  const attempts = [
    {
      label: "wrong format (.fgt template JSON renamed to .fgcoll)",
      file: "template-json.fgcoll",
      body: { meta: { id: "fake-template", name: "Fake" }, layers: [] },
      text: "不是 FrameGeist 集合文件",
    },
    {
      label: "valid collection renamed to .fgt",
      file: "collection-as-template.fgt",
      body: first.payload,
      text: ".fgcoll",
    },
    {
      label: "unknown template id",
      file: "unknown-id.fgcoll",
      body: { ...first.payload, templates: ["missing-template-xyz"] },
      text: "missing-template-xyz",
    },
    {
      label: "malformed template id",
      file: "bad-id.fgcoll",
      body: { ...first.payload, templates: ["Upper-Case"] },
      text: "非法模板 id",
    },
    {
      label: "unsupported version",
      file: "version-2.fgcoll",
      body: { ...first.payload, version: 2 },
      text: "不支持的集合文件版本",
    },
    {
      label: "invalid JSON",
      file: "broken.fgcoll",
      body: "{ not json",
      text: "不是有效的 JSON",
    },
  ];
  for (const attempt of attempts) {
    const path = join(FIXTURES, attempt.file);
    const bodyText = typeof attempt.body === "string" ? attempt.body : JSON.stringify(attempt.body);
    writeFileSync(path, bodyText, "utf8");
    await ev(`document.getElementById("toasts").innerHTML = ""; true`);
    await setFile("#collectionImportFile", path);
    const errorText = await waitFor(`document.querySelector("#toasts .toast.error")?.textContent ?? ""`, 8000);
    const after = await ev(`({ count: window.__fg.templateCollections().length,
      stored: JSON.parse(localStorage.getItem("fg-tpl-collections-v1") || "[]").length })`);
    check(
      "reject " + attempt.label,
      !!errorText && errorText.includes(attempt.text) &&
        after?.count === baselineCount && after?.stored === baselineCount,
      JSON.stringify({ errorText, after }),
    );
  }
  await shot("02-rejected");

  const final = await ev(`(() => {
    const cols = window.__fg.templateCollections();
    return { count: cols.length, name: cols[0]?.name, ids: cols[0]?.ids,
      page: document.querySelectorAll(".wall-card").length };
  })()`);
  check(
    "final: one imported collection remains, wall intact",
    final?.count === 1 && final.name === SEED_NAME && final.ids.join(",") === SEED_IDS.join(",") &&
      final.page === SEED_IDS.length,
    JSON.stringify(final),
  );
  check("runtime: no page exceptions/console errors", pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));
} catch (e) {
  check("E2E 执行未抛异常", false, String(e?.message || e));
} finally {
  clearTimeout(WATCHDOG);
  try { ws.close(); } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n=== .fgcoll import E2E: ${results.length - failed.length}/${results.length} passed ===`);
if (failed.length) {
  console.log("FAILED:", failed.map((f) => f.name).join(", "));
  process.exit(1);
}
console.log(`screenshots: ${SHOTS}`);
