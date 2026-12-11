import init, { Engine } from "./pkg/framegeist_wasm.js";
import { IMPORT_LIMITS, validateImport, runBatch } from "./batch-core.js";
import {
  BRAND_KITS_KEY, MAX_BRAND_KITS,
  migrateKits, migrateSettings, normalizeKit, kitAsset, kitLogoStoreKey,
  chooseBrandKit, resolveBrandSlot, applyBrandKit, describeKit,
} from "./brand-kit.js";
import {
  COLLECTION_MAX_BYTES,
  buildCollectionPayload, parseCollectionText,
} from "./collection-file.js";
import { initI18n, setLang, t, currentLang, localizeEngineError, applyI18n } from "./i18n.js";
import { escapeHtml, exportMultiFlow } from "./util.js";
import { fetchJsonWithDeadline, FETCH_DEADLINE_MS } from "./net.js";
import "./editor.js";
// v1.5.0: the version literal lives in one place (see web/version.js) because
// the service worker's cache bucket is named after the same string.
import "./version.js";

const $ = (id) => document.getElementById(id);
const BASE = new URL(".", document.baseURI).href;
const CC_REPO = "meihuaanying/framegeist";
const IS_TAURI = !!window.__TAURI__;
const APP_VERSION = self.FG_VERSION ?? "0.0.0";

/* ------------------------------------------------------------------ state */

const state = {
  engine: null,
  view: "wall",            // wall | editor
  fonts: [],              // [{family,file,license}] from fonts.json
  loadedFonts: new Set(), // families whose FULL weight set is registered
  loadedFiles: new Set(), // "family:file" pairs already registered (partial loads)
  templates: [],
  layouts: [],
  userTemplates: [],      // [{id,name,category,json}]
  templateCache: new Map(),
  photos: [],             // [{bytes,name,exif}]
  mode: "frame",
  freeCollage: false,
  freeSpec: null,
  templateId: null,
  layoutId: null,
  lastRender: null,
  lastRenderName: null,
  sourceUrl: null,
  zoom: { scale: 1, tx: 0, ty: 0, autoFit: true },
  customAssets: {},        // "@user/logo" / "@user/background" -> Uint8Array
  usedNames: new Set(),
  wmSpacing: 0,            // watermark panel letter-spacing delta (editor edit model)
  brandKits: [],           // P5: fg-brand-kits-v1, metadata only (logo bytes in IDB)
  brandKitLogos: new Set(),// kit ids whose logo bytes are registered with the engine
};

const LS = {
  theme: "fg-theme", lang: "fg-lang", overrides: "fg-overrides-v1",
  settings: "fg-settings-v1", lineEdits: "fg-line-edits-v1",
  picker: "fg-picker-mode", userTpl: "fg-user-templates-v1",
  recent: "fg-recent-v1",
  // P4: templates are referenced by id; collection entries never copy JSON.
  favTpl: "fg-tpl-fav-v1", collections: "fg-tpl-collections-v1",
  // P5: brand kit metadata. Logo bytes stay in IndexedDB (no localStorage).
  brandKits: BRAND_KITS_KEY,
};

  const settings = migrateSettings(loadJson(LS.settings, {
  aspect: "original", background: "default", bgColor: "#FFFFFF",
  flipH: false, flipV: false, showLogo: true, exportSize: "0",
  // v0.6.0 Q10: export container (jpeg | png | avif | webp).
  exportFormat: "jpeg",
  exportCustom: 3000, fontFamily: "",
  defaultFontSize: 1, defaultUseColor: false, defaultTextColor: "#111111",
  saveMode: "dialog", keepGps: false, channel: "stable", keepMetadata: true,
  margin: 0,
  // P5: which brand kit is applied (session scope; export presets can pin it).
  activeBrandKit: "",
}));

function loadJson(key, fallback) {
  try { return { ...fallback, ...(JSON.parse(localStorage.getItem(key)) ?? {}) }; }
  catch { return fallback; }
}
function saveSettings() { localStorage.setItem(LS.settings, JSON.stringify(settings)); }

/* ---------------------------------------------------------------- indexeddb */
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("fg-assets-v1", 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("assets")) db.createObjectStore("assets");
      if (!db.objectStoreNames.contains("fonts")) db.createObjectStore("fonts", { keyPath: "family" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbPut(store, key, value) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    store === "fonts" ? tx.objectStore(store).put(value) : tx.objectStore(store).put(value, key);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}
async function idbGet(store, key) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const req = key === undefined ? db.transaction(store).objectStore(store).getAll() : db.transaction(store).objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbDelete(store, key) {
  const db = await idb();
  return new Promise((resolve) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).delete(key);
    tx.oncomplete = resolve;
  });
}

/* ------------------------------------------------------------- brand kits */
/* P5: metadata lives in localStorage (`fg-brand-kits-v1`); logo bytes live in
   IndexedDB under `brandkit:<id>` so a 2 MB PNG never bloats localStorage.
   The engine only ever sees an ordinary template JSON: logo layers point at
   `@user/brand-kit/<id>` and the watermark becomes a normal text layer. */

function loadBrandKits() {
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(LS.brandKits) ?? "null"); } catch { raw = null; }
  state.brandKits = migrateKits(raw);
  const serialized = JSON.stringify(state.brandKits);
  // Migration contract: write the normalized shape back once, so every later
  // boot reads one stable version.
  if (localStorage.getItem(LS.brandKits) !== serialized) localStorage.setItem(LS.brandKits, serialized);
  return state.brandKits;
}
function saveBrandKits() {
  state.brandKits = state.brandKits.map((k) => normalizeKit(k));
  localStorage.setItem(LS.brandKits, JSON.stringify(state.brandKits));
  renderBrandKitSettings();
}
function persistBrandKits() {
  state.brandKits = state.brandKits.map((k) => normalizeKit(k));
  localStorage.setItem(LS.brandKits, JSON.stringify(state.brandKits));
}
function activeBrandKit() {
  return state.brandKits.find((k) => k.id === settings.activeBrandKit) ?? null;
}
/** Active kit, else the template's own reference (P5 template scope). */
function kitForTemplate(templateId) {
  const active = activeBrandKit();
  if (active) return active;
  const template = templateId ? state.templateCache.get(templateId) : null;
  return chooseBrandKit({ activeKit: null, template, kits: state.brandKits });
}
/** Kit text defaults are a *fallback* layer: saved per-template tweaks win. */
function brandKitTextDefaults(templateId) {
  const d = kitForTemplate(templateId)?.textDefaults;
  if (!d) return null;
  const hasColor = !!(d.useColor && d.textColor);
  if (!d.fontFamily && !hasColor) return null;
  return d;
}
async function registerBrandKitLogo(kit) {
  if (!kit?.id) return false;
  try {
    const buf = await idbGet("assets", kitLogoStoreKey(kit.id));
    if (!buf) return false;
    const bytes = new Uint8Array(buf);
    state.engine?.register_asset(kitAsset(kit.id), bytes);
    state.customAssets[kitAsset(kit.id)] = bytes;
    state.brandKitLogos.add(kit.id);
    return true;
  } catch { return false; }
}
async function ensureBrandKitAssets() {
  const jobs = state.brandKits
    .filter((k) => k.logo && !state.brandKitLogos.has(k.id))
    .map((k) => registerBrandKitLogo(k));
  if (jobs.length) await Promise.all(jobs);
}
function effectiveBrandKit(template) {
  return chooseBrandKit({ activeKit: activeBrandKit(), template, kits: state.brandKits });
}
/** Resolve + write kit slots into a template clone (always strips brandKit). */
function brandKitTemplate(template) {
  const kit = effectiveBrandKit(template);
  return applyBrandKit(template, resolveBrandSlot({ kit, template, settings }));
}
let brandKitRenderTimer = 0;
function scheduleBrandKitRender() {
  clearTimeout(brandKitRenderTimer);
  brandKitRenderTimer = setTimeout(() => renderNow(), 220);
}
function updateBrandKit(patch, { rerender = true } = {}) {
  const kit = activeBrandKit();
  if (!kit) return;
  // Clearing the name must not silently turn into "Kit 1"; keep the old name.
  if (patch?.name !== undefined && !String(patch.name).trim()) {
    if (rerender) renderBrandKitSettings();
    return;
  }
  const next = { ...kit, ...patch };
  if (patch?.watermark) next.watermark = { ...kit.watermark, ...patch.watermark };
  if (patch?.textDefaults) next.textDefaults = { ...kit.textDefaults, ...patch.textDefaults };
  Object.assign(kit, normalizeKit(next));
  if (rerender) saveBrandKits();
  else persistBrandKits();
  scheduleBrandKitRender();
}
function createBrandKit() {
  if (state.brandKits.length >= MAX_BRAND_KITS) {
    toast("error", t("brandKit.limit", { n: MAX_BRAND_KITS }));
    return null;
  }
  const kit = normalizeKit({
    id: `bk-${Date.now().toString(36)}`,
    name: `${t("brandKit.defaultName")} ${state.brandKits.length + 1}`,
  });
  state.brandKits.push(kit);
  settings.activeBrandKit = kit.id;
  saveSettings();
  saveBrandKits();
  ensureBrandKitAssets().then(() => renderNow());
  toast("ok", t("brandKit.created", { name: kit.name }));
  return kit;
}
async function deleteBrandKit(id) {
  const kit = state.brandKits.find((k) => k.id === id);
  if (!kit) return false;
  if (!confirm(t("brandKit.deleteConfirm", { name: kit.name }))) return false;
  state.brandKits = state.brandKits.filter((k) => k.id !== id);
  if (settings.activeBrandKit === id) { settings.activeBrandKit = ""; saveSettings(); }
  await idbDelete("assets", kitLogoStoreKey(id));
  delete state.customAssets[kitAsset(id)];
  state.brandKitLogos.delete(id);
  saveBrandKits();
  renderNow();
  toast("ok", t("brandKit.deleted"));
  return true;
}
async function setBrandKitLogo(file) {
  const kit = activeBrandKit();
  if (!kit || !file) return false;
  const bytes = new Uint8Array(await file.arrayBuffer());
  await idbPut("assets", kitLogoStoreKey(kit.id), bytes.buffer);
  state.engine.register_asset(kitAsset(kit.id), bytes);
  state.customAssets[kitAsset(kit.id)] = bytes;
  state.brandKitLogos.add(kit.id);
  updateBrandKit({ logo: true });
  toast("ok", t("brandKit.logoApplied"));
  return true;
}
async function clearBrandKitLogo() {
  const kit = activeBrandKit();
  if (!kit) return false;
  await idbDelete("assets", kitLogoStoreKey(kit.id));
  delete state.customAssets[kitAsset(kit.id)];
  state.brandKitLogos.delete(kit.id);
  updateBrandKit({ logo: false });
  return true;
}
/**
 * Activate (or clear) a kit. `skipPreset` guards the preset↔kit loop:
 * a kit may pin an export preset and a preset may pin a kit.
 */
function activateBrandKit(id, { skipPreset = false, silent = false } = {}) {
  const kit = state.brandKits.find((k) => k.id === id) ?? null;
  settings.activeBrandKit = kit?.id ?? "";
  saveSettings();
  if (kit && !skipPreset && kit.exportPresetId) applyPreset(kit.exportPresetId, { skipBrandKit: true });
  renderBrandKitSettings();
  ensureBrandKitAssets().then(() => renderNow());
  if (!silent) {
    if (kit && kit.logo && !state.brandKitLogos.has(kit.id)) toast("error", t("brandKit.logoMissing"));
    else toast(kit ? "ok" : "info", kit ? t("brandKit.applied", { name: kit.name }) : t("brandKit.cleared"));
  }
  return kit;
}
/** Render the settings section: list, active selector and the editor form. */
function renderBrandKitSettings() {
  const sel = $("brandKitActive");
  if (!sel) return;
  const kits = state.brandKits;
  const opt = (value, label) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`;
  sel.innerHTML = opt("", t("brandKit.none")) + kits.map((k) => opt(k.id, k.name)).join("");
  sel.value = activeBrandKit()?.id ?? "";
  if ($("brandKitList")) {
    $("brandKitList").innerHTML = kits.length
      ? kits.map((k) => {
        const on = k.id === settings.activeBrandKit ? " on" : "";
        const badges = [
          k.logo ? t("brandKit.badgeLogo") : "",
          k.watermark?.enabled && k.watermark.text ? t("brandKit.badgeWatermark") : "",
        ].filter(Boolean).join(" · ");
        return `<button type="button" class="brand-kit-item${on}" data-kit="${escapeHtml(k.id)}">`
          + `<span class="brand-kit-dot"></span><b>${escapeHtml(k.name)}</b>`
          + `<span class="brand-kit-badges">${escapeHtml(badges)}</span></button>`;
      }).join("")
      : `<p class="muted brand-kit-empty">${escapeHtml(t("brandKit.empty"))}</p>`;
  }
  const kit = activeBrandKit();
  $("brandKitEditor")?.classList.toggle("hidden", !kit);
  if (!kit) return;
  $("brandKitName").value = kit.name;
  $("brandKitLogoName").textContent = kit.logo ? t("brandKit.logoSet") : t("brandKit.logoNone");
  $("brandKitLogoClear").disabled = !kit.logo;
  $("brandKitWmOn").checked = !!kit.watermark?.enabled;
  $("brandKitWmText").value = kit.watermark?.text ?? "";
  $("brandKitWmText").disabled = !kit.watermark?.enabled;
  $("brandKitWmPos").value = kit.watermark?.position ?? "bottom-right";
  const customColor = !!kit.watermark?.color && kit.watermark.color !== "auto";
  $("brandKitColorOn").checked = customColor;
  $("brandKitColor").value = customColor ? kit.watermark.color : "#FFFFFF";
  $("brandKitColor").disabled = !customColor;
  const fontSel = $("brandKitFont");
  fontSel.innerHTML = opt("", t("tweak.fontDefault"))
    + state.fonts.map((f) => opt(f.family, f.family)).join("");
  fontSel.value = kit.textDefaults?.fontFamily ?? "";
  const presetSel = $("brandKitPreset");
  presetSel.innerHTML = opt("", t("brandKit.presetNone"))
    + allPresets().map((p) => opt(p.id, t(p.name))).join("");
  presetSel.value = allPresets().some((p) => p.id === kit.exportPresetId) ? kit.exportPresetId : "";
}

/* ------------------------------------------------------------------- utils */
const b64encode = (bytes) => {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(bin);
};
const b64decode = (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
const stem = (name) => name.replace(/\.[^.]+$/, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/// v0.7.1: never let a single stalled fetch hang boot/render (Tauri asset
/// protocol hiccups, flaky network for remote assets).
const fetchWithTimeout = (url, ms = 15000) => fetch(url, { signal: AbortSignal.timeout(ms) });
const withTimeout = (promise, ms, fallback = null) =>
  Promise.race([promise, sleep(ms).then(() => fallback)]);
/// Surface otherwise-silent failures (a stuck renderer is indistinguishable
/// from a frozen app, so at least the toast/log tells the user what happened).
let appErrorCount = 0;
function surfaceError(where, e) {
  appErrorCount += 1;
  try { console.error(`[fg] ${where}:`, e); } catch { /* ignore */ }
  try { if (typeof toast === "function") toast("error", `${where}: ${e?.message || e}`); } catch { /* ignore */ }
}
window.addEventListener("unhandledrejection", (e) => surfaceError("unhandled", e.reason));
window.addEventListener("error", (e) => { if (!e.defaultPrevented) surfaceError("error", e.error ?? e.message); });
const withViewTransition = (fn) => {
  if (!document.startViewTransition) return fn();
  try {
    const vt = document.startViewTransition(fn);
    vt.ready?.catch(() => {});
    vt.finished?.catch(() => {});
    vt.updateCallbackDone?.catch(() => {});
    return vt;
  } catch {
    return fn();
  }
};

/* ------------------------------------------------------------------- theme */
function currentTheme() { return localStorage.getItem(LS.theme) ?? "auto"; }
function applyTheme() {
  const mode = currentTheme();
  const dark = mode === "dark" || (mode === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  const btn = $("themeBtn");
  btn.textContent = mode === "auto" ? "◐" : mode === "light" ? "☀" : "☾";
  btn.title = t(`theme.${mode}`);
}
function cycleTheme() {
  const order = ["auto", "light", "dark"];
  const next = order[(order.indexOf(currentTheme()) + 1) % 3];
  localStorage.setItem(LS.theme, next);
  withViewTransition(() => applyTheme());
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { if (currentTheme() === "auto") applyTheme(); });

/* --------------------------------------------------------------- overrides */
function overridesStore() { try { return JSON.parse(localStorage.getItem(LS.overrides) ?? "{}"); } catch { return {}; } }
function loadOverrides(id) {
  const stored = overridesStore()[id] ?? {};
  // P5: kit text defaults sit between the template and the app defaults; an
  // explicitly saved per-template tweak (`stored`) still wins.
  const kitText = brandKitTextDefaults(id);
  const kitHasColor = !!(kitText?.useColor && kitText.textColor);
  return {
    fontSizeScale: settings.defaultFontSize ?? 1,
    paddingScale: 1,
    useColor: kitHasColor || (settings.defaultUseColor ?? false),
    textColor: kitHasColor ? kitText.textColor : (settings.defaultTextColor ?? "#111111"),
    fontFamily: kitText?.fontFamily || settings.fontFamily || "",
    ...stored,
  };
}
function saveOverrides(id, o) {
  const store = overridesStore();
  const def = { fontSizeScale: 1, paddingScale: 1, useColor: false, textColor: "#111111", fontFamily: "" };
  if (JSON.stringify({ ...def, ...o }) === JSON.stringify(def)) delete store[id];
  else store[id] = o;
  localStorage.setItem(LS.overrides, JSON.stringify(store));
  updateTweakUI();
}
function pushOverride(patch) {
  if (!state.templateId) return;
  saveOverrides(state.templateId, { ...loadOverrides(state.templateId), ...patch });
}
function buildOverridesJson() {
  const o = state.mode === "frame" && state.templateId ? loadOverrides(state.templateId) : {};
  const out = {};
  if (o.fontSizeScale && o.fontSizeScale !== 1) out.fontSizeScale = o.fontSizeScale;
  if (o.paddingScale && o.paddingScale !== 1) out.paddingScale = o.paddingScale;
  if (o.useColor && o.textColor) out.textColor = o.textColor;
  const family = o.fontFamily || settings.fontFamily;
  if (family) out.fontFamily = family;
  if (settings.aspect && settings.aspect !== "original") out.aspect = settings.aspect;
  if (settings.background && settings.background !== "default") out.background = settings.background;
  if (settings.background === "solid" || settings.background === "default") out.backgroundColor = settings.bgColor;
  if (settings.margin && settings.margin > 0) out.margin = settings.margin;
  if (settings.flipH) out.flipHorizontal = true;
  if (settings.flipV) out.flipVertical = true;
  out.showLogo = settings.showLogo;
  // v0.7.0 Q6: badge style / position / size / contrast / opacity.
  out.brandStyle = o.brandStyle ?? "official";
  if (o.brandPosition && o.brandPosition !== "anchor") out.brandPosition = o.brandPosition;
  if (o.brandScale && o.brandScale !== 1) out.brandScale = o.brandScale;
  if (o.brandContrast && o.brandContrast !== "auto") out.brandContrast = o.brandContrast;
  if (o.brandOpacity && o.brandOpacity < 1) out.brandOpacity = o.brandOpacity;
  if (settings.keepMetadata === false) out.metadata = false;
  // v0.6.0: localize `date('LOCAL', ...)` captions to the UI language.
  out.dateLocale = currentLang();
  // v0.5.0: crop + editor extras.
  const extra = window.__fgEditor?.editorOverrides?.() ?? {};
  if (extra.crop) out.crop = extra.crop;
  if (extra.card) out.card = extra.card;
  if (extra.exif) out.exif = extra.exif;
  return Object.keys(out).length ? JSON.stringify(out) : "";
}
function exportMaxEdge() {
  const v = settings.exportSize;
  if (v === "custom") return Number(settings.exportCustom) || 0;
  return Number(v) || 0;
}
/* v0.9.4: the frame the stage currently displays. Editor boxes must be
   computed with the same cap or they land at the wrong scale. */
const PREVIEW_MAX_EDGE = 1600;
function displayMaxEdge() {
  return $("preview")?.checked === false ? exportMaxEdge() : PREVIEW_MAX_EDGE;
}

/* v0.6.0 Q10: export container formats (engine `parse_format` strings).
   The fast-preview path is `render_raw`, which only encodes JPEG by design:
   AVIF/WebP encodes are much slower and previews must stay snappy. So the
   on-screen fast preview stays JPEG, while the final export render (preview
   checkbox off) passes the selected format to `render_with_overrides`. */
const EXPORT_FORMATS = {
  jpeg: { ext: "jpg", mime: "image/jpeg" },
  png: { ext: "png", mime: "image/png" },
  avif: { ext: "avif", mime: "image/avif" },
  webp: { ext: "webp", mime: "image/webp" },
};
function exportFormat() {
  return EXPORT_FORMATS[settings.exportFormat] ? settings.exportFormat : "jpeg";
}

/* --------------------------------------- background swatches + eyedropper */
// Retro/neutral preset board (v0.5.0 M6) + the app palette's neutrals.
const BG_SWATCHES = [
  "#F5F0E8", "#E8DCC8", "#D9C7A7", "#B8A88A", "#6E6357", "#2E2A26",
  "#FFFFFF", "#F6F6F4", "#F0F0EE", "#E4E4E1", "#17171A",
];
function syncBgSwatches() {
  const box = $("bgSwatches");
  if (!box) return;
  for (const b of box.querySelectorAll(".swatch")) {
    b.classList.toggle("on", (b.dataset.color ?? "").toLowerCase() === (settings.bgColor ?? "").toLowerCase()
      && settings.background === "solid");
  }
}
function buildBgSwatches() {
  const box = $("bgSwatches");
  if (!box) return;
  box.innerHTML = "";
  for (const color of BG_SWATCHES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "swatch";
    b.dataset.color = color;
    b.style.background = color;
    b.title = t("canvas.swatchTitle");
    b.setAttribute("aria-label", `${t("canvas.swatchTitle")} ${color}`);
    b.onclick = () => {
      settings.bgColor = color;
      settings.background = "solid";
      saveSettings();
      syncCanvasUI();
      renderNow();
    };
    box.appendChild(b);
  }
  syncBgSwatches();
}

// Eyedropper: sample a pixel from the rendered stage image -> solid bg color.
let eyedropperOn = false;
function setEyedropper(on) {
  eyedropperOn = !!on;
  $("bgEyedropper")?.classList.toggle("on", eyedropperOn);
  $("viewport")?.classList.toggle("eyedropper", eyedropperOn);
  const hint = $("eyedropperHint");
  if (hint) {
    hint.textContent = t(eyedropperOn ? "canvas.eyedropperOn" : "canvas.eyedropperHint");
    hint.classList.toggle("hidden", !eyedropperOn);
  }
}
function sampleStagePixel(clientX, clientY) {
  const img = $("canvasWrap")?.querySelector("img");
  if (!img || !img.complete || !img.naturalWidth) return null;
  const r = img.getBoundingClientRect();
  if (!r.width || !r.height || clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom) return null;
  const x = Math.min(img.naturalWidth - 1, Math.max(0, Math.floor(((clientX - r.left) / r.width) * img.naturalWidth)));
  const y = Math.min(img.naturalHeight - 1, Math.max(0, Math.floor(((clientY - r.top) / r.height) * img.naturalHeight)));
  try {
    const c = document.createElement("canvas");
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    const d = g.getImageData(x, y, 1, 1).data;
    return [d[0], d[1], d[2]];
  } catch {
    return null;
  }
}
function applyEyedropper(clientX, clientY) {
  const rgb = sampleStagePixel(clientX, clientY);
  if (!rgb) return false;
  const hex = `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`.toUpperCase();
  settings.background = "solid";
  settings.bgColor = hex;
  saveSettings();
  setEyedropper(false);
  syncCanvasUI();
  renderNow();
  return true;
}

/* ------------------------------------------------------ free collage (v0.5) */
/// Deterministic starter layout: photos placed in a loose 2-column grid with
/// small rotations so the collage reads as hand-placed.
function freeSpecDefault(aspect) {
  const ratio = { "4:3": 4 / 3, "3:2": 3 / 2, "1:1": 1, "16:9": 16 / 9, "9:16": 9 / 16 }[aspect ?? $("freeAspect")?.value ?? "4:3"] ?? 4 / 3;
  const width = ratio >= 1 ? 1600 : Math.round(1600 * ratio);
  const height = ratio >= 1 ? Math.round(1600 / ratio) : 1600;
  const photos = state.photos.length || 1;
  const items = [];
  for (let i = 0; i < photos; i++) {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const rows = Math.max(1, Math.ceil(photos / 2));
    const stepY = 1 / rows;
    items.push({
      photo: i,
      x: col === 0 ? 0.3 : 0.7,
      y: (row + 0.5) * stepY,
      w: 0.42,
      rotation: (i % 2 === 0 ? -3 : 3) + (i % 3) * 1.5,
      z: i,
    });
  }
  return { width, height, background: $("freeBg")?.value ?? "#FFFFFF", items };
}
function updateFreeSpec(fn) {
  if (!state.freeSpec) state.freeSpec = freeSpecDefault();
  fn(state.freeSpec);
  renderNow();
}
/// P7: add free-collage items for photos appended by a canvas drop. The point is
/// normalized to the collage canvas; extra files fan out slightly instead of
/// stacking exactly on top of each other.
function appendFreePhotos(from, to, point) {
  const spec = state.freeSpec;
  if (!spec) return;
  let z = spec.items.reduce((m, it) => Math.max(m, it.z ?? 0), 0);
  const px = Number(point?.x);
  const py = Number(point?.y);
  const bx = Number.isFinite(px) ? Math.min(0.95, Math.max(0.05, px)) : 0.5;
  const by = Number.isFinite(py) ? Math.min(0.95, Math.max(0.05, py)) : 0.5;
  for (let i = from; i < to; i++) {
    const k = i - from;
    spec.items.push({
      photo: i,
      x: Math.min(0.95, Math.max(0.05, bx + k * 0.04)),
      y: Math.min(0.95, Math.max(0.05, by + k * 0.04)),
      w: 0.4,
      rotation: 0,
      z: ++z,
    });
  }
}

/* ----------------------------------------------------------- line editor */
function lineEdits() { try { return JSON.parse(localStorage.getItem(LS.lineEdits) ?? "{}"); } catch { return {}; } }
function saveLineEdits(store) { localStorage.setItem(LS.lineEdits, JSON.stringify(store)); }
function getLayerEdits(templateId) { return lineEdits()[templateId] ?? {}; }
function setLayerEdits(templateId, edits) {
  const store = lineEdits();
  if (edits === null) delete store[templateId];
  else store[templateId] = edits;
  saveLineEdits(store);
}

/// Human-editable representation of a content item + round-trip conversion.
function itemToText(item) {
  const e = item.expr.trim();
  const fmt = e.match(/^fmt\('(.*)', exif\)$/s);
  if (fmt) return fmt[1];
  const lit = e.match(/^'(.*)'$/s);
  if (lit) return lit[1];
  const direct = e.match(/^exif\.([a-z0-9_]+)$/);
  if (direct) return `{${direct[1]}}`;
  return null; // advanced expression, read-only
}
function textToItem(text, fallback) {
  return /\{[a-z0-9_]+\}/.test(text)
    ? { expr: `fmt('${text}', exif)`, ...(fallback != null ? { fallback } : {}) }
    : { expr: `'${text}'`, ...(fallback != null ? { fallback } : {}) };
}

/* ------------------------------------------------------------ templates */
async function fetchTemplateJson(id) {
  let obj = state.templateCache.get(id);
  if (!obj) {
    const user = state.userTemplates.find((u) => u.id === id);
    const json = user ? JSON.stringify(user.json) : await (await fetch(BASE + `templates/${id}.json`)).text();
    obj = JSON.parse(json);
    state.templateCache.set(id, obj);
  }
  // v1.5.0: `state.templateName` was read by the `{tplName}` export token but
  // never written anywhere, so batch names always used the raw template id.
  // Track it wherever a template becomes the current one -- including the
  // cache-hit path, which is the common case when switching back and forth.
  state.templateName = tplName(obj);
  return obj;
}
function currentTemplateObject() {
  return state.templateCache.get(state.templateId) ?? null;
}
/// Build the render-time template JSON: base + line edits + brand overrides.
function effectiveTemplateJson() {
  const base = currentTemplateObject();
  if (!base) return "{}";
  const clone = structuredClone(base);
  // v0.5.0: apply canvas-editor template edits (layers/canvas/frame) first.
  window.__fgEditor?.applyEdits?.(state.templateId, clone);
  const edits = getLayerEdits(state.templateId);
  // v1.5.0: groups are flattened -- a text layer inside `group.children` is a
  // text layer. (Harmless while the line editor only offers top-level layers,
  // and correct as soon as it does not.)
  for (const layer of allLayers(clone.layers)) {
    if (layer.type === "text" && edits[layer.id]) layer.content = edits[layer.id];
  }
  // v1.4.0: the info block lives on the template root, not in `layers`, so the loop
  // above can never reach it — apply its edits explicitly.
  if (clone.infoBlock?.lines && edits[INFO_BLOCK_KEY]) clone.infoBlock.lines = edits[INFO_BLOCK_KEY];
  // v0.7.0 Q2: "original" style switches official marks to typographic lockups.
  const brandStyle = loadOverrides(state.templateId).brandStyle ?? "official";
  if (brandStyle === "original") {
    for (const layer of clone.layers ?? []) {
      if (layer.type === "image" && layer.asset.includes("@builtin/brand/")) {
        layer.asset = layer.asset.replace("@builtin/brand/", "@builtin/lockup/");
      }
    }
  }
  // P5: brand kit slots (logo / watermark / text defaults) resolve here, in
  // the host. `brandKitTemplate` also strips a template-level `brandKit`
  // reference, which the engine's deny_unknown_fields would reject.
  brandKitTemplate(clone);
  return JSON.stringify(clone);
}

/* --------------------------------------------------------------- pickers */
const CATS = [
  "white-border", "camera", "phone", "drone", "fuji", "film", "colorwalk", "colorful",
  "classic-watermark", "portfolio", "black-frame", "sports", "calendar", "magazine",
  "minimal", "borderless", "master", "personal", "polaroid", "festival", "effect",
  "colorcard", "blur-bg", "ticket", "game",
];
let activeCat = "all";
let templateQuery = "";
let pickerMode = localStorage.getItem(LS.picker) || "compact";

/* ------------------------------------------------------- recent templates */
// v0.5.0: ring buffer of the last applied template ids (most recent first).
const RECENT_MAX = 12;
function recentIds() {
  try { return JSON.parse(localStorage.getItem(LS.recent) ?? "[]").filter((x) => typeof x === "string"); }
  catch { return []; }
}
function recordRecent(id) {
  if (!id) return;
  const next = [id, ...recentIds().filter((x) => x !== id)].slice(0, RECENT_MAX);
  localStorage.setItem(LS.recent, JSON.stringify(next));
}

/* ------------------------------------- P4 template favorites & collections */
// Favorites and collections keep ordered template ids only. The template JSON
// stays in the built-in registry / user-template store; deleting a collection
// never touches a template, and a user template can be referenced like any other.
function loadTemplateFavorites() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS.favTpl) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return [...new Set(raw.filter((x) => typeof x === 'string'))];
  } catch { return []; }
}
function loadTemplateCollections() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS.collections) ?? '[]');
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    return raw
      .filter((c) => c && typeof c.id === 'string' && typeof c.name === 'string' && Array.isArray(c.ids))
      .map((c) => ({
        id: c.id,
        name: String(c.name).slice(0, 60),
        ids: [...new Set(c.ids.filter((x) => typeof x === 'string'))],
      }))
      .filter((c) => {
        if (seen.has(c.id)) return false;
        seen.add(c.id);
        return true;
      });
  } catch { return []; }
}
let templateFavorites = loadTemplateFavorites();
let templateCollections = loadTemplateCollections();
let activeCollection = '';
function saveTemplateLibrary() {
  localStorage.setItem(LS.favTpl, JSON.stringify(templateFavorites));
  localStorage.setItem(LS.collections, JSON.stringify(templateCollections));
}
function normalizeTemplateCat() {
  if (activeCat === 'fav' && !templateFavorites.length) activeCat = 'all';
  if (activeCat === 'collections' && !templateCollections.length) activeCat = 'all';
  if (activeCollection && !templateCollections.some((c) => c.id === activeCollection)) activeCollection = '';
}
function templateLibraryMeta() {
  return new Map([...state.templates, ...state.userTemplates].map((x) => [x.id, x]));
}
function activeCollectionIds() {
  const selected = templateCollections.find((c) => c.id === activeCollection);
  if (selected) return [...selected.ids];
  const seen = new Set();
  const out = [];
  for (const c of templateCollections) {
    for (const id of c.ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}
function templateChipDefs() {
  const defs = [['all', t('chip.all')], ['mine', t('chip.mine')]];
  if (recentIds().length) defs.push(['recent', t('chip.recent')]);
  if (templateFavorites.length) defs.push(['fav', t('chip.fav')]);
  if (templateCollections.length) defs.push(['collections', t('chip.collections')]);
  for (const c of CATS) defs.push([c, t('cat.' + c)]);
  return defs;
}
function renderTemplateChips(container, onPick) {
  container.innerHTML = '';
  for (const [id, label] of templateChipDefs()) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.dataset.cat = id;
    b.className = activeCat === id ? 'on' : '';
    b.onclick = () => { activeCat = id; onPick(); };
    container.appendChild(b);
  }
}
function rebuildTemplateLibraryViews() {
  normalizeTemplateCat();
  buildWall();
  buildTemplatePicker();
}
function toggleTemplateFav(id) {
  if (!id) return;
  const i = templateFavorites.indexOf(id);
  if (i >= 0) templateFavorites.splice(i, 1);
  else templateFavorites.push(id);
  saveTemplateLibrary();
  rebuildTemplateLibraryViews();
}
function createTemplateCollection(name, ids = []) {
  const clean = String(name || '').trim().slice(0, 60);
  const id = 'col-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const coll = { id, name: clean, ids: [] };
  for (const tplId of ids) if (typeof tplId === 'string' && !coll.ids.includes(tplId)) coll.ids.push(tplId);
  templateCollections.push(coll);
  saveTemplateLibrary();
  rebuildTemplateLibraryViews();
  return coll;
}
function renameTemplateCollection(id, name) {
  const coll = templateCollections.find((c) => c.id === id);
  if (!coll) return null;
  coll.name = String(name || '').trim().slice(0, 60);
  saveTemplateLibrary();
  rebuildTemplateLibraryViews();
  return coll;
}
function deleteTemplateCollection(id) {
  const i = templateCollections.findIndex((c) => c.id === id);
  if (i < 0) return false;
  templateCollections.splice(i, 1);
  if (activeCollection === id) activeCollection = '';
  saveTemplateLibrary();
  rebuildTemplateLibraryViews();
  return true;
}
function toggleTemplateInCollection(collectionId, tplId) {
  const coll = templateCollections.find((c) => c.id === collectionId);
  if (!coll || !tplId) return null;
  const i = coll.ids.indexOf(tplId);
  if (i >= 0) coll.ids.splice(i, 1);
  else coll.ids.push(tplId);
  saveTemplateLibrary();
  rebuildTemplateLibraryViews();
  return i < 0;
}
function collectionFileName(name) {
  // Windows/macOS-safe download name: strip path separators, reserved
  // punctuation, control chars and trailing dots/spaces.
  const clean = String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  return (clean || 'collection').slice(0, 120);
}
function exportTemplateCollection(id) {
  const coll = templateCollections.find((c) => c.id === id);
  if (!coll) return;
  const payload = buildCollectionPayload(coll.name, coll.ids);
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = collectionFileName(coll.name) + '.fgcoll';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  toast('ok', t('collections.exported'));
}

// P4 closure: `.fgcoll` is a collection manifest, not a template container.
// The import path therefore never hands the payload to the engine or to the
// `.fgt` importer; it only accepts ids that already resolve in this library.
// Validation is transactional (one bad/unknown id rejects the whole file) so
// no template reference is silently dropped. See docs/reports/v1.6.0/PROGRESS.md §12.5.1.
function collectionImportErrorText(result) {
  const shown = (value) => {
    if (typeof value === 'string') return value || '""';
    try {
      const text = JSON.stringify(value);
      return text === undefined ? '?' : text.slice(0, 80);
    } catch { return String(value); }
  };
  switch (result.code) {
    case 'badJson': return t('collections.importBadJson');
    case 'wrongFormat': return t('collections.importWrongFormat');
    case 'unsupportedVersion': return t('collections.importVersion', { version: shown(result.version) });
    case 'invalidName': return t('collections.importName');
    case 'invalidTemplates': return t('collections.importTemplates');
    case 'invalidTemplateId': return t('collections.importTemplateId', { index: result.index + 1, id: shown(result.id) });
    case 'unknownTemplates': return t('collections.importUnknown', { ids: result.ids.join(', ') });
    default: return t('collections.importFailed');
  }
}
async function importCollectionFile(file) {
  if (!file) return false;
  // Extension + size are the cheap gates; the format/version gate below is
  // what makes a raw JSON or a `.fgt` template fail loudly instead of posing
  // as a collection.
  if (!/\.fgcoll$/i.test(file.name || '')) {
    toast('error', t('collections.importExt'));
    return false;
  }
  if (file.size > COLLECTION_MAX_BYTES) {
    toast('error', t('collections.importTooLarge', { max: Math.round(COLLECTION_MAX_BYTES / 1024) }));
    return false;
  }
  let text;
  try {
    text = await file.text();
  } catch {
    toast('error', t('collections.importReadFailed'));
    return false;
  }
  const parsed = parseCollectionText(text, new Set(templateLibraryMeta().keys()));
  if (!parsed.ok) {
    console.warn('collection import rejected:', parsed.code, parsed.ids ?? parsed.id ?? parsed.version ?? '');
    toast('error', collectionImportErrorText(parsed));
    return false;
  }
  const coll = createTemplateCollection(parsed.collection.name, parsed.collection.templates);
  // Show the result instead of leaving the user on whatever filter was active.
  activeCat = 'collections';
  activeCollection = coll.id;
  rebuildTemplateLibraryViews();
  toast('ok', t('collections.imported', { name: coll.name, count: coll.ids.length }));
  return true;
}

let collectionDialogMode = 'new';
let collectionDialogId = null;
function openCollectionDialog(mode, id = null) {
  if ((mode === 'rename' || mode === 'delete') && !templateCollections.some((c) => c.id === id)) return;
  const coll = templateCollections.find((c) => c.id === id);
  collectionDialogMode = mode;
  collectionDialogId = id;
  const titleKey = mode === 'rename' ? 'collections.renameTitle' : mode === 'delete' ? 'collections.deleteTitle' : 'collections.newTitle';
  const hintKey = mode === 'delete' ? 'collections.deleteConfirm' : mode === 'rename' ? 'collections.renameHint' : 'collections.newHint';
  $('collectionDialogTitle').setAttribute('data-i18n', titleKey);
  $('collectionDialogTitle').textContent = t(titleKey);
  $('collectionDialogHint').setAttribute('data-i18n', hintKey);
  $('collectionDialogHint').textContent = t(hintKey);
  $('collectionSave').setAttribute('data-i18n', mode === 'delete' ? 'collections.delete' : 'collections.save');
  $('collectionNameField').classList.toggle('hidden', mode === 'delete');
  $('collectionName').value = mode === 'rename' && coll ? coll.name : '';
  $('collectionSave').textContent = mode === 'delete' ? t('collections.delete') : t('collections.save');
  $('collectionSave').className = mode === 'delete' ? 'btn small' : 'btn small primary';
  $('collectionDialog').classList.remove('hidden');
  if (mode !== 'delete') setTimeout(() => $('collectionName').focus(), 30);
}
function closeCollectionDialog() {
  $('collectionDialog').classList.add('hidden');
  collectionDialogMode = 'new';
  collectionDialogId = null;
}
function submitCollectionDialog() {
  if (collectionDialogMode === 'delete') {
    deleteTemplateCollection(collectionDialogId);
    closeCollectionDialog();
    toast('ok', t('collections.deleted'));
    return;
  }
  const name = $('collectionName').value.trim();
  if (!name) { toast('error', t('collections.nameRequired')); $('collectionName').focus(); return; }
  if (collectionDialogMode === 'rename') {
    const coll = renameTemplateCollection(collectionDialogId, name);
    closeCollectionDialog();
    if (coll) toast('ok', t('collections.renamed', { name: coll.name }));
  } else {
    const coll = createTemplateCollection(name);
    closeCollectionDialog();
    toast('ok', t('collections.created', { name: coll.name }));
  }
}

let collectionPickTemplate = null;
function renderCollectionPickList() {
  const list = $('collectionPickList');
  if (!list) return;
  list.innerHTML = '';
  if (!templateCollections.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = t('collections.emptyPick');
    list.appendChild(p);
  }
  for (const coll of templateCollections) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pick-chip' + (collectionPickTemplate && coll.ids.includes(collectionPickTemplate) ? ' on' : '');
    b.dataset.collection = coll.id;
    b.textContent = coll.name + ' · ' + coll.ids.length;
    b.onclick = () => {
      if (!collectionPickTemplate) return;
      const added = toggleTemplateInCollection(coll.id, collectionPickTemplate);
      renderCollectionPickList();
      if (added !== null) toast('ok', t(added ? 'collections.added' : 'collections.removed', { name: coll.name }));
    };
    list.appendChild(b);
  }
  $('collectionPickCreate').disabled = !$('collectionPickName').value.trim();
}
function openCollectionPick(tplId) {
  if (!tplId) return;
  collectionPickTemplate = tplId;
  $('collectionPickName').value = '';
  $('collectionPick').classList.remove('hidden');
  renderCollectionPickList();
  setTimeout(() => $('collectionPickName').focus(), 30);
}
function closeCollectionPick() {
  $('collectionPick').classList.add('hidden');
  collectionPickTemplate = null;
}
function createAndAddCollection() {
  const name = $('collectionPickName').value.trim();
  if (!name) { toast('error', t('collections.nameRequired')); $('collectionPickName').focus(); return; }
  const coll = createTemplateCollection(name, collectionPickTemplate ? [collectionPickTemplate] : []);
  $('collectionPickName').value = '';
  renderCollectionPickList();
  toast('ok', t('collections.added', { name: coll.name }));
}
function updateCollectionBar() {
  const bar = $('collectionBar');
  if (!bar) return;
  normalizeTemplateCat();
  const show = activeCat === 'collections' && templateCollections.length > 0;
  bar.classList.toggle('hidden', !show);
  if (!show) { $('collectionSelect').value = ''; return; }
  const sel = $('collectionSelect');
  sel.innerHTML = '';
  const mk = (value, label) => {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    sel.appendChild(o);
  };
  mk('', t('collections.all') + ' · ' + templateCollections.length);
  for (const c of templateCollections) mk(c.id, c.name + ' · ' + c.ids.length);
  sel.value = activeCollection;
  $('collectionRename').disabled = !activeCollection;
  $('collectionDelete').disabled = !activeCollection;
  $('collectionExport').disabled = !activeCollection;
}
function wireTemplateCollections() {
  $('wallCollectionNew').onclick = () => openCollectionDialog('new');
  $('collectionImport').onclick = () => $('collectionImportFile').click();
  $('collectionImportFile').onchange = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) await importCollectionFile(file);
  };
  $('collectionSelect').onchange = (e) => { activeCollection = e.target.value; buildWall(); };
  $('collectionRename').onclick = () => { if (activeCollection) openCollectionDialog('rename', activeCollection); };
  $('collectionDelete').onclick = () => { if (activeCollection) openCollectionDialog('delete', activeCollection); };
  $('collectionExport').onclick = () => { if (activeCollection) exportTemplateCollection(activeCollection); };
  $('collectionSave').onclick = submitCollectionDialog;
  $('collectionCancel').onclick = closeCollectionDialog;
  $('collectionDialogClose').onclick = closeCollectionDialog;
  $('collectionDialogBackdrop').onclick = closeCollectionDialog;
  $('collectionName').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); submitCollectionDialog(); } };
  $('collectionPickClose').onclick = closeCollectionPick;
  $('collectionPickDone').onclick = closeCollectionPick;
  $('collectionPickBackdrop').onclick = closeCollectionPick;
  $('collectionPickCreate').onclick = createAndAddCollection;
  $('collectionPickName').oninput = () => { $('collectionPickCreate').disabled = !$('collectionPickName').value.trim(); };
  $('collectionPickName').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); createAndAddCollection(); } };
}
function reloadTemplateLibrary() {
  templateFavorites = loadTemplateFavorites();
  templateCollections = loadTemplateCollections();
  activeCollection = '';
  activeCat = 'all';
  buildWall();
  buildTemplatePicker();
}

function filteredTemplates() {
  normalizeTemplateCat();
  let all;
  if (activeCat === "mine") {
    all = state.userTemplates.map((u) => ({ id: u.id, name: u.name, category: "user" }));
  } else if (activeCat === "recent") {
    // Recency order is the order of the ring buffer, not the library order.
    const byId = templateLibraryMeta();
    all = recentIds().map((id) => byId.get(id)).filter(Boolean);
  } else if (activeCat === "fav") {
    // Favorites are an ordered id list; references never copy template JSON.
    const byId = templateLibraryMeta();
    all = templateFavorites.map((id) => byId.get(id)).filter(Boolean);
  } else if (activeCat === "collections") {
    const byId = templateLibraryMeta();
    all = activeCollectionIds().map((id) => byId.get(id)).filter(Boolean);
  } else {
    all = state.templates;
  }
  const special = activeCat === "all" || activeCat === "mine" || activeCat === "recent" ||
    activeCat === "fav" || activeCat === "collections";
  return all.filter(
    (x) => x && (special || x.category === activeCat) &&
      (!templateQuery || x.name.toLowerCase().includes(templateQuery) || x.id.includes(templateQuery))
  );
}

function tplName(tpl) {
  return tpl.names?.[currentLang()] ?? tpl.name ?? tpl.id;
}

// v1.5.0: one reveal-on-scroll observer per grid, shared across rebuilds.
// `buildTemplatePicker` and `buildWall` are re-entered on every keystroke of the
// search box, and each used to construct a fresh IntersectionObserver that was
// never disconnected. Every keystroke therefore stranded an observer holding a
// strong reference to each cell it had observed -- cells `innerHTML = ""` had
// already detached -- and the list grew for the life of the page. Reusing one
// instance and disconnecting before a rebuild drops those references together
// with the old cells.
const revealObservers = new Map();
function revealObserver(key, options) {
  const root = options.root ?? null;
  let entry = revealObservers.get(key);
  if (!entry || entry.root !== root) {
    entry?.io.disconnect();
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        e.target.classList.add("in");
        io.unobserve(e.target);
      }
    }, options);
    entry = { io, root };
    revealObservers.set(key, entry);
  } else {
    // Drop every observed cell before the grid is emptied.
    entry.io.disconnect();
  }
  return entry.io;
}
function thumbSrc(tpl) {
  return state.userTemplates.some((u) => u.id === tpl.id) ? null : `./thumbs/${tpl.id}.jpg`;
}
function buildTemplatePicker() {
  const chips = $("catChips");
  renderTemplateChips(chips, () => buildTemplatePicker());

  const list = filteredTemplates();
  $("tplCount").textContent = `${list.length}`;

  const grid = $("templateGrid");
  grid.className = `grid${pickerMode === "large" ? " large" : ""}`;
  grid.innerHTML = "";
  const io = revealObserver("picker", { root: grid, rootMargin: "80px" });
  for (const tpl of list) {
    const cell = document.createElement("div");
    cell.className = `thumb${tpl.id === state.templateId ? " on" : ""}`;
    cell.title = `${t(`cat.${tpl.category}`) !== `cat.${tpl.category}` ? t(`cat.${tpl.category}`) : tpl.category} · ${tplName(tpl)}`;
    const src = thumbSrc(tpl);
    const isUser = !src;
    cell.innerHTML = (src
      ? `<img loading="lazy" src="${src}" alt="${escapeHtml(tplName(tpl))}">`
      : `<div style="display:grid;place-items:center;height:100%;background:linear-gradient(135deg,color-mix(in srgb,var(--accent-a) 22%,var(--bg-soft)),color-mix(in srgb,var(--accent-b) 22%,var(--bg-soft)));font-family:var(--font-display)">${escapeHtml(tplName(tpl).slice(0, 14))}</div>`) +
      (isUser ? `<span class="badge">${t("chip.mine")}</span>` : "") +
      `<span class="tname">${escapeHtml(tplName(tpl))}</span>` +
      `<button class="zoom">⤢</button>`;
    cell.dataset.id = tpl.id;
    const favBtn = document.createElement("button");
    favBtn.type = "button";
    favBtn.className = "fav" + (templateFavorites.includes(tpl.id) ? " on" : "");
    favBtn.textContent = "★";
    const favLabel = t(templateFavorites.includes(tpl.id) ? "tpl.unfav" : "tpl.fav");
    favBtn.title = favLabel;
    favBtn.setAttribute("aria-label", favLabel);
    favBtn.setAttribute("aria-pressed", String(templateFavorites.includes(tpl.id)));
    favBtn.onclick = (e) => { e.stopPropagation(); toggleTemplateFav(tpl.id); };
    cell.appendChild(favBtn);
    cell.onclick = (e) => {
      if (e.target.classList.contains("zoom")) { e.stopPropagation(); openLightbox(tpl.id); return; }
      if (state.photos.length) selectTemplate(tpl.id);
      else openLightbox(tpl.id);
    };
    grid.appendChild(cell);
    io.observe(cell);
  }
  updatePinned();
}
function updatePinned() {
  const tpl = state.templates.find((x) => x.id === state.templateId)
    || state.userTemplates.find((x) => x.id === state.templateId);
  $("pinnedName").textContent = tpl ? tplName(tpl) : "—";
  const cat = tpl?.category ?? "";
  $("pinnedCat").textContent = tpl
    ? (t(`cat.${cat}`) !== `cat.${cat}` ? t(`cat.${cat}`) : cat || "user")
    : "";
}
async function selectTemplate(id) {
  state.templateId = id;
  state.wmSpacing = 0;
  recordRecent(id);
  await fetchTemplateJson(id);
  window.__fgEditor?.onTemplateChanged?.();
  buildTemplatePicker();
  updateTweakUI();
  updateWatermarkUI();
  buildLineEditor();
  updateBrandDetected();
  syncBrandUI();
  renderNow();
}

/* ---------------------------------------------------------- template wall */
function showWall() {
  state.view = "wall";
  if (eyedropperOn) setEyedropper(false);
  withViewTransition(() => {
    $("wall").classList.remove("hidden");
    $("editor").classList.add("hidden");
  });
  resetCompare();
  buildWall();
}
function showEditor() {
  state.view = "editor";
  withViewTransition(() => {
    $("wall").classList.add("hidden");
    $("editor").classList.remove("hidden");
  });
  if (state.photos.length) renderNow();
  else showTemplatePreview();
  requestAnimationFrame(() => { if (state.zoom.autoFit) fitStage(); });
  setTimeout(() => { if (state.zoom.autoFit) fitStage(); }, 240);
  syncCompare();
  syncLayoutGuidesButton();
}
function showTemplatePreview() {
  const tpl = currentTemplateObject();
  if (!tpl || !state.templateId) return;
  const wrap = $("canvasWrap");
  wrap.innerHTML = "";
  const img = document.createElement("img");
  img.className = "template-preview";
  img.src = `./previews/${state.templateId}.jpg`;
  img.alt = "";
  img.onload = () => { img.classList.add("shown"); if (state.zoom.autoFit) fitStage(); };
  img.onerror = () => {
    wrap.innerHTML = "";
    const meta = state.templates.find((x) => x.id === state.templateId);
    $("stagePlaceholder").textContent = meta ? tplName(meta) : t("stage.placeholder");
    $("stagePlaceholder").classList.remove("hidden");
  };
  wrap.appendChild(img);
  $("stagePlaceholder").classList.add("hidden");
  const meta = state.templates.find((x) => x.id === state.templateId);
  if (meta) $("stageLabel").textContent = tplName(meta);
}
async function useTemplate(id) {
  state.templateId = id;
  state.wmSpacing = 0;
  recordRecent(id);
  await fetchTemplateJson(id);
  window.__fgEditor?.onTemplateChanged?.();
  showEditor();
  buildTemplatePicker();
  updatePinned();
  updateTweakUI();
  updateWatermarkUI();
  buildLineEditor();
  updateBrandDetected();
  syncBrandUI();
  if (state.photos.length) renderNow();
  else showTemplatePreview();
}
/* v0.7.0 Q1: brand elements on the UI display surfaces (wall + lightbox). */
const DEMO_BRAND_STRIP = ["sony", "canon", "nikon", "fujifilm", "leica", "hasselblad", "dji", "apple"];
function renderBrandStrip(el, slugs) {
  if (!el) return;
  el.innerHTML = "";
  for (const slug of (slugs ?? []).slice(0, 8)) {
    const img = document.createElement("img");
    img.src = `./brand/${slug}.png`;
    img.alt = slug;
    img.title = slug;
    img.loading = "lazy";
    el.appendChild(img);
  }
  el.classList.toggle("hidden", !slugs?.length);
}
function templateBrandSlugs(id) {
  const obj = state.templateCache.get(id);
  if (!obj) return DEMO_BRAND_STRIP;
  const slugs = new Set();
  for (const layer of obj.layers ?? []) {
    if (layer.type !== "image") continue;
    const m = /@builtin\/(?:brand|lockup)\/([a-z0-9-]+)/.exec(layer.asset ?? "");
    if (m) slugs.add(m[1]);
  }
  return slugs.size ? [...slugs] : DEMO_BRAND_STRIP;
}

/* v0.8.0: first-paint skeleton for the wall grid (cleared by buildWall). */
function showWallSkeleton() {
  const grid = $("wallGrid");
  if (!grid || grid.dataset.skeleton === "1") return;
  grid.dataset.skeleton = "1";
  grid.innerHTML = Array.from({ length: 8 }, () => '<div class="wall-card skeleton-card"></div>').join("");
  window.__wallSkeleton = { shown: true, at: Math.round(performance.now()), clearedAt: null };
}
function buildWall() {
  const tabs = $("wallCats");
  renderTemplateChips(tabs, () => { buildWall(); buildTemplatePicker(); });

  const list = filteredTemplates();
  $("wallCount").textContent = t("wall.count", { n: list.length });

  const grid = $("wallGrid");
  if (grid.dataset.skeleton === "1" && window.__wallSkeleton) {
    window.__wallSkeleton.clearedAt = Math.round(performance.now());
  }
  grid.dataset.skeleton = "0";
  grid.innerHTML = "";
  // Disconnect before the early return below, so an emptied wall does not leave
  // the previous run's cells observed.
  const io = revealObserver("wall", { rootMargin: "140px" });
  updateCollectionBar();
  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "wall-empty";
    empty.textContent = t("wall.empty");
    grid.appendChild(empty);
    return;
  }
  for (const tpl of list) {
    const cell = document.createElement("div");
    cell.className = `wall-card${tpl.id === state.templateId ? " on" : ""}`;
    cell.tabIndex = 0;
    // v1.5.0: a focusable div with a click handler is a button to a keyboard
    // user but nothing to a screen reader unless it says so.
    cell.setAttribute("role", "button");
    const src = thumbSrc(tpl) ? `./previews/${tpl.id}.jpg` : null;
    const catLabel = t("cat." + tpl.category) !== `cat.${tpl.category}` ? t("cat." + tpl.category) : (tpl.category ?? "");
    const marks = Array.isArray(tpl.marks) ? tpl.marks.slice(0, 3) : [];
    const marksHtml = marks.length
      ? `<div class="wall-marks">${marks.map((m) => `<img loading="lazy" decoding="async" src="./${encodeURIComponent(m.kind)}/thumbs/${encodeURIComponent(markSlugVariant(m.slug))}.png" alt="">`).join("")}</div>`
      : "";
    cell.innerHTML = (src
      ? `<img loading="lazy" src="${src}" alt="${escapeHtml(tplName(tpl))}">`
      : `<div style="display:grid;place-items:center;aspect-ratio:3/2;background:linear-gradient(135deg,color-mix(in srgb,var(--accent-a) 22%,var(--bg-soft)),color-mix(in srgb,var(--accent-b) 22%,var(--bg-soft)))">${escapeHtml(tplName(tpl).slice(0, 16))}</div>`) +
      marksHtml +
      `<div class="wall-name"><b>${escapeHtml(tplName(tpl))}</b><span class="wall-cat"></span></div>` +
      `<div class="wall-actions"><button class="use">${t("wall.use")}</button><button class="icon" title="${t("wall.preview")}">⤢</button></div>`;
    cell.dataset.id = tpl.id;
    const favNow = templateFavorites.includes(tpl.id);
    const favBtn = document.createElement("button");
    favBtn.type = "button";
    favBtn.className = "wall-fav" + (favNow ? " on" : "");
    favBtn.textContent = "★";
    const favLabel = t(favNow ? "tpl.unfav" : "tpl.fav");
    favBtn.title = favLabel;
    favBtn.setAttribute("aria-label", favLabel);
    favBtn.setAttribute("aria-pressed", String(favNow));
    favBtn.onclick = (e) => { e.stopPropagation(); toggleTemplateFav(tpl.id); };
    cell.appendChild(favBtn);
    const collectBtn = document.createElement("button");
    collectBtn.type = "button";
    collectBtn.className = "wall-collect";
    collectBtn.textContent = "＋";
    collectBtn.title = t("tpl.collect");
    collectBtn.setAttribute("aria-label", t("tpl.collect"));
    collectBtn.onclick = (e) => { e.stopPropagation(); openCollectionPick(tpl.id); };
    cell.appendChild(collectBtn);
    cell.querySelector(".wall-cat").textContent = catLabel;
    // Readable name for the role above: the template plus its category.
    cell.setAttribute("aria-label", `${tplName(tpl)} · ${catLabel || t("wall.use")}`);
    cell.onclick = (e) => {
      if (e.target.classList.contains("icon")) { e.stopPropagation(); openLightbox(tpl.id); return; }
      useTemplate(tpl.id);
    };
    cell.onkeydown = (e) => {
      if (e.target !== cell) return;
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); useTemplate(tpl.id); }
    };
    grid.appendChild(cell);
    io.observe(cell);
  }
  updateCollectionBar();
}

let layoutQuery = "";
function buildLayoutPicker() {
  const grid = $("layoutGrid");
  grid.innerHTML = "";
  const list = state.layouts.filter(
    (l) => !layoutQuery || l.name.toLowerCase().includes(layoutQuery) || l.id.includes(layoutQuery)
  );
  for (const lay of list) {
    const cell = document.createElement("div");
    cell.className = `layout-thumb${lay.id === state.layoutId ? " on" : ""}`;
    cell.title = `${lay.name} (${lay.slots})`;
    cell.innerHTML = `<img src="./layout-thumbs/${lay.id}.svg" alt="" style="width:100%;height:auto">` +
      `<div class="lname">${lay.slots}</div>`;
    cell.onclick = () => { state.layoutId = lay.id; buildLayoutPicker(); renderNow(); };
    grid.appendChild(cell);
  }
}

/* ------------------------------------------------------ badge library (v2) */
const BRAND_LIB_FALLBACK = { version: 1, groups: { camera: [], phone: [], lens: [], series: [], game: [] } };
let brandLibData = BRAND_LIB_FALLBACK;
const brandLibState = {
  group: localStorage.getItem("fg-brand-group") || "camera",
  query: "",
  fav: new Set(JSON.parse(localStorage.getItem("fg-brand-fav-v1") || "[]")),
  recent: JSON.parse(localStorage.getItem("fg-brand-recent-v1") || "[]"),
};
function saveBrandLib() {
  localStorage.setItem("fg-brand-fav-v1", JSON.stringify([...brandLibState.fav]));
  localStorage.setItem("fg-brand-recent-v1", JSON.stringify(brandLibState.recent.slice(0, 12)));
  localStorage.setItem("fg-brand-group", brandLibState.group);
}
async function loadBrandLibrary() {
  try {
    const data = await (await fetch(BASE + "brand/index.json")).json();
    if (Array.isArray(data)) {
      const items = data.map((slug) => ({ slug, label: slug, official: false }));
      brandLibData = { version: 1, groups: { camera: items, phone: [], lens: items, series: [], game: [] } };
    } else {
      brandLibData = data;
    }
  } catch { brandLibData = BRAND_LIB_FALLBACK; }
}
function brandStyleNow() {
  return (state.templateId ? loadOverrides(state.templateId).brandStyle : null) ?? "official";
}
function badgeGroupsFor(target) {
  const asset = target?.asset ?? "";
  if (asset.includes("@builtin/series/")) return ["series"];
  if (asset.includes("@builtin/game/")) return ["game"];
  if (asset.includes("@builtin/brand/") || asset.includes("@builtin/lockup/") || asset.includes("@user/")) return ["camera", "phone", "lens"];
  return ["camera", "phone", "lens", "series", "game"];
}
function libThumb(item, group, style) {
  const dir = group === "series" ? "series" : group === "game" ? "game"
    : (item.official && style === "official" ? "brand" : "lockup");
  // v0.9.0: official color brands keep the color thumb in both themes; mono
  // brands follow the theme (-light on dark).
  if (item.color) return `./${dir}/thumbs/${item.slug}.png`;
  const light = document.documentElement.dataset.theme === "dark" ? "-light" : "";
  return `./${dir}/thumbs/${item.slug}${light}.png`;
}
/// v0.9.0: wall card marks use the official color thumb when available.
function markSlugVariant(slug) {
  const groups = brandLibData?.groups ?? {};
  for (const g of Object.keys(groups)) {
    const item = (groups[g] ?? []).find((i) => i.slug === slug);
    if (item) return item.color ? slug : `${slug}-light`;
  }
  return `${slug}-light`;
}
function libDir(item, group, style) {
  if (group === "series") return "series";
  if (group === "game") return "game";
  return item.official && style === "official" ? "brand" : "lockup";
}
function currentBadgeSlug(target) {
  const m = /@(?:builtin\/(?:brand|lockup|series|game)|user)\/([a-z0-9-]+)/.exec(target?.asset ?? "");
  return m ? m[1] : null;
}
const BRAND_GROUPS = ["camera", "phone", "lens", "series", "game"];
function brandGroupItems(group) {
  const groups = brandLibData.groups ?? {};
  const list = group === "all" ? BRAND_GROUPS : [group];
  return list.flatMap((g) => (groups[g] ?? []).map((i) => ({ ...i, group: g })));
}
/// v1.0.0 (Q3): localized display name for a brand item. Chinese UI shows
/// 华为/荣耀/… while the artwork keeps the official Latin wordmark.
function brandLabel(item) {
  const key = `brand.${item.slug}`;
  const name = t(key);
  return name === key ? (item.label ?? item.slug) : name;
}
/// v0.9.0: render a library grid from ALREADY filtered items (group + query).
function renderLibGrid(grid, items) {
  const style = brandStyleNow();
  const activeSlug = currentBadgeSlug(badgeTarget());
  grid.innerHTML = "";
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "brand-lib-empty muted";
    empty.textContent = t("brandLib.empty");
    grid.appendChild(empty);
    return;
  }
  for (const item of items) {
    const cell = document.createElement("div");
    cell.className = `brand-lib-cell${item.slug === activeSlug ? " on" : ""}`;
    cell.title = brandLabel(item);
    cell.innerHTML = `<img loading="lazy" decoding="async" src="${libThumb(item, item.group, style)}" alt="${escapeHtml(brandLabel(item))}">` +
      `<span class="fav${brandLibState.fav.has(item.slug) ? " on" : ""}">★</span>`;
    cell.querySelector(".fav").onclick = (e) => {
      e.stopPropagation();
      if (brandLibState.fav.has(item.slug)) brandLibState.fav.delete(item.slug);
      else brandLibState.fav.add(item.slug);
      saveBrandLib();
      renderBrandLibrary();
    };
    cell.onclick = () => applyBrandChoice(item, item.group);
    grid.appendChild(cell);
  }
}
function renderBrandLibrary() {
  const target = badgeTarget();
  const groups = brandLibData.groups ?? {};
  const chipBox = $("brandGroups");
  if (!chipBox) return;
  const available = ["all", ...BRAND_GROUPS];
  if (!available.includes(brandLibState.group)) brandLibState.group = badgeGroupsFor(target)[0] ?? "camera";
  chipBox.innerHTML = "";
  for (const g of available) {
    const b = document.createElement("button");
    b.className = `brand-chip${brandLibState.group === g ? " on" : ""}`;
    const count = g === "all"
      ? BRAND_GROUPS.reduce((n, x) => n + (groups[x] ?? []).length, 0)
      : (groups[g] ?? []).length;
    b.textContent = `${g === "all" ? t("chip.all") : t("brandLib.groups." + g)} ${count}`;
    b.onclick = () => { brandLibState.group = g; saveBrandLib(); renderBrandLibrary(); };
    chipBox.appendChild(b);
  }
  $("brandSearch").value = brandLibState.query;
  // quick picks: recent + favorites across all groups
  const quick = $("brandQuick");
  quick.innerHTML = "";
  const all = brandGroupItems("all");
  const picks = [...brandLibState.recent, ...brandLibState.fav]
    .map((slug) => all.find((i) => i.slug === slug))
    .filter((v, i, a) => v && a.findIndex((x) => x && x.slug === v.slug) === i)
    .slice(0, 8);
  if (picks.length) {
    const label = document.createElement("span");
    label.className = "muted";
    label.textContent = `${t("brandLib.recent")}/${t("brandLib.fav")}`;
    quick.appendChild(label);
    for (const item of picks) {
      const b = document.createElement("button");
      b.className = "brand-chip ghost";
      b.textContent = brandLabel(item);
      b.onclick = () => applyBrandChoice(item, item.group);
      quick.appendChild(b);
    }
  }
  // v0.9.0 filter fix: group chips + search both apply to the grid.
  const pool = brandGroupItems(brandLibState.group);
  const q = brandLibState.query.trim().toLowerCase();
  const items = q ? pool.filter((i) => i.slug.includes(q) || brandLabel(i).toLowerCase().includes(q)) : pool;
  renderLibGrid($("brandLibGrid"), items);
  const tgt = $("brandLibTarget");
  if (tgt) tgt.textContent = target ? (target.label || target.id) : t("brandLib.noLayer");
  const hint = $("brandLibHint");
  if (hint) hint.textContent = target ? t("brandLib.hint") : t("brandLib.noLayerHint");
  $("brandAuto").classList.toggle("on", !!target && !currentBadgeSlug(target) && /@builtin\/(brand|lockup|series)\//.test(target.asset ?? ""));
  const styleSel = $("brandStyle");
  if (styleSel) styleSel.value = brandStyleNow();
}
function applyBrandChoice(item, group) {
  const style = brandStyleNow();
  const asset = `@builtin/${libDir(item, group, style)}/${item.slug}`;
  if (!window.__fgEditor?.setBadgeAsset?.(asset)) return;
  brandLibState.recent = [item.slug, ...brandLibState.recent.filter((s) => s !== item.slug)];
  saveBrandLib();
  toast("ok", t("brandLib.applied", { name: brandLabel(item) }));
  rebuildBrandViews();
}
function rebuildBrandViews() {
  renderBrandLibrary();
  renderNow();
}
function badgeTarget() {
  return window.__fgEditor?.badgeTarget?.() ?? null;
}
function updateBrandDetected() {
  const info = state.photos[0]?.exif;
  if (!info || !info.brand_slug) { $("brandDetected").textContent = t("brand.detectedNone"); return; }
  const lens = info.lens_slug && info.lens_slug !== info.brand_slug ? ` (+${info.lens_slug})` : "";
  $("brandDetected").textContent = t("brand.detected", { brand: info.brand_slug + lens });
}

const SAMPLE_PHOTOS = [
  { file: "sony-a7r3.jpg", key: "samples.sony" },
  { file: "nikon-z6ii.jpg", key: "samples.nikon" },
  { file: "canon-r7.jpg", key: "samples.canon" },
];
async function loadSamplePhoto(file) {
  try {
    const res = await fetch(`./examples/${file}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    await acceptFiles([new File([blob], file, { type: blob.type || "image/jpeg" })]);
  } catch (e) {
    toast("error", `${file}: ${e.message || e}`);
  }
}
function buildSampleRow() {
  const row = $("sampleRow");
  if (!row) return;
  row.innerHTML = "";
  const label = document.createElement("span");
  label.className = "muted";
  label.textContent = t("samples.label");
  row.appendChild(label);
  for (const s of SAMPLE_PHOTOS) {
    const btn = document.createElement("button");
    btn.className = "btn small ghost sample-chip";
    btn.textContent = t(s.key);
    btn.onclick = () => loadSamplePhoto(s.file);
    row.appendChild(btn);
  }
}

/* --------------------------------------------------------------- photos */
/* v0.6.0 (contract Q10): HEIC/HEIF is decoded fully in-browser by a lazily
   imported libheif-js wasm bundle (vendored under web/vendor/libheif/, LGPL-3.0,
   see docs/licenses/ and docs/CREDITS.md). The module is an EXTERNAL file loaded
   via dynamic import() on first HEIC drop: on a first offline visit the import
   fails and we degrade to the err.heicOffline toast. Photos never leave the
   machine (PRD G1). HEIC EXIF is out of scope: probe_exif on the original bytes
   may return null and the converted JPEG carries none. */
const HEIC_RE = /\.(heic|heif)$/i;
const HEIC_MAX_BYTES = 64 * 1024 * 1024;
const HEIC_MAX_PIXELS = 40e6;
let heifModulePromise = null;
async function loadHeifModule() {
  if (!heifModulePromise) {
    heifModulePromise = import("./vendor/libheif/libheif-bundle.mjs")
      .then((mod) => {
        const factory = mod?.default ?? mod;
        const out = typeof factory === "function" ? factory() : factory;
        return out?.then ? out : Promise.resolve(out);
      })
      .then((libheif) => {
        if (!libheif?.HeifDecoder) throw new Error("libheif API missing");
        return libheif;
      })
      .catch((e) => { heifModulePromise = null; throw e; });
  }
  return heifModulePromise;
}
/* Cheap container sniff so junk `.heic` files never load the 2MB module nor
   make the libheif wasm print parse diagnostics to the console. */
function looksLikeHeif(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return false;
  const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (tag(4) !== "ftyp") return false;
  return /^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1|avif|avis|miaf)$/.test(tag(8));
}
async function rgbaToJpeg(imageData, width, height) {
  if (typeof OffscreenCanvas === "function") {
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext("2d").putImageData(new ImageData(imageData.data, width, height), 0, 0);
    return canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 });
  }
  const canvas = document.createElement("canvas");
  canvas.width = width; canvas.height = height;
  canvas.getContext("2d").putImageData(new ImageData(imageData.data, width, height), 0, 0);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
}
/// Decode one HEIC/HEIF File to a JPEG File. Returns { file, probeBytes } or
/// null (a localized toast has already been shown).
async function heicToJpeg(file) {
  if (file.size > HEIC_MAX_BYTES) { toast("error", t("err.heicTooLarge")); return null; }
  let bytes;
  try { bytes = new Uint8Array(await file.arrayBuffer()); } catch { toast("error", t("err.heic")); return null; }
  if (!looksLikeHeif(bytes)) { toast("error", t("err.heic")); return null; }
  let libheif;
  try {
    libheif = await loadHeifModule();
  } catch {
    toast("error", t("err.heicOffline"));
    return null;
  }
  let image = null;
  try {
    image = new libheif.HeifDecoder().decode(bytes)?.[0] ?? null;
    if (!image) throw new Error("no image");
    const width = image.get_width();
    const height = image.get_height();
    if (width <= 0 || height <= 0) throw new Error("bad dimensions");
    if (width * height >= HEIC_MAX_PIXELS) { toast("error", t("err.heicTooLarge")); return null; }
    const imageData = { data: new Uint8ClampedArray(width * height * 4), width, height };
    await new Promise((resolve, reject) => {
      image.display(imageData, (out) => (out ? resolve() : reject(new Error("display failed"))));
    });
    const blob = await rgbaToJpeg(imageData, width, height);
    if (!blob) throw new Error("encode failed");
    return {
      file: new File([blob], file.name.replace(HEIC_RE, "") + ".jpg", { type: "image/jpeg" }),
      probeBytes: bytes,
    };
  } catch {
    toast("error", t("err.heic"));
    return null;
  } finally {
    try { image?.free?.(); } catch { /* best effort */ }
  }
}
async function acceptFiles(fileList, opts = {}) {
  // P7: a canvas drop on an existing free collage appends; every other entry
  // point (button, file picker, paste) keeps the historical clear-and-rebuild.
  const append = opts.append === true && state.freeCollage === true;
  const files = [...fileList].filter((f) => /image\//.test(f.type) || /\.(jpe?g|png|webp|tiff?|heic|heif)$/i.test(f.name));
  if (!files.length) { toast("error", t("err.decode")); return; }
  // P2 (night7 FG-⑨): hard preflight before any byte is decoded — an over-limit
  // drop used to OOM the WebView halfway through (50 × 30 MB ≈ 1.5 GB). The
  // 64-file cap also surfaces the engine's free-collage item limit up front
  // instead of failing late at render time.
  const verdict = validateImport(files, IMPORT_LIMITS, {
    count: append ? state.photos.length : 0,
    bytes: append ? state.photos.reduce((s, p) => s + (p.bytes?.length || 0), 0) : 0,
  });
  if (!verdict.ok) {
    toast("error", verdict.code === "tooMany"
      ? t("err.importTooMany", { n: verdict.count, max: verdict.max })
      : t("err.importTooLarge", { mb: Math.round(verdict.bytes / 1048576), maxMb: Math.round(verdict.max / 1048576) }));
    return;
  }
  const prepared = [];
  for (const f of files) {
    if (HEIC_RE.test(f.name)) {
      const decoded = await heicToJpeg(f);
      if (decoded) prepared.push({ file: decoded.file, name: f.name, probeBytes: decoded.probeBytes });
    } else {
      prepared.push({ file: f, name: f.name });
    }
  }
  if (!prepared.length) return;
  if (!append) state.photos = [];
  const firstAdded = state.photos.length;
  for (const item of prepared) {
    try {
      const bytes = new Uint8Array(await item.file.arrayBuffer());
      let exif = null;
      const probeSrc = item.probeBytes ?? bytes;
      try { exif = JSON.parse(state.engine.probe_exif(probeSrc)); } catch { /* no exif */ }
      if (!exif && item.probeBytes) {
        try { exif = JSON.parse(state.engine.probe_exif(bytes)); } catch { /* no exif */ }
      }
      const photo = { bytes, name: item.name, exif };
      // Free-collage overlay needs the oriented aspect ratio the engine uses.
      try {
        const bmp = await createImageBitmap(new Blob([bytes]), { imageOrientation: "from-image" });
        photo.ar = bmp.height / bmp.width;
        bmp.close?.();
      } catch { /* overlay falls back to a default box height */ }
      state.photos.push(photo);
    } catch (e) {
      toast("error", `${item.name}: ${e.message || e}`);
    }
  }
  if (!state.photos.length) return;
  if (!append) {
    if (state.freeCollage) state.freeSpec = freeSpecDefault();
  } else {
    if (!state.freeSpec) state.freeSpec = freeSpecDefault();
    appendFreePhotos(firstAdded, state.photos.length, opts.point);
  }
  updateFileMeta();
  showExif();
  updateBrandDetected();
  await showSource();
  await renderNow();
  if (append) window.__fgEditor?.onModeChanged?.("collage");
  syncCompare();
}
function updateFileMeta() {
  const meta = $("fileMeta");
  meta.innerHTML = "";
  if (!state.photos.length) return;
  const s = document.createElement("span");
  s.className = "name";
  s.textContent = state.photos.length === 1 ? state.photos[0].name : t("drop.multi", { n: state.photos.length });
  meta.appendChild(s);
  if (state.photos[0]) {
    const kb = state.photos[0].bytes.length / 1024;
    const info = document.createElement("span");
    info.className = "muted";
    info.textContent = kb > 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb.toFixed(0)} KB`;
    meta.appendChild(info);
  }
}
async function showSource() {
  if (state.sourceUrl) URL.revokeObjectURL(state.sourceUrl);
  if (!state.photos.length) return;
  state.sourceUrl = URL.createObjectURL(new Blob([state.photos[0].bytes]));
  setStage(state.sourceUrl, t("stage.original"));
  syncCompare();
}

/* v0.9.4: double-buffered stage. The previous frame stays visible until the
   new one decodes (no innerHTML wipe, no blank flash, the overlay survives),
   which also keeps canvas clicks working during a re-render. */
function setStage(url, label) {
  const wrap = $("canvasWrap");
  let img = wrap.querySelector("img");
  if (!img) {
    img = new Image();
    wrap.appendChild(img);
  }
  // v0.9.4: the element is reused across renders — drop the template-preview
  // marker so the DOM always describes what is actually displayed.
  img.classList.remove("template-preview");
  state.stageSeq = (state.stageSeq ?? 0) + 1;
  const seq = state.stageSeq;
  // v0.9.4: every render used to leak its full-size blob URL (the renderer's
  // memory grew for the whole session). Keep only the URL on screen and revoke
  // the previous one once the new frame has decoded.
  const prevUrl = state.stageUrl;
  state.stageUrl = url;
  const dropPrev = () => {
    if (prevUrl && prevUrl !== url && prevUrl !== state.sourceUrl) URL.revokeObjectURL(prevUrl);
  };
  img.onload = async () => {
    img.classList.add("shown");
    updateStageSize();
    if (state.view === "editor" && state.zoom.autoFit) fitStage();
    dropPrev();
    try { await window.__fgEditor?.onStageLoaded?.(); } catch (e) { console.error("stage refresh:", e); }
    state.stagePainted = seq;
    if (compareVisible()) syncCompareOverlay();
    syncLayoutGuidesButton();
  };
  img.onerror = () => { dropPrev(); };
  img.src = url;
  window.__fgEditor?.onStage?.(img);
  $("stagePlaceholder").classList.add("hidden");
  if (label) $("stageLabel").textContent = label;
}

/* ------------------------------------------- P8: compare with the original */
/* Hold "\" or long-press the canvas (500 ms) to put the untouched source photo
   on top of the rendered stage. The overlay reuses state.sourceUrl — the blob
   URL created by showSource() — so comparing never decodes the photo a second
   time (a 60 MP RGBA buffer would cost ~240 MB). It is pure DOM: the renderer
   is not called while the overlay is held, and the overlay mirrors the canvas
   transform so it tracks zoom/pan. */
const COMPARE_LONG_PRESS_MS = 500;
const COMPARE_MOVE_TOLERANCE = 8;
let compareSticky = false;    // toolbar toggle latched on
let compareKeyHeld = false;   // "\" currently held
let compareLongHeld = false;  // canvas long press currently held
let comparePress = null;      // pending long-press gesture
let compareLongTimer = null;
let compareObserver = null;

function compareReady() {
  return !!state.sourceUrl && state.photos.length > 0;
}
function compareVisible() {
  return compareSticky || compareKeyHeld || compareLongHeld;
}
function compareTyping(el) {
  const node = el ?? document.activeElement;
  return !!node && (node.isContentEditable === true || /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName || ""));
}
function syncCompareButton() {
  const btn = $("compareBtn");
  if (!btn) return;
  const ready = compareReady();
  btn.disabled = !ready;
  btn.classList.toggle("on", ready && compareSticky);
  btn.setAttribute("aria-pressed", String(ready && compareSticky));
}
function stopCompareObserver() {
  if (!compareObserver) return;
  compareObserver.disconnect();
  compareObserver = null;
}
function startCompareObserver() {
  if (compareObserver || typeof MutationObserver === "undefined") return;
  const wrap = $("canvasWrap");
  const stage = wrap?.querySelector("img");
  if (!wrap || !stage) return;
  compareObserver = new MutationObserver(() => syncCompareOverlay());
  compareObserver.observe(wrap, { attributes: true, attributeFilter: ["style"] });
  compareObserver.observe(stage, { attributes: true, attributeFilter: ["style", "src"] });
}
function syncCompareOverlay() {
  const ov = $("compareOverlay");
  const img = $("compareImg");
  if (!ov || !img) return;
  const wrap = $("canvasWrap");
  const stage = wrap?.querySelector("img");
  if (!compareVisible() || !compareReady() || state.view !== "editor" || !stage || !stage.naturalWidth) {
    ov.classList.add("hidden");
    stopCompareObserver();
    return;
  }
  // P8: the original photo is drawn into the frame photo zone, not over the
  // whole frame. Extend templates pad the frame, so stretching the source over
  // the stage would show the photo where the rendered frame has whitespace.
  const frame = window.__fgEditor?.boxFrame?.();
  const zone = window.__fgEditor?.photoZone?.();
  if (!frame || !frame.w || !frame.h || !zone || !zone.w || !zone.h) {
    ov.classList.add("hidden");
    stopCompareObserver();
    return;
  }
  if (img.getAttribute("src") !== state.sourceUrl) img.src = state.sourceUrl;
  const transform = getComputedStyle(wrap).transform;
  ov.style.transform = transform && transform !== "none" ? transform : "";
  const sx = stage.offsetWidth / frame.w;
  const sy = stage.offsetHeight / frame.h;
  img.style.left = `${stage.offsetLeft + zone.x * sx}px`;
  img.style.top = `${stage.offsetTop + zone.y * sy}px`;
  img.style.width = `${zone.w * sx}px`;
  img.style.height = `${zone.h * sy}px`;
  ov.classList.remove("hidden");
  startCompareObserver();
}
function syncCompare() {
  syncCompareButton();
  syncCompareOverlay();
}
function clearComparePress() {
  if (compareLongTimer) clearTimeout(compareLongTimer);
  compareLongTimer = null;
  comparePress = null;
}
/* Leaving the editor drops any latched/held compare state so the wall never
   inherits a stale overlay. */
function resetCompare() {
  compareSticky = false;
  compareKeyHeld = false;
  compareLongHeld = false;
  clearComparePress();
  syncCompare();
}
function wireCompare() {
  $("compareBtn")?.addEventListener("click", () => {
    if (!compareReady()) return;
    compareSticky = !compareSticky;
    syncCompare();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key !== "\\" && e.code !== "Backslash") return;
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || compareTyping()) return;
    if (!compareReady() || compareKeyHeld) return;
    compareKeyHeld = true;
    syncCompare();
  });
  window.addEventListener("keyup", (e) => {
    if (e.key !== "\\" && e.code !== "Backslash") return;
    if (!compareKeyHeld) return;
    compareKeyHeld = false;
    syncCompare();
  });
  window.addEventListener("blur", () => {
    if (!compareKeyHeld && !compareLongHeld) return;
    compareKeyHeld = false;
    compareLongHeld = false;
    clearComparePress();
    syncCompare();
  });
  const vp = $("viewport");
  if (!vp) return;
  vp.addEventListener("pointerdown", (e) => {
    if (!compareReady() || compareVisible() || e.button !== 0) return;
    if (e.target.closest?.(".handle, .crop-rect")) return;
    // Move-tolerant hold: a drag/scroll cancels before the timer fires, so the
    // existing select/move/pan gestures keep working unchanged.
    comparePress = { x: e.clientX, y: e.clientY, pointerId: e.pointerId, activated: false };
    clearTimeout(compareLongTimer);
    compareLongTimer = setTimeout(() => {
      const press = comparePress;
      if (!press || press.activated || compareVisible() || !compareReady()) return;
      press.activated = true;
      compareLongHeld = true;
      syncCompare();
    }, COMPARE_LONG_PRESS_MS);
  }, { capture: true });
  window.addEventListener("pointermove", (e) => {
    const press = comparePress;
    if (!press || press.activated || e.pointerId !== press.pointerId) return;
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) <= COMPARE_MOVE_TOLERANCE) return;
    clearComparePress();
  });
  const endPress = (e) => {
    const press = comparePress;
    if (!press) return;
    if (e.pointerId !== undefined && e.pointerId !== press.pointerId) return;
    clearComparePress();
    if (compareLongHeld) {
      compareLongHeld = false;
      syncCompare();
    }
  };
  window.addEventListener("pointerup", endPress);
  window.addEventListener("pointercancel", endPress);
}

/* ------------------------------------------- P6: read-only layout guides */
/* Session-only toggle: no localStorage key, so a reload starts with the layer
   off. The editor owns the geometry; app.js only mirrors the button state. */
function layoutGuidesReady() {
  return state.view === "editor" && state.mode === "frame" && state.photos.length > 0
    && !!window.__fgEditor?.setLayoutGuides;
}
function layoutGuidesOn() {
  return window.__fgEditor?.layoutGuidesOn?.() === true;
}
function syncLayoutGuidesButton() {
  const btn = $("layoutZonesBtn");
  if (!btn) return;
  const ready = layoutGuidesReady();
  const on = ready && layoutGuidesOn();
  btn.disabled = !ready;
  btn.classList.toggle("on", on);
  btn.setAttribute("aria-pressed", String(on));
}
function wireLayoutGuides() {
  $("layoutZonesBtn")?.addEventListener("click", () => {
    if (!layoutGuidesReady()) return;
    const next = !layoutGuidesOn();
    window.__fgEditor?.setLayoutGuides?.(next);
    syncLayoutGuidesButton();
  });
}

/* -------------------------------------------------------------- exif panel */
/* Fuji recipe keys exposed by the engine `exif.get()` (v0.5.0 M2). Rows are
   only emitted for values that are actually present — never fabricated. */
const FUJI_KEYS = [
  ["film_mode", "exif.fuji.film_mode"],
  ["wb_mode", "exif.fuji.wb_mode"],
  ["wb_shift", "exif.fuji.wb_shift"],
  ["dynamic_range", "exif.fuji.dynamic_range"],
  ["highlight_tone", "exif.fuji.highlight_tone"],
  ["shadow_tone", "exif.fuji.shadow_tone"],
  ["color_chrome", "exif.fuji.color_chrome"],
  ["chrome_fx_blue", "exif.fuji.chrome_fx_blue"],
  ["grain", "exif.fuji.grain"],
  ["fuji_sharpness", "exif.fuji.sharpness"],
  ["fuji_saturation", "exif.fuji.saturation"],
  ["fuji_nr", "exif.fuji.nr"],
  ["fuji_clarity", "exif.fuji.clarity"],
  ["fuji_lut1", "exif.fuji.lut1"],
  ["fuji_lut2", "exif.fuji.lut2"],
];
function fujiRows(info) {
  if (!info) return [];
  const rows = [];
  for (const [key, label] of FUJI_KEYS) {
    if (key === "wb_shift") {
      const r = info.wb_shift_r, b = info.wb_shift_b;
      if (r == null && b == null) continue;
      rows.push([label, `${r ?? "0"} / ${b ?? "0"}`]);
      continue;
    }
    const v = info[key];
    if (v === null || v === undefined || v === "") continue;
    rows.push([label, String(v)]);
  }
  return rows;
}
function showExif() {
  const dl = $("exifList");
  dl.innerHTML = "";
  const info = state.photos[0]?.exif;
  if (!info) { $("exifEmpty").classList.remove("hidden"); dl.classList.add("hidden"); hideFujiGroup(); return; }
  $("exifEmpty").classList.add("hidden");
  dl.classList.remove("hidden");
  const rows = [
    ["exif.make", info.make], ["exif.model", info.model_pretty ?? info.model],
    ["exif.lens", info.lens], ["exif.focal", info.focal_mm != null ? `${info.focal_mm} mm` : null],
    ["exif.aperture", info.aperture != null ? `f/${info.aperture}` : null],
    ["exif.shutter", info.shutter], ["exif.iso", info.iso],
    ["exif.datetime", info.datetime], ["exif.orientation", info.orientation],
  ];
  for (const [key, val] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = t(key);
    const dd = document.createElement("dd");
    if (val === null || val === undefined || val === "") { dd.textContent = "—"; dd.className = "none"; }
    else dd.textContent = String(val);
    dl.appendChild(dt); dl.appendChild(dd);
  }
  showFujiGroup(info);
}
function hideFujiGroup() {
  const group = $("fujiGroup");
  if (!group) return;
  group.classList.add("hidden");
  const list = $("fujiList");
  if (list) list.innerHTML = "";
}
function showFujiGroup(info) {
  const group = $("fujiGroup");
  const list = $("fujiList");
  if (!group || !list) return;
  const rows = fujiRows(info);
  list.innerHTML = "";
  for (const [label, val] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = val;
    list.appendChild(dt); list.appendChild(dd);
  }
  group.classList.toggle("hidden", rows.length === 0);
}

/* ----------------------------------------------------------- line editor UI */
const EDITABLE_FIELDS = ["model_pretty", "make", "lens", "focal", "aperture", "shutter", "iso", "datetime", "brand_slug", "lens_slug"];
// v1.4.0: `infoBlock` is a top-level template field, not a layer, so its lines were
// unreachable from the line editor (v1.0.0 migration debt). Keying the edits under
// this synthetic id lets one editor drive both shapes: `InfoLine` and a text layer's
// `content[]` item are the same shape (`{ expr, fallback?, role? }`), and only the
// info block carries `role`.
const INFO_BLOCK_KEY = "infoBlock";
const INFO_ROLES = [["display", "exifEdit.roleDisplay"], ["support", "exifEdit.roleSupport"], ["detail", "exifEdit.roleDetail"]];
// The engine rejects an info block with 0 or 4+ lines (`validate_info_block`), so the
// editor must never let the user cross that boundary.
const INFO_MIN_LINES = 1;
const INFO_MAX_LINES = 3;
function buildLineEditor() {
  const box = $("lineEditor");
  box.innerHTML = "";
  const tpl = currentTemplateObject();
  if (!tpl) return;
  const put = (key, items, rebuild) => {
    setLayerEdits(state.templateId, { ...getLayerEdits(state.templateId), [key]: items });
    if (rebuild) buildLineEditor();
    renderNow();
  };
  const group = (label, key, items, opts) => {
    const roles = opts?.roles ?? null;
    const div = document.createElement("div");
    div.style.marginBottom = "8px";
    const head = document.createElement("div");
    head.className = "muted";
    head.style.margin = "4px 0 4px";
    head.textContent = label;
    div.appendChild(head);
    items.forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = "line-item";
      const text = itemToText(item);
      if (text === null) {
        const ro = document.createElement("span");
        ro.className = "ro";
        ro.textContent = item.expr + "  ·  " + t("exifEdit.advanced");
        ro.title = item.expr;
        row.appendChild(ro);
      } else {
        const input = document.createElement("input");
        input.type = "text";
        input.value = text;
        input.onchange = () => {
          const rebuilt = textToItem(input.value, item.fallback);
          // keep the semantic role across a text edit (only info blocks have one)
          const next = [...items];
          next[idx] = item.role ? { ...rebuilt, role: item.role } : rebuilt;
          put(key, next, false);
        };
        row.appendChild(input);
      }
      if (roles) {
        const sel = document.createElement("select");
        sel.className = "info-role";
        sel.title = t("exifEdit.role");
        for (const [value, labelKey] of roles) {
          const o = document.createElement("option");
          o.value = value;
          o.textContent = t(labelKey);
          if ((item.role ?? "support") === value) o.selected = true;
          sel.appendChild(o);
        }
        sel.onchange = () => {
          const next = [...items];
          next[idx] = { ...item, role: sel.value };
          put(key, next, true);
        };
        row.appendChild(sel);
      }
      const mk = (label, fn, title) => {
        const b = document.createElement("button");
        b.className = "mini"; b.textContent = label; b.title = title ?? "";
        b.onclick = fn;
        row.appendChild(b);
        return b;
      };
      mk("↑", () => {
        const j = idx - 1;
        if (j < 0) return;
        const next = [...items];
        [next[idx], next[j]] = [next[j], next[idx]];
        put(key, next, true);
      });
      mk("↓", () => {
        const j = idx + 1;
        if (j >= items.length) return;
        const next = [...items];
        [next[idx], next[j]] = [next[j], next[idx]];
        put(key, next, true);
      });
      const del = mk("✕", () => put(key, items.filter((_, i) => i !== idx), true), "delete");
      if (items.length <= (opts?.min ?? 0)) del.disabled = true;
      div.appendChild(row);
    });
    const add = document.createElement("button");
    add.className = "mini"; add.style.width = "auto"; add.style.padding = "0 8px";
    add.textContent = t("exifEdit.add");
    if (items.length >= (opts?.max ?? Infinity)) {
      add.disabled = true;
      add.title = t("exifEdit.maxLines");
    }
    add.onclick = () => {
      const fresh = { expr: t("layer.newTextExpr"), fallback: null };
      put(key, [...items, roles ? { ...fresh, role: "detail" } : fresh], true);
    };
    div.appendChild(add);
    box.appendChild(div);
  };

  const edits = getLayerEdits(state.templateId);
  for (const layer of (tpl.layers ?? []).filter((l) => l.type === "text")) {
    group(layer.id, layer.id, edits[layer.id] ?? layer.content ?? [], {});
  }
  const ib = tpl.infoBlock;
  if (ib?.lines?.length) {
    group(t("exifEdit.infoBlock"), INFO_BLOCK_KEY, edits[INFO_BLOCK_KEY] ?? ib.lines, {
      roles: INFO_ROLES,
      min: INFO_MIN_LINES,
      max: INFO_MAX_LINES,
    });
  }
  // field chips
  const chips = $("fieldChips");
  chips.innerHTML = "";
  const lastInput = () => document.activeElement && document.activeElement.tagName === "INPUT" ? document.activeElement : null;
  for (const f of EDITABLE_FIELDS) {
    const b = document.createElement("button");
    b.textContent = `{${f}}`;
    b.onclick = () => {
      const input = lastInput();
      if (!input) return;
      const pos = input.selectionStart ?? input.value.length;
      input.value = input.value.slice(0, pos) + `{${f}}` + input.value.slice(pos);
      input.dispatchEvent(new Event("change"));
    };
    chips.appendChild(b);
  }
}
/* ------------------------------------------------------------- tweaks UI */
function updateTweakUI() {
  const o = state.templateId ? loadOverrides(state.templateId) : {};
  $("sizeRange").value = o.fontSizeScale ?? 1;
  $("sizeVal").textContent = `${Math.round((o.fontSizeScale ?? 1) * 100)}%`;
  $("padRange").value = o.paddingScale ?? 1;
  $("padVal").textContent = `${Math.round((o.paddingScale ?? 1) * 100)}%`;
  $("useColor").checked = !!o.useColor;
  $("colorPick").value = o.textColor ?? "#111111";
  $("colorPick").disabled = !o.useColor;
  // font select
  const sel = $("fontSelect");
  sel.innerHTML = "";
  const def = document.createElement("option");
  def.value = ""; def.textContent = t("tweak.fontDefault");
  sel.appendChild(def);
  const seenFamilies = new Set();
  for (const f of state.fonts) {
    if (seenFamilies.has(f.family)) continue;
    seenFamilies.add(f.family);
    const opt = document.createElement("option");
    opt.value = f.family; opt.textContent = f.family;
    sel.appendChild(opt);
  }
  sel.value = o.fontFamily || (state.fonts.some((f) => f.family === settings.fontFamily) ? settings.fontFamily : "");
}

async function ensureFont(family, { primary = false } = {}) {
  if (!family) return;
  if (!primary && state.loadedFonts.has(family)) return;
  // v0.7.0: one family can ship several weight files; register every face so
  // the engine can pick by `font.weight`. `primary` limits the fetch to the
  // Regular face (fast boot); a later full call still registers the rest.
  let metas = state.fonts.filter((f) => f.family === family && f.file);
  if (primary && metas.length > 1) {
    const regular = metas.find((f) => f.weight === 400) ?? metas[0];
    metas = [regular];
  }
  const user = state.userFonts?.find((f) => f.family === family);
  if (!metas.length && !user) return;
  try {
    for (const meta of metas.length ? metas : [user]) {
      const key = `${family}:${meta.file ?? "user"}`;
      if (state.loadedFiles.has(key)) continue;
      let bytes;
      if (meta.file) {
        const res = await fetchWithTimeout(`${BASE}fonts/engine/${meta.file}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        bytes = new Uint8Array(await res.arrayBuffer());
      } else {
        bytes = meta.bytes instanceof Uint8Array ? meta.bytes : new Uint8Array(meta.bytes);
      }
      state.engine.add_font(family, bytes);
      state.loadedFiles.add(key);
    }
    if (!primary) state.loadedFonts.add(family);
  } catch (e) {
    surfaceError(`${t("err.font")} ${family}`, e);
  }
}

/// v0.7.0: make sure every font family referenced by the template JSON is
/// registered before rendering (CJK faces are lazy and not warmed at boot).
/// Bounded: a stalled font fetch must not hang the render forever.
async function ensureTemplateFonts(jsonText) {
  const families = new Set();
  for (const m of String(jsonText).matchAll(/"(?:family|fontFamily)"\s*:\s*\[([^\]]*)\]/g)) {
    for (const q of m[1].matchAll(/"([^"]+)"/g)) families.add(q[1]);
  }
  await withTimeout(Promise.all([...families].map((f) => ensureFont(f))), 12000);
}

/* ------------------------------------------------------ font warmup (v0.6.0) */
/* Contract Q10 「引擎字体离线预缓存」 after boot (first paint done) fetch the
   engine fonts that are not loaded yet, ONE AT A TIME, so the Service Worker
   fetch handler caches every successful GET for offline use. Deliberately NOT
   part of the SW install-time PRECACHE (~15MB would slow first paint). The
   page also writes into CacheStorage directly so fonts warm up even when the
   SW is bypassed/absent (Tauri, first visit, automation). Exposed as
   window.__fg.warmFonts / warmFontsStatus for the E2E gate. */
const FONT_CACHE_PREFIX = "framegeist-";
const fontWarm = {
  status: "idle", engineFonts: 0, loaded: 0, total: 0, done: 0,
  cached: 0, maxInflight: 0, cache: null, startedAt: 0, finishedAt: 0,
};
function warmFontsStatus() { return { ...fontWarm }; }
let fontWarmPromise = null;
function warmEngineFonts() {
  if (fontWarmPromise) return fontWarmPromise;
  fontWarmPromise = (async () => {
    fontWarm.status = "running";
    fontWarm.startedAt = Date.now();
    fontWarm.engineFonts = new Set(state.fonts.filter((f) => !f.lazy).map((f) => f.family)).size;
    fontWarm.loaded = state.loadedFonts.size;
    const candidates = [...new Set(state.fonts.filter((f) => !f.lazy).map((f) => f.family))]
      .filter((family) => !state.loadedFonts.has(family));
    fontWarm.total = candidates.length;
    let cache = null;
    try {
      const keys = await caches.keys();
      const key = keys.find((k) => k.startsWith(FONT_CACHE_PREFIX)) ?? `${FONT_CACHE_PREFIX}0.6.0`;
      cache = await caches.open(key);
      fontWarm.cache = key;
    } catch { /* CacheStorage unavailable: still warm the HTTP cache */ }
    for (const family of candidates) {
      fontWarm.maxInflight = Math.max(fontWarm.maxInflight, 1);
      for (const f of state.fonts.filter((x) => x.family === family && x.file)) {
        try {
          const url = new URL(`fonts/engine/${f.file}`, document.baseURI).href;
          const res = await fetchWithTimeout(url, 20000);
          if (res?.ok && cache) {
            await cache.put(new Request(url), res.clone());
            fontWarm.cached++;
          }
        } catch { /* offline: retried on a later visit */ }
      }
      fontWarm.done++;
      await sleep(60); // idle gap: keeps exactly one request in flight
    }
    fontWarm.status = "done";
    fontWarm.finishedAt = Date.now();
  })().catch(() => { fontWarm.status = "done"; });
  return fontWarmPromise;
}
function requestFontWarmup() {
  const run = () => { warmEngineFonts(); };
  if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(run, { timeout: 4000 });
  else setTimeout(run, 1500);
}

/* ----------------------------------------------------------------- render */
function renderOverridesJson() { return buildOverridesJson(); }

const builtinAssetCache = new Set();
/// Faces that actually reached the engine, for the E2E gate: `performance`
/// entries cannot prove registration (the cache dedupes by slug, so an asset
/// requested by an earlier test produces no new network entry).
const registeredBuiltinAssets = new Set();
/// Every face the engine may pick between, in load order. The primary face and
/// its light variant cover the common case; `-mono` backs the v0.9 "colourful
/// mark below 3:1 falls back to black" contract and `-accent` backs the v1.4.0
/// official accent face — neither was ever registered here, so both were dead
/// code in the browser (only the CLI, which falls back to disk, could use them).
/// `res.ok` keeps absent faces a no-op, so the matrix may stay a superset.
const BUILTIN_FACES = ["", "-light", "-mono", "-accent"];
/// Fetch and register built-in image assets
/// (@builtin/<kind>/<slug>{,-light,-mono,-accent}.png) on demand — the WASM
/// engine has no filesystem (v0.3.0 T-A fix).
async function ensureBuiltinAssets(templateJson) {
  const wanted = new Set();
  for (const m of String(templateJson).matchAll(/@builtin\/([a-z]+)\/([a-z0-9-]+)/g)) {
    wanted.add(`${m[1]}/${m[2]}`);
  }
  const info = state.photos[0]?.exif;
  if (info?.brand_slug) wanted.add(`brand/${info.brand_slug}`);
  if (info?.lens_slug) wanted.add(`brand/${info.lens_slug}`);
  if (info?.lens_series) wanted.add(`series/${info.lens_series}`);
  for (const key of wanted) {
    if (builtinAssetCache.has(key)) continue;
    builtinAssetCache.add(key);
    const [kind, slug] = key.split("/");
    for (const variant of BUILTIN_FACES) {
      try {
        const res = await fetch(`${BASE}${kind}/${slug}${variant}.png`);
        if (!res.ok) continue;
        state.engine.register_asset(
          `@builtin/${kind}/${slug}${variant}`,
          new Uint8Array(await res.arrayBuffer()),
        );
        registeredBuiltinAssets.add(`${kind}/${slug}${variant}`);
      } catch { /* missing asset -> blank slot (by design) */ }
    }
  }
}

async function fastPreviewRgba(photoBytes) {
  const blob = new Blob([photoBytes]);
  const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
  const cap = PREVIEW_MAX_EDGE;
  const scale = Math.min(1, cap / Math.max(bmp.width, bmp.height));
  // v0.9.4: ceil (not round) so preview dims match the engine decode exactly —
  // boxes are computed from the same capped size.
  const w = Math.max(1, Math.ceil(bmp.width * scale));
  const h = Math.max(1, Math.ceil(bmp.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bmp, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  bmp.close();
  return { rgba: new Uint8Array(data.buffer.slice(0)), w, h };
}

let renderToken = 0;
async function renderNow() {
  if (!state.engine || !state.photos.length) { showTemplatePreview(); return; }
  const token = ++renderToken;
  // v0.9.4: render request/completion counters. A render triggered by a
  // synchronous `change` event can finish inside the very same task, so the
  // test harness cannot rely on writing a sentinel into the stage label.
  // renderReq increments when a render is asked for; renderDone only when the
  // newest request finishes (success or error).
  const req = (state.renderReq ?? 0) + 1;
  state.renderReq = req;
  setStatus("busy", t("status.rendering"));
  const skeletonTimer = setTimeout(() => $("skeleton").classList.add("on"), 250);
  const t0 = performance.now();
  try {
    let out;
    let fmt = "jpeg";
    if (state.mode === "frame") {
      await ensureFont(loadOverrides(state.templateId).fontFamily || settings.fontFamily);
      await ensureBrandKitAssets();
      const tpl = effectiveTemplateJson();
      await ensureTemplateFonts(tpl);
      await ensureBuiltinAssets(tpl);
      const ojson = renderOverridesJson();
      if ($("preview").checked) {
        try {
          const { rgba, w, h } = await fastPreviewRgba(state.photos[0].bytes);
          out = state.engine.render_raw(rgba, w, h, state.photos[0].bytes, tpl, "jpeg", ojson);
        } catch {
          out = state.engine.render_with_overrides(state.photos[0].bytes, tpl, "jpeg", true, ojson, 0, settings.keepGps);
        }
      } else {
        // Final render path: honor the selected export container (Q10).
        fmt = exportFormat();
        out = state.engine.render_with_overrides(state.photos[0].bytes, tpl, fmt, false, ojson, exportMaxEdge(), settings.keepGps);
      }
    } else if (state.freeCollage) {
      if (!state.freeSpec) state.freeSpec = freeSpecDefault();
      if (!$("preview").checked) fmt = exportFormat();
      out = state.engine.render_free_collage(
        state.photos.map((p) => p.bytes),
        JSON.stringify(state.freeSpec),
        fmt,
        $("preview").checked,
      );
    } else {
      if (!$("preview").checked) fmt = exportFormat();
      const lay = await (await fetch(BASE + `layouts/${state.layoutId}.json`)).text();
      out = state.engine.render_collage(state.photos.map((p) => p.bytes), lay, fmt, $("preview").checked);
    }
    if (token !== renderToken) return;
    const ms = (performance.now() - t0).toFixed(0);
    state.lastRender = out;
    const ext = EXPORT_FORMATS[fmt].ext;
    state.lastRenderName = state.mode === "frame"
      ? `${stem(state.photos[0].name)}-${state.templateId}.${ext}`
      : state.freeCollage
        ? `framegeist-free-collage.${ext}`
        : `framegeist-collage-${state.layoutId}.${ext}`;
    const url = URL.createObjectURL(new Blob([out], { type: EXPORT_FORMATS[fmt].mime }));
    // v0.9.4: no view transition here. The stage is double-buffered (the old
    // frame stays until the new one decodes), and a full-page view transition
    // snapshot would swallow canvas clicks for its whole duration.
    setStage(url, `${t("stage.rendered")} · ${ms} ms · ${(out.length / 1024).toFixed(0)} KB`);
    $("exportBtn").disabled = false;
    $("exportBatchBtn").classList.toggle("hidden", !(state.mode === "frame" && state.photos.length > 1));
    $("exportBatchBtn").textContent = t("btn.exportBatch", { n: state.photos.length });
    setStatus("ready", t("status.ready"));
  } catch (e) {
    if (token !== renderToken) return;
    setStatus("error", t("err.render"));
    toast("error", `${t("err.render")}: ${localizeEngineError(e)}`);
  } finally {
    if (token === renderToken) state.renderDone = req;
    clearTimeout(skeletonTimer);
    $("skeleton").classList.remove("on");
  }
}

/* -------------------------------------------------------------- zoom/pan */
function fitStage() {
  const vp = $("viewport").getBoundingClientRect();
  if (vp.width < 10 || vp.height < 10) return;
  const img = $("canvasWrap").querySelector("img");
  if (!img || !img.naturalWidth) return;
  const pad = 48;
  const scale = Math.min((vp.width - pad) / img.naturalWidth, (vp.height - pad) / img.naturalHeight, 1.6);
  const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
  state.zoom = { scale, tx: (vp.width - w) / 2, ty: (vp.height - h) / 2, autoFit: true };
  applyZoom();
}
function applyZoom() {
  const z = state.zoom;
  const wrap = $("canvasWrap");
  wrap.style.transform = `translate(${z.tx}px, ${z.ty}px) scale(${z.scale})`;
  // v0.9.0: keep handle/toolbar hit areas at screen size under zoom.
  wrap.style.setProperty("--inv-zoom", String(1 / (z.scale || 1)));
  $("zoomLabel").textContent = `${Math.round(z.scale * 100)}%`;
  const sel = $("zoomSelect");
  if (sel) {
    const pct = String(Math.round(z.scale * 100) / 100);
    sel.value = ["0.5", "0.75", "1", "1.5", "2"].includes(pct) ? pct : "fit";
  }
  updateStageSize();
}
/// v0.9.0: canvas pixel size indicator (kept fresh on zoom and image load).
function updateStageSize() {
  const img = $("canvasWrap").querySelector("img");
  const size = $("stageSize");
  if (size) size.textContent = img?.naturalWidth ? `${img.naturalWidth} × ${img.naturalHeight} px` : "";
}
function zoomBy(factor, cx, cy) {
  const vp = $("viewport").getBoundingClientRect();
  const z = state.zoom;
  const px = (cx ?? vp.width / 2 - z.tx) / z.scale;
  const py = (cy ?? vp.height / 2 - z.ty) / z.scale;
  const next = Math.min(Math.max(z.scale * factor, 0.05), 8);
  const nx = (cx ?? vp.width / 2) - px * next;
  const ny = (cy ?? vp.height / 2) - py * next;
  state.zoom = { scale: next, tx: nx, ty: ny, autoFit: false };
  applyZoom();
}
function wireViewport() {
  const vp = $("viewport");
  let spaceDown = false;
  window.addEventListener("keydown", (e) => { if (e.code === "Space" && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? "")) { spaceDown = true; vp.classList.add("space-ready"); } });
  window.addEventListener("keyup", (e) => { if (e.code === "Space") { spaceDown = false; vp.classList.remove("space-ready"); } });
  vp.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = vp.getBoundingClientRect();
    zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });
  let dragging = null;
  vp.addEventListener("pointerdown", (e) => {
    // v0.9.0: pan only with middle mouse or held Space, so plain drags stay
    // available for element move/resize (WCAG 2.5.7 alternative kept).
    if (e.button !== 1 && !spaceDown) return;
    e.preventDefault();
    dragging = { x: e.clientX, y: e.clientY, tx: state.zoom.tx, ty: state.zoom.ty };
    vp.classList.add("dragging");
    try { vp.setPointerCapture(e.pointerId); } catch { /* synthetic/stale pointer */ }
  });
  vp.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    state.zoom.tx = dragging.tx + (e.clientX - dragging.x);
    state.zoom.ty = dragging.ty + (e.clientY - dragging.y);
    state.zoom.autoFit = false;
    applyZoom();
  });
  const end = (e) => { dragging = null; vp.classList.remove("dragging"); try { vp.releasePointerCapture(e.pointerId); } catch {} };
  vp.addEventListener("pointerup", end);
  vp.addEventListener("pointercancel", end);
  // v0.5.0: double-click on the photo enters crop; elsewhere it keeps fit.
  vp.addEventListener("dblclick", (e) => {
    if (window.__fgEditor?.onStageDblClick?.(e)) return;
    fitStage();
  });
  $("zoomIn").onclick = () => zoomBy(1.25);
  $("zoomOut").onclick = () => zoomBy(1 / 1.25);
  $("zoomFit").onclick = fitStage;
  $("zoomReset").onclick = () => { state.zoom = { scale: 1, tx: 0, ty: 0, autoFit: false }; applyZoom(); };
  // v0.9.4: manual「定位到选中」— the only path that pans the stage for a selection.
  $("locateSel")?.addEventListener("click", () => window.__fgEditor?.locateSelected?.());
  $("zoomSelect")?.addEventListener("change", (e) => {
    if (e.target.value === "fit") { fitStage(); return; }
    const scale = Number(e.target.value) || 1;
    const r = vp.getBoundingClientRect();
    const z = state.zoom;
    const px = (r.width / 2 - z.tx) / z.scale;
    const py = (r.height / 2 - z.ty) / z.scale;
    state.zoom = { scale, tx: r.width / 2 - px * scale, ty: r.height / 2 - py * scale, autoFit: false };
    applyZoom();
  });
  new ResizeObserver(() => { if (state.zoom.autoFit) fitStage(); }).observe(vp);
}
/* v0.9.4: automatic panning on selection is gone (selecting a layer must not
   move the canvas). `locateSelected` in editor.js is the explicit fallback. */

/* --------------------------------------------------------- download/save */
function download(bytes, filename) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
async function saveBytes(bytes, filename, { dialog = true } = {}) {
  if (IS_TAURI) {
    try {
      if (dialog && settings.saveMode === "dialog") {
        const path = await window.__TAURI__.core.invoke("plugin:dialog|save", {
          options: { defaultPath: filename, filters: [{ name: filename.split(".").pop().toUpperCase(), extensions: [filename.split(".").pop()] }] },
        });
        if (!path) return false;
        await window.__TAURI__.core.invoke("save_file", { path, b64: b64encode(bytes) });
      } else {
        await window.__TAURI__.core.invoke("save_to_downloads", { filename, b64: b64encode(bytes) });
      }
      return true;
    } catch (e) {
      toast("error", String(e));
      return false;
    }
  }
  download(bytes, filename);
  return true;
}
function uniqueName(filename) {
  if (!state.usedNames.has(filename)) { state.usedNames.add(filename); return filename; }
  const dot = filename.lastIndexOf(".");
  const base = filename.slice(0, dot), ext = filename.slice(dot);
  let i = 2;
  while (state.usedNames.has(`${base}-${i}${ext}`)) i++;
  const name = `${base}-${i}${ext}`;
  state.usedNames.add(name);
  return name;
}

async function exportCurrent() {
  if (!state.lastRender) { toast("error", t("toast.renderFirst")); return; }
  // v0.6.0: metadata transparency before the file hits the disk.
  toast("info", settings.keepMetadata === false
    ? t("export.metaStripped")
    : settings.keepGps ? t("export.metaGps") : t("export.metaKept"));
  const name = uniqueName(state.lastRenderName);
  if (await saveBytes(state.lastRender, name, { dialog: true }))
    toast("ok", t("toast.exported", { name }));
}

/* P2 (night7 FG-⑥): batch export. The WASM render call itself is synchronous
   (one call per image), so the scheduler yields a macrotask between images —
   the page regains control, paints progress and processes the cancel click at
   least once per image instead of freezing for the whole batch. Moving the
   render into a Worker is tracked separately: the engine registers all fonts
   and builtin assets at runtime from JS and keeps no byte cache to copy from,
   so a worker needs a full state-sync protocol first. */
let batchAbort = false;

/// Lazy cancel button, placed after the 4px progress bar (inside it would be
/// clipped by `.progress { overflow: hidden }`). Takes effect between images.
function ensureProgressCancel() {
  const wrap = $("progressWrap");
  if (!wrap) return null;
  let btn = $("progressCancel");
  if (!btn) {
    btn = document.createElement("button");
    btn.id = "progressCancel";
    btn.className = "btn small ghost";
    btn.textContent = t("btn.cancel");
    btn.setAttribute("data-i18n", "btn.cancel"); // re-applied on language switch
    btn.addEventListener("click", () => {
      batchAbort = true;
      btn.disabled = true;
      setStatus("busy", t("status.cancel"));
    });
    wrap.insertAdjacentElement("afterend", btn);
  }
  btn.classList.remove("hidden");
  btn.disabled = false;
  return btn;
}

/// Shared batch epilogue: progress text, toast, hide bar + cancel button.
function finishBatchProgress(res) {
  if (res.cancelled) toast("info", t("toast.batchCancelled", { n: res.ok }));
  else toast("ok", t("toast.batchDone", { n: res.ok }));
  setStatus("ready", t("status.ready"));
  $("progressCancel")?.classList.add("hidden");
  setTimeout(() => { $("progressWrap").classList.add("hidden"); $("progressBar").style.width = "0%"; }, 1000);
}

async function exportBatch() {
  const photos = state.photos.slice();
  const tpl = effectiveTemplateJson();
  const ojson = renderOverridesJson();
  ensureProgressCancel();
  $("progressWrap").classList.remove("hidden");
  state.usedNames.clear();
  batchAbort = false;
  const res = await runBatch(photos, async (photo) => {
    const fmt = exportFormat();
    const out = state.engine.render_with_overrides(photo.bytes, tpl, fmt, false, ojson, exportMaxEdge(), settings.keepGps);
    const name = uniqueName(`${stem(photo.name)}-${state.templateId}.${EXPORT_FORMATS[fmt].ext}`);
    return await saveBytes(out, name, { dialog: false });
  }, {
    shouldStop: () => batchAbort,
    yieldMs: 180,
    onError: (e, photo) => toast("error", `${photo.name}: ${localizeEngineError(e)}`),
    onProgress: (done, total) => {
      $("progressBar").style.width = `${Math.round((done / total) * 100)}%`;
      setStatus("busy", `${done}/${total}`);
    },
  });
  finishBatchProgress(res);
}

/* ---- v1.0.0 Step 6: keyboard shortcuts, export presets, batch naming ---- */

// P3: one table drives both the key handler and the cheat sheet.
const SHORTCUTS = [
  { keys: ["E"], i18n: "sc.export", run: () => exportCurrent() },
  { keys: ["E"], ctrl: true, shift: true, i18n: "sc.exportBatch", run: () => openNameDialog() },
  { keys: ["F"], i18n: "sc.fit", run: () => { state.zoom.autoFit = true; fitStage(); } },
  { keys: ["0"], i18n: "sc.zoom100", run: () => { state.zoom.autoFit = false; state.zoom.scale = 1; applyZoom(); } },
  { keys: ["+"], i18n: "sc.zoomIn", run: () => $("zoomIn")?.click() },
  { keys: ["-"], i18n: "sc.zoomOut", run: () => $("zoomOut")?.click() },
  { keys: ["L"], i18n: "sc.locate", run: () => window.__fgEditor?.locateSelected?.() },
  { keys: ["?"], shift: true, i18n: "sc.help", run: () => toggleShortcuts() },
];
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform ?? "");
const keyLabel = (s) => `${s.ctrl ? (IS_MAC ? "⌘" : "Ctrl") + "+" : ""}${s.shift && s.keys[0] !== "?" ? "Shift+" : ""}${s.keys[0]}`;
function shortcutFor(e) {
  const key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  return SHORTCUTS.find((s) => s.keys[0].toUpperCase() === key && !!s.ctrl === (e.ctrlKey || e.metaKey) && (s.shift === undefined || s.shift === e.shiftKey));
}
function onShortcutKey(e) {
  const el = e.target;
  if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName ?? ""))) return;
  if (e.altKey) return;
  const s = shortcutFor(e);
  if (!s || (s.ctrl && !(e.ctrlKey || e.metaKey))) return;
  e.preventDefault();
  s.run();
}
let scOverlay = null;
function toggleShortcuts(force) {
  if (!scOverlay) {
    scOverlay = document.createElement("div");
    scOverlay.className = "sc-overlay hidden";
    scOverlay.innerHTML = `<div class="sc-card"><h3></h3><div class="sc-list"></div><button class="btn small ghost sc-close" type="button"></button></div>`;
    document.body.appendChild(scOverlay);
    scOverlay.addEventListener("click", (ev) => {
      if (ev.target === scOverlay || ev.target.closest(".sc-close")) scOverlay.classList.add("hidden");
    });
  }
  scOverlay.querySelector("h3").textContent = t("sc.title");
  scOverlay.querySelector(".sc-close").textContent = t("btn.close");
  scOverlay.querySelector(".sc-list").innerHTML = SHORTCUTS.map((s) => `<div class="sc-row"><span>${t(s.i18n)}</span><kbd>${keyLabel(s)}</kbd></div>`).join("");
  const hidden = scOverlay.classList.contains("hidden");
  scOverlay.classList.toggle("hidden", force === true ? false : force === false ? true : !hidden);
}

// P1: export presets (built-ins + user saved), stored in settings.
const BUILTIN_PRESETS = [
  { id: "wechat-2k", name: "preset.wechat2k", size: "2048", format: "jpeg" },
  { id: "social-4k", name: "preset.social4k", size: "3840", format: "jpeg" },
  { id: "archive-orig", name: "preset.archive", size: "0", format: "png" },
  { id: "web-4k", name: "preset.web4k", size: "3840", format: "webp" },
];
const allPresets = () => [...BUILTIN_PRESETS, ...(settings.exportPresets ?? [])];
const activePreset = () => allPresets().find((p) => p.id === settings.activePreset) ?? null;
const currentExportSize = () => $("exportSize")?.value ?? settings.exportSize ?? "0";
function applyPreset(id, { skipBrandKit = false } = {}) {
  const p = allPresets().find((x) => x.id === id);
  if (!p) return;
  settings.activePreset = id;
  settings.exportSize = p.size;
  settings.exportFormat = p.format;
  saveSettings();
  // P5: a preset that *declares* brandKitId owns that reference (even "").
  // Built-in presets have no such field and therefore keep the current kit.
  if (!skipBrandKit && Object.prototype.hasOwnProperty.call(p, "brandKitId")) {
    activateBrandKit(p.brandKitId, { skipPreset: true, silent: true });
  }
  if ($("exportSize")) $("exportSize").value = p.size;
  if ($("exportFormat")) $("exportFormat").value = p.format;
  $("exportCustom")?.classList.add("hidden");
  updateExportBarInfo();
  refreshPresetUI();
}
function saveCurrentPreset() {
  const list = settings.exportPresets ?? (settings.exportPresets = []);
  const name = `${t("preset.custom")} ${list.length + 1}`;
  // P5: the custom preset pins the kit that is active right now.
  list.push({
    id: `custom-${Date.now().toString(36)}`,
    name,
    size: currentExportSize(),
    format: exportFormat(),
    brandKitId: settings.activeBrandKit ?? "",
  });
  saveSettings();
  refreshPresetUI();
  toast("ok", t("preset.saved", { name }));
}
function deletePreset(id) {
  settings.exportPresets = (settings.exportPresets ?? []).filter((p) => p.id !== id);
  if (settings.activePreset === id) settings.activePreset = "";
  saveSettings();
  refreshPresetUI();
}
function presetChip(p, withDelete) {
  const on = settings.activePreset === p.id ? " on" : "";
  // v1.5.0 audit: preset names come from localStorage (user-editable) and were
  // interpolated into HTML unescaped, so a renamed preset could inject markup.
  const del = withDelete
    ? `<button class="chip-del" data-del="${escapeHtml(p.id)}" title="✕">✕</button>`
    : "";
  return `<span class="preset-chip${on}"><button class="chip-btn" data-preset="${escapeHtml(p.id)}">${escapeHtml(t(p.name))}</button>${del}</span>`;
}
function refreshPresetUI() {
  if ($("presetChips")) $("presetChips").innerHTML = allPresets().map((p) => presetChip(p, false)).join("");
  if ($("presetList")) $("presetList").innerHTML = allPresets().map((p) => presetChip(p, !BUILTIN_PRESETS.includes(p))).join("");
}
function initPresetUI() {
  for (const id of ["presetChips", "presetList"]) {
    $(id)?.addEventListener("click", (e) => {
      const del = e.target.closest("[data-del]");
      if (del) { deletePreset(del.dataset.del); return; }
      const btn = e.target.closest("[data-preset]");
      if (btn) applyPreset(btn.dataset.preset);
    });
  }
  $("presetSave")?.addEventListener("click", saveCurrentPreset);
  refreshPresetUI();
}

// P1b: multi-size export (2K + original) reuses the current settings.
// FG-⑩: the loop (and its guaranteed UI reset) lives in util.js as
// exportMultiFlow so it can be regression-tested without a DOM; any
// render/save exception lands in the catch below, and the flow's finally
// clears the progress overlay and re-enables the export button.
async function exportCurrentMulti() {
  if (!state.photos.length) return;
  const sizes = ["2048", "0"];
  const ojson = renderOverridesJson();
  const tpl = effectiveTemplateJson();
  const fmt = exportFormat();
  state.usedNames.clear();
  $("progressWrap").classList.remove("hidden");
  try {
    await exportMultiFlow({
      sizes,
      renderOne: (cap) => state.engine.render_with_overrides(state.photos[0].bytes, tpl, fmt, false, ojson, cap, settings.keepGps),
      nameFor: (cap, sizeStr) => uniqueName(state.lastRenderName.replace(/(\.[a-z0-9]+)$/i, `-${cap ? sizeStr : "orig"}$1`)),
      saveOne: (out, name) => saveBytes(out, name, { dialog: false }),
      onProgress: (pct) => { $("progressBar").style.width = `${pct}%`; },
      onDone: (ok) => { setStatus("ready", t("status.ready")); toast("ok", t("toast.multiDone", { n: ok })); },
      onReset: () => {
        $("progressWrap").classList.add("hidden");
        $("progressBar").style.width = "0%";
        $("exportBtn").disabled = false;
      },
    });
  } catch (e) {
    setStatus("error", t("err.render"));
    toast("error", `${t("err.render")}: ${localizeEngineError(e)}`);
  }
}

// P2: batch export naming (tokens + conflict policy), remembered in settings.
function sizeLabel(v) {
  const n = Number(v) || 0;
  if (!n) return t("export.original");
  if (n >= 6144) return "6K";
  if (n >= 3840) return "4K";
  if (n >= 2048) return "2K";
  return `${n}px`;
}
function buildExportName(tplStr, i) {
  const photo = state.photos[i] ?? { name: "photo" };
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const map = {
    name: stem(photo.name),
    tpl: state.templateId ?? "template",
    tplName: state.templateName ?? state.templateId ?? "template",
    date: `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`,
    seq: String(i + 1).padStart(2, "0"),
    size: sizeLabel(currentExportSize()),
    fmt: EXPORT_FORMATS[exportFormat()].ext,
  };
  let out = String(tplStr || "{name}_{tplName}_{size}").replace(/\{(\w+)\}/g, (m, k) => (k in map ? map[k] : m));
  out = out.replace(/[\\/:*?"<>|]/g, "-").slice(0, 180);
  return `${out}.${map.fmt}`;
}
function conflictName(name, policy) {
  if (policy === "overwrite") return name;
  if (policy === "skip" && state.usedNames.has(name)) return null;
  return uniqueName(name);
}
async function runBatchWithNaming() {
  const photos = state.photos.slice();
  const tplStr = $("nameTemplate")?.value ?? settings.batchName;
  const policy = $("nameConflict")?.value ?? settings.batchConflict;
  settings.batchName = tplStr;
  settings.batchConflict = policy;
  saveSettings();
  const tpl = effectiveTemplateJson();
  const ojson = renderOverridesJson();
  const fmt = exportFormat();
  state.usedNames.clear();
  ensureProgressCancel();
  $("progressWrap").classList.remove("hidden");
  batchAbort = false;
  const res = await runBatch(photos, async (photo, i) => {
    const out = state.engine.render_with_overrides(photo.bytes, tpl, fmt, false, ojson, exportMaxEdge(), settings.keepGps);
    const name = conflictName(buildExportName(tplStr, i), policy);
    return name ? await saveBytes(out, name, { dialog: false }) : false;
  }, {
    shouldStop: () => batchAbort,
    yieldMs: 180,
    onError: (e, photo) => toast("error", `${photo.name}: ${localizeEngineError(e)}`),
    onProgress: (done, total) => {
      $("progressBar").style.width = `${Math.round((done / total) * 100)}%`;
      setStatus("busy", `${done}/${total}`);
    },
  });
  finishBatchProgress(res);
}
function updateNamePreview() {
  const box = $("namePreview");
  if (!box) return;
  const n = Math.max(Math.min(state.photos.length, 3), 1);
  box.textContent = Array.from({ length: n }, (_, i) => buildExportName($("nameTemplate")?.value, i)).join("\n");
}
function ensureNameDialog() {
  if ($("nameDialog")) return;
  const dlg = document.createElement("div");
  dlg.id = "nameDialog";
  dlg.className = "sc-overlay hidden";
  dlg.innerHTML = `<div class="sc-card"><h3>${t("batch.title")}</h3><label class="row"><span>${t("batch.template")}</span><input id="nameTemplate" type="text" spellcheck="false"></label><div class="muted">${t("batch.tokens")}</div><pre id="namePreview" class="name-preview"></pre><label class="row"><span>${t("batch.conflict")}</span><select id="nameConflict"><option value="sequence">${t("batch.seq")}</option><option value="overwrite">${t("batch.over")}</option><option value="skip">${t("batch.skip")}</option></select></label><div class="btn-row"><button class="btn small" id="nameGo">${t("batch.go")}</button><button class="btn small ghost" id="nameCancel">${t("btn.cancel")}</button></div></div>`;
  document.body.appendChild(dlg);
  // v1.0.0: dialog controls live in lazy markup, so bind them here (runs once, guarded above).
  $("nameCancel")?.addEventListener("click", closeNameDialog);
  $("nameGo")?.addEventListener("click", () => { closeNameDialog(); runBatchWithNaming(); });
  $("nameTemplate")?.addEventListener("input", updateNamePreview);
}

function openNameDialog() {
  ensureNameDialog();
  const dlg = $("nameDialog");
  if (!dlg) { exportBatch(); return; }
  $("nameTemplate").value = settings.batchName ?? "{name}_{tplName}_{size}";
  $("nameConflict").value = settings.batchConflict ?? "sequence";
  updateNamePreview();
  dlg.classList.remove("hidden");
}
function closeNameDialog() { $("nameDialog")?.classList.add("hidden"); }

function initV100Features() {
  window.addEventListener("keydown", onShortcutKey, true);
  $("shortcutsBtn")?.addEventListener("click", () => toggleShortcuts(true));
  initPresetUI();
  const multi = $("exportMulti");
  if (multi) {
    multi.checked = !!settings.exportMulti;
    multi.addEventListener("change", () => { settings.exportMulti = multi.checked; saveSettings(); });
  }
  // v1.0.0: capture-phase handlers survive the app's own late `onclick` wiring (init binds at 2322-2323).
  const exportBtnV100 = $("exportBtn");
  if (exportBtnV100) exportBtnV100.addEventListener("click", (ev) => { ev.stopImmediatePropagation(); ev.preventDefault(); (settings.exportMulti ? exportCurrentMulti() : exportCurrent()); }, true);
  const batchBtnV100 = $("exportBatchBtn");
  if (batchBtnV100) batchBtnV100.addEventListener("click", (ev) => { ev.stopImmediatePropagation(); ev.preventDefault(); openNameDialog(); }, true);
  // v1.0.0: dialog control bindings live in ensureNameDialog() (lazy markup).
  const origBar = updateExportBarInfo;
  updateExportBarInfo = function () {
    origBar();
    const p = activePreset();
    if (p && $("exportBarInfo")) $("exportBarInfo").textContent = `${t(p.name)} · ${exportFormat().toUpperCase()}`;
  };
  refreshPresetUI();
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initV100Features);
else initV100Features();

/* ----------------------------------------------------- save/import .fgt */
function slugify(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "template"; }

/**
 * Every layer in a template, groups flattened.
 *
 * v1.5.0: saving used to iterate `base.layers` and only rewrite top-level
 * `type === "text"` layers. Two things were silently dropped from the `.fgt`:
 * text inside a group (it is reached through `group.children`), and the
 * info block (keyed separately by INFO_BLOCK_KEY and rendered by the engine,
 * not by a layer). Re-loading the saved template therefore reverted those
 * edits while the canvas still showed them.
 */
function allLayers(layers) {
  const out = [];
  const walk = (list) => {
    for (const layer of list ?? []) {
      out.push(layer);
      if (layer.type === "group") walk(layer.children);
    }
  };
  walk(layers);
  return out;
}

function buildSavedTemplate(name) {
  // Start from the *effective* template -- canvas-editor edits, line edits, info
  // block edits and brand lockups already applied -- rather than from the raw
  // JSON. Cloning currentTemplateObject() looks equivalent but is not: the canvas
  // editor keeps its layer list in localStorage and applyEdits merges it in, so
  // saving from the raw object silently dropped every canvas edit and wrote a
  // .fgt that rendered differently from the canvas it was saved from.
  const base = JSON.parse(effectiveTemplateJson());
  const o = loadOverrides(state.templateId);
  const family = o.fontFamily || settings.fontFamily;
  for (const layer of allLayers(base.layers)) {
    if (layer.type === "text") {
      layer.font.family = family ? [family] : layer.font.family;
      layer.font.size = Math.min(0.5, layer.font.size * (o.fontSizeScale ?? 1));
      if (o.useColor && o.textColor) layer.font.color = o.textColor;
    }
  }
  if (base.canvas?.padding) {
    const s = o.paddingScale ?? 1;
    for (const k of ["top", "right", "bottom", "left"]) {
      if (typeof base.canvas.padding[k] === "number") base.canvas.padding[k] = Math.min(1, base.canvas.padding[k] * s);
    }
  }
  const edits = getLayerEdits(state.templateId);
  for (const layer of allLayers(base.layers)) {
    if (layer.type === "text" && edits[layer.id]) layer.content = structuredClone(edits[layer.id]);
  }
  // The info block is not a layer: its lines are edited under INFO_BLOCK_KEY and
  // rendered from `infoBlock.lines`, so they have to be written back by hand.
  if (base.infoBlock?.lines && edits[INFO_BLOCK_KEY]) {
    base.infoBlock.lines = structuredClone(edits[INFO_BLOCK_KEY]);
  }
  // v1.6.0 P5: the same bake for info-block typography, otherwise a saved
  // template loses the kit's default font/colour while the canvas showed it.
  if (base.infoBlock) {
    if (family) base.infoBlock.font = { ...(base.infoBlock.font ?? {}), family: [family] };
    if (o.useColor && o.textColor) base.infoBlock.color = o.textColor;
  }
  const id = `user-${slugify(name)}-${Math.random().toString(36).slice(2, 6)}`;
  base.meta = { ...base.meta, id, name, author: base.meta.author ?? "user", license: "CC0-1.0", version: "0.1.0", minEngineVersion: "0.1.0" };
  // The look is baked into this file, so the override layer must not apply it a
  // second time. A fresh template has no stored overrides, and `loadOverrides`
  // falls back to `settings.*` for those -- which re-scales the baked font size
  // (a template saved at defaultFontSize 1.2 renders at 1.44, then 1.728, once
  // per save/open round trip) and overwrites the baked family with whatever the
  // global selector currently says. `saveOverrides` drops an entry that equals
  // the defaults, which would land us back on `settings.*`, so pin the identity
  // with an explicit marker instead.
  saveOverrides(id, {
    fontSizeScale: 1,
    paddingScale: 1,
    useColor: false,
    textColor: "#111111",
    fontFamily: "",
    baked: true,
  });
  return { id, obj: base };
}

async function saveAsTemplate() {
  const name = ($("saveName").value || "").trim();
  if (!name) { $("saveName").focus(); return; }
  const { id, obj } = buildSavedTemplate(name);
  const json = JSON.stringify(obj, null, 2);
  try {
    state.engine.validate_template(json);
  } catch (e) {
    toast("error", `${t("exifEdit.importFail", { e: localizeEngineError(e) })}`);
    return;
  }
  // local list
  state.userTemplates.push({ id, name, category: "user", json: obj });
  localStorage.setItem(LS.userTpl, JSON.stringify(state.userTemplates));
  // .fgt package
  const zip = makeStoreZip({
    "manifest.json": JSON.stringify({ formatVersion: 1, kind: "framegeist-template", templateId: id, name }, null, 2),
    "template.json": json,
  });
  await saveBytes(zip, `${id}.fgt`, { dialog: true });
  toast("ok", t("exifEdit.saved", { name }));
  $("saveRow").classList.add("hidden");
  $("saveName").value = "";
  buildTemplatePicker();
}

/* store-only zip (no compression) + CRC32 */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeStoreZip(files) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = enc.encode(name);
    const data = enc.encode(content);
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const dv = new DataView(local.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true); dv.setUint16(6, 0, true); dv.setUint16(8, 0, true);
    dv.setUint16(10, 0, true); dv.setUint16(12, 0x2100, true); // time 1980-01-01
    dv.setUint32(14, crc, true); dv.setUint32(18, data.length, true); dv.setUint32(22, data.length, true);
    dv.setUint16(26, nameBytes.length, true); dv.setUint16(28, 0, true);
    local.set(nameBytes, 30); local.set(data, 30 + nameBytes.length);
    parts.push(local);
    const cen = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0, true); cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true); cv.setUint16(14, 0x2100, true);
    cv.setUint32(16, crc, true); cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true); cv.setUint16(30, 0, true); cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true); cv.setUint16(36, 0, true); cv.setUint32(38, 0, true); cv.setUint32(42, offset, true);
    cen.set(nameBytes, 46);
    central.push(cen);
    offset += local.length;
  }
  const centralSize = central.reduce((a, b) => a + b.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, central.length, true); ev.setUint16(10, central.length, true);
  ev.setUint32(12, centralSize, true); ev.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end]);
}
function readStoreZip(buffer) {
  const bytes = new Uint8Array(buffer);
  const dv = new DataView(bytes.buffer);
  const files = {};
  let i = 0;
  while (i + 30 <= bytes.length) {
    if (dv.getUint32(i, true) !== 0x04034b50) break;
    const method = dv.getUint16(i + 8, true);
    const size = dv.getUint32(i + 18, true);
    const nameLen = dv.getUint16(i + 26, true);
    const extraLen = dv.getUint16(i + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(i + 30, i + 30 + nameLen));
    if (method !== 0) throw new Error("compressed entries unsupported; re-export the .fgt");
    const data = bytes.subarray(i + 30 + nameLen + extraLen, i + 30 + nameLen + extraLen + size);
    files[name] = new TextDecoder().decode(data);
    i += 30 + nameLen + extraLen + size;
  }
  return files;
}

async function importTemplateFile(file) {
  try {
    const buf = await file.arrayBuffer();
    let json;
    try {
      const files = readStoreZip(buf);
      json = files["template.json"];
      if (!json) throw new Error("template.json missing");
    } catch (zipErr) {
      // fallback: raw JSON template
      json = new TextDecoder().decode(new Uint8Array(buf));
      JSON.parse(json);
    }
    const obj = JSON.parse(json);
    // P5: a template may carry a brand kit reference/snapshot. The engine does
    // not accept the field (deny_unknown_fields), so validate without it first,
    // then migrate the payload into the local kit store and keep only the id.
    // Render always strips it; a kit whose bytes are missing renders without a logo.
    const embeddedKit = obj.brandKit && typeof obj.brandKit === "object" ? obj.brandKit : null;
    delete obj.brandKit;
    state.engine.validate_template(JSON.stringify(obj));
    if (embeddedKit) {
      const kit = normalizeKit(embeddedKit, { index: state.brandKits.length + 1, label: "Kit" });
      if (!state.brandKits.some((k) => k.id === kit.id)) {
        state.brandKits.push({ ...kit, logo: false });
        persistBrandKits();
        renderBrandKitSettings();
      }
      obj.brandKit = { id: kit.id };
    }
    // v1.5.0 audit: `meta.id` came straight out of the file and became a
    // localStorage key, a DOM id, a cache key and part of the thumbnail URL
    // path. Anything path-like or script-like in it was carried into all of them.
    // The engine's own template ids are lowercase slugs, so require exactly that.
    const id = obj.meta?.id;
    if (typeof id !== "string" || !/^[a-z0-9-]{1,64}$/.test(id)) {
      throw new Error(`meta.id must match ^[a-z0-9-]{1,64}$ (got ${JSON.stringify(id)})`);
    }
    state.userTemplates = state.userTemplates.filter((u) => u.id !== id);
    state.userTemplates.push({ id, name: obj.meta.name, category: obj.meta.category ?? "user", json: obj });
    localStorage.setItem(LS.userTpl, JSON.stringify(state.userTemplates));
    if (state.templateCache) state.templateCache.delete(id);
    toast("ok", t("exifEdit.imported", { name: obj.meta.name }));
    activeCat = "mine";
    buildTemplatePicker();
  } catch (e) {
    toast("error", t("exifEdit.importFail", { e: e.message || e }));
  }
}

/* ------------------------------------------------------------------ boot */
async function boot() {
  initI18n();
  applyTheme();
  setStatus("busy", t("status.boot"));
  showWallSkeleton();
  const bootT0 = performance.now();
  // v0.7.1: keep the user informed and never look dead while the first paint
  // is busy (cold WebView2 profile + Defender scan of the 100MB binary).
  const slowTimer = setTimeout(() => setStatus("busy", t("status.bootSlow")), 8000);
  const verySlowTimer = setTimeout(() => surfaceError(t("status.bootSlow"), new Error(t("err.bootHint"))), 25000);

  try {
    await init({ module_or_path: "./pkg/framegeist_wasm_bg.wasm" });
  } catch (e) {
    clearTimeout(slowTimer);
    clearTimeout(verySlowTimer);
    setStatus("error", `${t("err.wasm")}: ${e.message || e}`);
    return;
  }
  state.engine = new Engine([], []);
  console.info(`[boot] wasm ready in ${Math.round(performance.now() - bootT0)}ms`);

  // boot fonts: JetBrains Mono (template default) + Inter (small UI-facing).
  // Only the Regular face here (fast); other weights load on demand. Bounded
  // so a stalled fetch can never block the first paint.
  try {
    const metaRes = await withTimeout(fetchWithTimeout(BASE + "fonts/engine/fonts.json"), 10000);
    state.fonts = metaRes ? (await metaRes.json()).fonts ?? [] : [];
    await withTimeout(Promise.all(["JetBrains Mono", "Inter"].map((f) => ensureFont(f, { primary: true }))), 8000);
  } catch { /* templates fall back gracefully */ }

  // user assets from IndexedDB
  try {
    const logo = await idbGet("assets", "logo");
    const bg = await idbGet("assets", "background");
    if (logo) { state.customAssets["@user/logo"] = new Uint8Array(logo); state.engine.register_asset("@user/logo", state.customAssets["@user/logo"]); }
    if (bg) { state.customAssets["@user/background"] = new Uint8Array(bg); state.engine.register_asset("@user/background", state.customAssets["@user/background"]); }
    state.userFonts = (await idbGet("fonts")) ?? [];
    for (const f of state.userFonts) state.engine.add_font(f.family, new Uint8Array(f.bytes));
    state.userFonts.forEach((f) => state.loadedFonts.add(f.family));
  } catch { /* ignore */ }
  // P5: kit metadata first, then the logo bytes their layers reference.
  loadBrandKits();
  await ensureBrandKitAssets();

  // FG-⑩: deadline-bound the two manifest fetches. A stalled socket now
  // rejects after 8s and boot fails fast through the caller's catch
  // (setStatus error) instead of hanging on the spinner forever.
  state.templates = await fetchJsonWithDeadline(BASE + "templates.json", { timeoutMs: FETCH_DEADLINE_MS });
  state.layouts = await fetchJsonWithDeadline(BASE + "layouts.json", { timeoutMs: FETCH_DEADLINE_MS });
  try { state.userTemplates = JSON.parse(localStorage.getItem(LS.userTpl) ?? "[]"); } catch { state.userTemplates = []; }
  await loadBrandLibrary();
  state.templateId = state.templates[0]?.id ?? null;
  state.layoutId = state.layouts[0]?.id ?? null;
  await fetchTemplateJson(state.templateId);
  await ensureFont(state.templates.length ? settings.fontFamily : "");

  buildTemplatePicker();
  buildLayoutPicker();
  renderBrandLibrary();
  buildBgSwatches();
  buildSampleRow();
  initSideTabs();
  updateTweakUI();
  buildLineEditor();
  showExif();
  updateBrandDetected();
  syncCanvasUI();
  renderBrandKitSettings();
  showWall();
  setStatus("ready", t("status.ready"));
  window.__bootMs = Math.round(performance.now());
  console.info(`[boot] ready in ${window.__bootMs}ms`);
  clearTimeout(slowTimer);
  clearTimeout(verySlowTimer);
  requestFontWarmup();
}

function syncCanvasUI() {
  $("aspectSelect").value = settings.aspect;
  $("bgSelect").value = settings.background;
  $("bgColor").value = settings.bgColor;
  const margin = Number(settings.margin) || 0;
  $("marginRange").value = margin;
  $("marginVal").textContent = `${Math.round(margin * 100)}%`;
  syncBgSwatches();
  $("flipH").classList.toggle("on", settings.flipH);
  $("flipV").classList.toggle("on", settings.flipV);
  syncBrandUI();
  $("exportSize").value = settings.exportSize;
  $("exportFormat").value = exportFormat();
  $("exportBtn").textContent = `${t("btn.export")} ${exportFormat().toUpperCase()}`;
  $("exportBatchBtn").textContent = t("btn.exportBatch", { n: state.photos.length });
  $("exportCustom").classList.toggle("hidden", settings.exportSize !== "custom");
  $("exportCustom").value = settings.exportCustom;
  $("pickerCompact").classList.toggle("on", pickerMode === "compact");
  $("pickerLarge").classList.toggle("on", pickerMode === "large");
  updateExportBarInfo();
}

/* ------------------------------------------------- v0.9.0 sidebar tabs */
const SIDE_TABS = ["templates", "photo", "elements", "canvas", "export"];
function setSideTab(name) {
  if (!SIDE_TABS.includes(name)) name = "templates";
  localStorage.setItem("fg-sidebar-tab", name);
  for (const b of document.querySelectorAll(".side-tab")) {
    const on = b.dataset.tab === name;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
  }
  for (const p of document.querySelectorAll(".side-panel")) {
    p.classList.toggle("on", p.dataset.tabPanel === name);
  }
  if (name === "export") updateExportBarInfo();
}
function initSideTabs() {
  for (const b of document.querySelectorAll(".side-tab")) b.onclick = () => setSideTab(b.dataset.tab);
  document.getElementById("exportBarInfo")?.addEventListener("click", () => setSideTab("export"));
  setSideTab(localStorage.getItem("fg-sidebar-tab") || "templates");
}
/// v0.9.0: compact bar mirrors the current export size + format.
function updateExportBarInfo() {
  const el = document.getElementById("exportBarInfo");
  if (!el) return;
  const sizeSel = document.getElementById("exportSize");
  const sizeText = sizeSel?.selectedOptions?.[0]?.textContent?.trim() ?? "";
  el.textContent = `${sizeText} · ${exportFormat().toUpperCase()}`;
  el.title = `${t("export.size")} / ${t("export.format")}`;
}

/// v0.9.0: the badge library lives in the insert card; the per-layer badge
/// controls live in the element properties panel (editor.js). This keeps the
/// library panel synced with the current style/selection.
function syncBrandUI() {
  const sel = $("brandStyle");
  if (sel) sel.value = brandStyleNow();
  if (typeof renderBrandLibrary === "function" && brandLibData) renderBrandLibrary();
}

/* ------------------------------------------------------------------ status */
function setStatus(kind, text) {
  $("statusPill").className = `pill ${kind}`;
  $("statusText").textContent = text;
}
function toast(kind, text) {
  const box = document.createElement("div");
  box.className = `toast ${kind}`;
  box.textContent = text;
  $("toasts").appendChild(box);
  setTimeout(() => box.remove(), kind === "error" ? 7000 : 3500);
}

/* ------------------------------------------------------ watermark panel */
function templateCategory() {
  return currentTemplateObject()?.meta?.category ?? "";
}
function syncCardVisibility() {
  const frame = state.mode === "frame";
  const freeCollage = state.mode === "collage" && state.freeCollage;
  for (const id of ["layersCard", "insertCard", "propsCard", "frameCard", "cardFxCard"]) {
    $(id)?.classList.toggle("hidden", !frame);
  }
  // Crop works in frame mode and on a selected free-collage item (v0.5.0).
  $("cropCard")?.classList.toggle("hidden", !(frame || freeCollage));
  $("watermarkCard")?.classList.toggle("hidden", !frame || templateCategory() !== "classic-watermark");
}
function updateWatermarkUI() {
  const card = $("watermarkCard");
  if (!card) return;
  const o = state.templateId ? loadOverrides(state.templateId) : {};
  $("wmSize").value = o.fontSizeScale ?? 1;
  $("wmSizeVal").textContent = `${Math.round((o.fontSizeScale ?? 1) * 100)}%`;
  $("wmPad").value = o.paddingScale ?? 1;
  $("wmPadVal").textContent = `${Math.round((o.paddingScale ?? 1) * 100)}%`;
  $("wmSpacing").value = state.wmSpacing ?? 0;
  $("wmSpacingVal").textContent = Number(state.wmSpacing ?? 0).toFixed(2);
  syncCardVisibility();
}

/* ------------------------------------------------------------- mode switch */
function switchMode(mode) {
  state.mode = mode;
  withViewTransition(() => {
    $("modeFrame").classList.toggle("on", mode === "frame");
    $("modeCollage").classList.toggle("on", mode === "collage");
    $("templateCard").classList.toggle("hidden", mode !== "frame");
    $("canvasCard").classList.toggle("hidden", mode !== "frame");
    $("tweakCard").classList.toggle("hidden", mode !== "frame");
    $("brandCard").classList.toggle("hidden", mode !== "frame");
    $("exifEditCard").classList.toggle("hidden", mode !== "frame");
    $("layoutCard").classList.toggle("hidden", mode !== "collage");
    syncCardVisibility();
  });
  window.__fgEditor?.onModeChanged?.(mode);
  if (mode !== "frame") window.__fgEditor?.setLayoutGuides?.(false);
  renderNow();
  syncLayoutGuidesButton();
}

/* ------------------------------------------------------- P7 drop / paste */
function isExternalFileDrag(dt) {
  // Internal drags never carry "Files"; only OS file drags do. Returning false
  // keeps their default behaviour (e.g. dragging selected text) untouched.
  try { return !!dt && Array.from(dt.types ?? []).includes("Files"); } catch { return false; }
}
function stageImageEl() {
  return $("canvasWrap")?.querySelector("img") ?? null;
}
/** Drop point normalized to the displayed stage/collage (0..1 each). */
function dropPointAt(e) {
  const img = stageImageEl();
  if (!img) return null;
  const r = img.getBoundingClientRect();
  if (!(r.width > 1 && r.height > 1)) return null;
  return {
    x: Math.min(0.95, Math.max(0.05, (e.clientX - r.left) / r.width)),
    y: Math.min(0.95, Math.max(0.05, (e.clientY - r.top) / r.height)),
    rect: r,
  };
}
function hideDropPreview() {
  const el = $("dropPreview");
  if (!el) return;
  el.classList.add("hidden");
  el.classList.remove("free", "replace");
}
function showDropPreview(e) {
  const el = $("dropPreview");
  const vp = $("viewport");
  const img = stageImageEl();
  if (!el || !vp || !img || state.view !== "editor") return;
  const vr = vp.getBoundingClientRect();
  const ir = img.getBoundingClientRect();
  let w = 0;
  let h = 0;
  if (state.freeCollage) {
    const pt = dropPointAt(e);
    if (!pt) return;
    w = Math.max(56, pt.rect.width * 0.4);
    h = Math.max(56, w * (state.photos[0]?.ar ?? 0.75));
    el.classList.add("free");
    el.classList.remove("replace");
    el.style.left = `${e.clientX - vr.left - w / 2}px`;
    el.style.top = `${e.clientY - vr.top - h / 2}px`;
  } else {
    w = ir.width;
    h = ir.height;
    el.classList.add("replace");
    el.classList.remove("free");
    el.style.left = `${ir.left - vr.left}px`;
    el.style.top = `${ir.top - vr.top}px`;
  }
  el.style.width = `${w}px`;
  el.style.height = `${h}px`;
  el.classList.remove("hidden");
}
function clipboardImageFiles(cd) {
  if (!cd) return [];
  const out = [];
  for (const f of cd.files ?? []) if (/^image\//.test(f.type)) out.push(f);
  if (out.length) return out;
  for (const it of cd.items ?? []) {
    if (it.kind === "file" && /^image\//.test(it.type || "")) {
      const f = it.getAsFile();
      if (f) out.push(f);
    }
  }
  return out;
}
function wireCanvasDrop() {
  const vp = $("viewport");
  if (!vp) return;
  const hover = (e) => {
    if (!isExternalFileDrag(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    showDropPreview(e);
  };
  vp.addEventListener("dragenter", hover);
  vp.addEventListener("dragover", hover);
  vp.addEventListener("dragleave", (e) => {
    if (!isExternalFileDrag(e.dataTransfer)) return;
    const to = e.relatedTarget;
    if (to instanceof Node && vp.contains(to)) return;
    hideDropPreview();
  });
  vp.addEventListener("drop", async (e) => {
    if (!isExternalFileDrag(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    hideDropPreview();
    const files = e.dataTransfer?.files;
    if (!files?.length) return;
    if (state.freeCollage) await acceptFiles(files, { append: true, point: dropPointAt(e) });
    else await acceptFiles(files);
  });
  window.addEventListener("drop", hideDropPreview, true);
  window.addEventListener("dragend", hideDropPreview, true);
  window.addEventListener("blur", hideDropPreview);
}
function wirePaste() {
  window.addEventListener("paste", async (e) => {
    // Never hijack a paste that belongs to a form field or editable content.
    if (compareTyping(document.activeElement)) return;
    const files = clipboardImageFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    await acceptFiles(files);
    showEditor();
  });
}

/* ------------------------------------------------------------------ wire */
function wire() {
  $("modeFrame").onclick = () => switchMode("frame");
  $("modeCollage").onclick = () => switchMode("collage");
  $("freeMode").onchange = (e) => {
    state.freeCollage = e.target.checked;
    $("freePanel").classList.toggle("hidden", !state.freeCollage);
    $("layoutPicker").classList.toggle("hidden", state.freeCollage);
    if (state.freeCollage && !state.freeSpec) state.freeSpec = freeSpecDefault();
    syncCardVisibility();
    window.__fgEditor?.onModeChanged?.("collage");
    renderNow();
  };
  $("freeAspect").onchange = () => { state.freeSpec = freeSpecDefault(); window.__fgEditor?.onModeChanged?.("collage"); renderNow(); };
  $("freeBg").oninput = (e) => {
    if (!state.freeSpec) state.freeSpec = freeSpecDefault();
    state.freeSpec.background = e.target.value;
    renderNow();
  };
  $("renderBtn").onclick = renderNow;
  $("exportBtn").onclick = exportCurrent;
  $("exportBatchBtn").onclick = exportBatch;
  $("updateBtn").onclick = checkUpdates;
  $("themeBtn").onclick = cycleTheme;
  $("langBtn").onclick = () => setLang(currentLang() === "zh" ? "en" : "zh");
  $("preview").onchange = renderNow;

  $("tplSearch").oninput = (e) => { templateQuery = e.target.value.trim().toLowerCase(); buildTemplatePicker(); };
  $("wallSearch").oninput = (e) => { templateQuery = e.target.value.trim().toLowerCase(); buildWall(); buildTemplatePicker(); };
  $("wallImport").onclick = () => $("fileInput").click();
  $("backToWall").onclick = showWall;
  $("layoutSearch").oninput = (e) => { layoutQuery = e.target.value.trim().toLowerCase(); buildLayoutPicker(); };
  $("pickerCompact").onclick = () => { pickerMode = "compact"; localStorage.setItem(LS.picker, pickerMode); syncCanvasUI(); buildTemplatePicker(); };
  $("pickerLarge").onclick = () => { pickerMode = "large"; localStorage.setItem(LS.picker, pickerMode); syncCanvasUI(); buildTemplatePicker(); };

  $("sizeRange").oninput = (e) => pushOverride({ fontSizeScale: Number(e.target.value) });
  $("padRange").oninput = (e) => pushOverride({ paddingScale: Number(e.target.value) });
  $("useColor").onchange = (e) => pushOverride({ useColor: e.target.checked });
  $("colorPick").oninput = (e) => pushOverride({ textColor: e.target.value });
  $("fontSelect").onchange = (e) => { pushOverride({ fontFamily: e.target.value }); settings.fontFamily = e.target.value; saveSettings(); ensureFont(e.target.value); renderNow(); };
  $("uploadFont").onclick = () => $("fontFile").click();
  $("fontFile").onchange = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const family = f.name.replace(/\.[^.]+$/, "");
    const bytes = new Uint8Array(await f.arrayBuffer());
    try {
      state.engine.add_font(family, bytes);
      state.loadedFonts.add(family);
      state.userFonts = [...(state.userFonts ?? []).filter((x) => x.family !== family), { family, bytes }];
      await idbPut("fonts", family, { family, bytes });
      state.fonts.push({ family, file: null });
      updateTweakUI();
      $("fontSelect").value = family;
      pushOverride({ fontFamily: family });
      toast("ok", family);
      renderNow();
    } catch (err) {
      toast("error", `${t("err.font")}: ${err.message || err}`);
    }
  };
  $("resetTweaks").onclick = () => { if (state.templateId) saveOverrides(state.templateId, undefined); renderNow(); };

  // v0.5.0 watermark adjust panel (classic-watermark templates).
  $("wmSize").oninput = (e) => { pushOverride({ fontSizeScale: Number(e.target.value) }); updateWatermarkUI(); };
  $("wmSize").onchange = () => renderNow();
  $("wmPad").oninput = (e) => { pushOverride({ paddingScale: Number(e.target.value) }); updateWatermarkUI(); };
  $("wmPad").onchange = () => renderNow();
  $("wmSpacing").oninput = (e) => {
    state.wmSpacing = Number(e.target.value) || 0;
    $("wmSpacingVal").textContent = Number(state.wmSpacing).toFixed(2);
    window.__fgEditor?.applyWatermarkSpacing?.(state.wmSpacing);
  };
  $("wmSelectFirst").onclick = () => window.__fgEditor?.selectFirstText?.();

  $("aspectSelect").onchange = (e) => { settings.aspect = e.target.value; saveSettings(); renderNow(); };
  $("bgSelect").onchange = (e) => { settings.background = e.target.value; saveSettings(); syncBgSwatches(); renderNow(); };
  $("bgColor").oninput = (e) => { settings.bgColor = e.target.value; saveSettings(); syncBgSwatches(); if (settings.background === "default" || settings.background === "solid") renderNow(); };
  $("marginRange").oninput = (e) => {
    settings.margin = Number(e.target.value) || 0;
    $("marginVal").textContent = `${Math.round(settings.margin * 100)}%`;
    saveSettings();
  };
  $("marginRange").onchange = () => renderNow();
  $("bgEyedropper").onclick = () => setEyedropper(!eyedropperOn);
  $("viewport").addEventListener("pointerdown", (e) => {
    if (!eyedropperOn) return;
    e.stopImmediatePropagation();
  }, true);
  $("viewport").addEventListener("click", (e) => {
    if (!eyedropperOn) return;
    e.preventDefault();
    e.stopPropagation();
    applyEyedropper(e.clientX, e.clientY);
  });
  $("uploadBg").onclick = () => $("bgFile").click();
  $("bgFile").onchange = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const bytes = new Uint8Array(await f.arrayBuffer());
    state.customAssets["@user/background"] = bytes;
    state.engine.register_asset("@user/background", bytes);
    await idbPut("assets", "background", bytes.buffer);
    settings.background = "image";
    saveSettings(); syncCanvasUI(); renderNow();
  };
  $("flipH").onclick = () => { settings.flipH = !settings.flipH; saveSettings(); syncCanvasUI(); renderNow(); };
  $("flipV").onclick = () => { settings.flipV = !settings.flipV; saveSettings(); syncCanvasUI(); renderNow(); };
  $("resetCanvas").onclick = () => {
    settings.aspect = "original"; settings.background = "default"; settings.flipH = false; settings.flipV = false;
    settings.margin = 0;
    saveSettings(); syncCanvasUI(); renderNow();
  };

  $("brandAuto").onclick = () => {
    if (!window.__fgEditor?.setBadgeAsset?.("auto")) { toast("error", t("brandLib.noLayer")); return; }
    toast("ok", t("brandLib.autoDone"));
    rebuildBrandViews();
  };
  $("brandStyle").onchange = (e) => {
    window.__fgEditor?.swapBadgeStyle?.(e.target.value);
    pushOverride({ brandStyle: e.target.value });
    syncBrandUI();
    renderBrandLibrary();
    renderNow();
  };
  $("brandSearch").oninput = (e) => { brandLibState.query = e.target.value; renderBrandLibrary(); };
  $("uploadLogo").onclick = () => $("logoFile").click();
  $("logoFile").onchange = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const bytes = new Uint8Array(await f.arrayBuffer());
    state.customAssets["@user/logo"] = bytes;
    state.engine.register_asset("@user/logo", bytes);
    await idbPut("assets", "logo", bytes.buffer);
    if (!window.__fgEditor?.setBadgeAsset?.("@user/logo")) { toast("error", t("brandLib.noLayer")); return; }
    toast("ok", t("brandLib.applied", { name: t("brandLib.custom") }));
    rebuildBrandViews();
  };
  $("clearLogo").onclick = async () => {
    delete state.customAssets["@user/logo"];
    await idbDelete("assets", "logo");
    window.__fgEditor?.setBadgeAsset?.("auto");
    rebuildBrandViews();
  };

  // P5 brand kit settings panel (metadata here, logo bytes in IndexedDB).
  $("brandKitActive").onchange = (e) => activateBrandKit(e.target.value);
  $("brandKitNew").onclick = () => createBrandKit();
  $("brandKitDelete").onclick = () => deleteBrandKit(settings.activeBrandKit);
  $("brandKitList").onclick = (e) => {
    const btn = e.target.closest("[data-kit]");
    if (btn) activateBrandKit(btn.dataset.kit);
  };
  $("brandKitName").onchange = (e) => updateBrandKit({ name: e.target.value });
  $("brandKitLogoBtn").onclick = () => $("brandKitLogoFile").click();
  $("brandKitLogoFile").onchange = async (e) => {
    const f = e.target.files?.[0];
    if (f) await setBrandKitLogo(f);
    e.target.value = "";
  };
  $("brandKitLogoClear").onclick = () => clearBrandKitLogo();
  $("brandKitWmOn").onchange = (e) => updateBrandKit({ watermark: { enabled: e.target.checked } });
  $("brandKitWmText").oninput = (e) => updateBrandKit({ watermark: { text: e.target.value } }, { rerender: false });
  $("brandKitWmText").onchange = () => renderBrandKitSettings();
  $("brandKitWmPos").onchange = (e) => updateBrandKit({ watermark: { position: e.target.value } });
  $("brandKitColorOn").onchange = (e) => updateBrandKit({
    watermark: { color: e.target.checked ? $("brandKitColor").value : "auto" },
  });
  $("brandKitColor").oninput = (e) => updateBrandKit({ watermark: { color: e.target.value } }, { rerender: false });
  $("brandKitFont").onchange = (e) => updateBrandKit({ textDefaults: { fontFamily: e.target.value } });
  $("brandKitPreset").onchange = (e) => updateBrandKit({ exportPresetId: e.target.value });

  $("exportSize").onchange = (e) => { settings.exportSize = e.target.value; saveSettings(); syncCanvasUI(); };
  // Q10: re-render so the next export uses the selected container.
  $("exportFormat").onchange = (e) => { settings.exportFormat = e.target.value; saveSettings(); syncCanvasUI(); renderNow(); };
  $("exportCustom").oninput = (e) => { settings.exportCustom = Number(e.target.value) || 3000; saveSettings(); };

  $("saveTemplate").onclick = () => { $("saveRow").classList.toggle("hidden"); $("saveName").focus(); };
  $("confirmSave").onclick = saveAsTemplate;
  $("cancelSave").onclick = () => $("saveRow").classList.add("hidden");
  $("resetLines").onclick = () => { setLayerEdits(state.templateId, null); buildLineEditor(); renderNow(); };
  $("importTemplate").onclick = () => $("fgtFile").click();
  $("fgtFile").onchange = (e) => { const f = e.target.files?.[0]; if (f) importTemplateFile(f); e.target.value = ""; };

  const dz = $("dropzone");
  ["dragover", "dragenter"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("over"); }));
  dz.addEventListener("drop", (e) => { if (e.dataTransfer?.files?.length) acceptFiles(e.dataTransfer.files); });
  $("fileInput").onchange = async (e) => {
    if (e.target.files?.length) { await acceptFiles(e.target.files); showEditor(); }
    e.target.value = "";
  };

  wireViewport();
  wireCompare();
  wireLayoutGuides();
  wireCanvasDrop();
  wirePaste();
  wireTemplateCollections();

  document.getElementById("settingsBtn").onclick = openSettings;
  document.getElementById("settingsClose").onclick = closeSettings;
  document.getElementById("settingsBackdrop").onclick = closeSettings;
  document.getElementById("setTheme").onchange = (e) => { localStorage.setItem(LS.theme, e.target.value); applyTheme(); };
  document.getElementById("setLang").onchange = (e) => setLang(e.target.value);
  document.getElementById("setExportSize").onchange = (e) => { settings.exportSize = e.target.value; saveSettings(); syncCanvasUI(); };
  document.getElementById("setExportFormat").onchange = (e) => { settings.exportFormat = e.target.value; saveSettings(); syncCanvasUI(); renderNow(); };
  document.getElementById("setDefaultFont").onchange = (e) => { settings.fontFamily = e.target.value; saveSettings(); ensureFont(e.target.value); updateTweakUI(); };
  document.getElementById("setDefaultSize").oninput = (e) => {
    settings.defaultFontSize = Number(e.target.value);
    document.getElementById("setSizeVal").textContent = Math.round(settings.defaultFontSize * 100) + "%";
    saveSettings();
  };
  document.getElementById("setDefaultColorOn").onchange = (e) => {
    settings.defaultUseColor = e.target.checked;
    document.getElementById("setDefaultColor").disabled = !e.target.checked;
    saveSettings();
  };
  document.getElementById("setDefaultColor").oninput = (e) => { settings.defaultTextColor = e.target.value; saveSettings(); };
  document.getElementById("setDefaultLogo").onchange = (e) => { settings.showLogo = e.target.checked; saveSettings(); syncCanvasUI(); };
  document.getElementById("setKeepGps").onchange = (e) => { settings.keepGps = e.target.checked; saveSettings(); };
  document.getElementById("setKeepMetadata").onchange = (e) => { settings.keepMetadata = e.target.checked; saveSettings(); renderNow(); };
  document.getElementById("setSaveMode").onchange = (e) => { settings.saveMode = e.target.value; saveSettings(); };
  document.getElementById("setChannel").onchange = (e) => { settings.channel = e.target.value; saveSettings(); };
  document.getElementById("aboutCheck").onclick = checkUpdates;
  document.getElementById("clearTweaks").onclick = () => clearScope("tweaks");
  document.getElementById("clearMyTemplates").onclick = () => clearScope("mine");
  document.getElementById("clearAssets").onclick = () => clearScope("assets");
  document.getElementById("clearCache").onclick = () => clearScope("cache");
  document.getElementById("resetAll").onclick = () => clearScope("all");

  document.getElementById("lbClose").onclick = closeLightbox;
  document.getElementById("lbBackdrop").onclick = closeLightbox;
  document.getElementById("lbPrev").onclick = () => navLightbox(-1);
  document.getElementById("lbNext").onclick = () => navLightbox(1);
  document.getElementById("lbApply").onclick = () => { if (lbId) { useTemplate(lbId); closeLightbox(); } };

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === ",") { e.preventDefault(); openSettings(); return; }
    if (e.key === "Escape") {
      if (!$("collectionDialog").classList.contains("hidden")) { e.preventDefault(); closeCollectionDialog(); return; }
      if (!$("collectionPick").classList.contains("hidden")) { e.preventDefault(); closeCollectionPick(); return; }
      if (eyedropperOn) { setEyedropper(false); return; }
      closeLightbox(); closeSettings(); return;
    }
    if (!document.getElementById("lightbox").classList.contains("hidden")) {
      if (e.key === "ArrowLeft") navLightbox(-1);
      if (e.key === "ArrowRight") navLightbox(1);
    }
  });

  window.addEventListener("fg-lang-changed", () => {
    applyTheme();
    $("langBtn").textContent = t("lang.toggle");
    applyI18n();
    buildBgSwatches();
    buildSampleRow();
    buildTemplatePicker();
    buildLayoutPicker();
    buildWall();
    updateTweakUI();
    updateWatermarkUI();
    buildLineEditor();
    showExif();
    updateBrandDetected();
    syncCanvasUI();
    if (!state.photos.length && state.view === "editor") showTemplatePreview();
    else if (state.photos.length && state.view === "editor") renderNow();
  });
}

async function checkUpdates() {
  $("updateBox").classList.remove("hidden");
  $("updateBox").textContent = t("update.checking");
  try {
    // FG-⑩: deadline-bound (8s). A stalled API call now rejects and walks the
    // existing catch → "update.fail" instead of staying on "checking" forever.
    const rel = await fetchJsonWithDeadline(`https://api.github.com/repos/${CC_REPO}/releases/latest`, { timeoutMs: FETCH_DEADLINE_MS });
    $("updateBox").innerHTML = `${t("update.latest", { v: escapeHtml(rel.tag_name) })} · <a href="${escapeHtml(rel.html_url)}" target="_blank" rel="noreferrer">${t("update.view")}</a>`;
  } catch {
    $("updateBox").textContent = t("update.fail");
  }
}

wire();
boot().catch((e) => setStatus("error", String(e.message || e)));

/* PWA offline shell (PRD G4): register only on the real web origin,
   never inside the Tauri shell (it self-destructs there anyway). */
if ("serviceWorker" in navigator
  && /^https?:$/.test(location.protocol)
  && !location.hostname.endsWith("tauri.localhost")) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}


/* --------------------------------------------------------------- lightbox */
let lbId = null;
let lbUrl = null;
// v1.5.0: monotonic ticket for openLightbox's async body, so a superseded
// preview/render cannot overwrite the image the user is actually looking at.
let lbSeq = 0;
function lbList() { return filteredTemplates(); }
// v1.5.0: focus handling for the two `aria-modal="true"` dialogs.
// Both were announced as modal but nothing moved focus into them, so keyboard
// users stayed on the trigger *behind* the overlay and Tab walked the entire
// page instead of the dialog. `trapFocus` moves focus in, cycles Tab inside,
// and `releaseFocus` hands it back to whatever opened the dialog.
const FOCUSABLE_SEL = [
  "a[href]", "button:not([disabled])", "input:not([disabled])",
  "select:not([disabled])", "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");
const activeDialogTraps = new WeakMap();
function trapFocus(dialog) {
  if (!dialog) return;
  releaseFocus(dialog);
  const returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const onKey = (e) => {
    if (e.key !== "Tab") return;
    const items = [...dialog.querySelectorAll(FOCUSABLE_SEL)];
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  document.addEventListener("keydown", onKey, true);
  activeDialogTraps.set(dialog, () => {
    document.removeEventListener("keydown", onKey, true);
    activeDialogTraps.delete(dialog);
    if (returnTo && returnTo.isConnected) returnTo.focus();
  });
  (dialog.querySelector(FOCUSABLE_SEL) ?? dialog).focus?.();
}
function releaseFocus(dialog) {
  activeDialogTraps.get(dialog)?.();
}
function openLightbox(id) {
  lbId = id;
  const list = lbList();
  const tpl = list.find((x) => x.id === id) || { id, name: id, category: "" };
  document.getElementById("lbName").textContent = tplName(tpl);
  document.getElementById("lbCat").textContent = t(`cat.${tpl.category}`) !== `cat.${tpl.category}` ? t(`cat.${tpl.category}`) : (tpl.category ?? "");
  const notice = tpl.notice;
  const noticeEl = document.getElementById("lbNotice");
  noticeEl.textContent = notice ?? "";
  noticeEl.classList.toggle("hidden", !notice);
  const img = document.getElementById("lbImg");
  img.removeAttribute("src");
  // v0.9.4: keep one lightbox blob at a time (was leaking one per open).
  const setLbSrc = (u) => { if (lbUrl && lbUrl !== u) URL.revokeObjectURL(lbUrl); lbUrl = u; img.src = u; };
  // v1.5.0: the async body below captures `id`, but nothing checked that it was
  // still the wanted image before touching the DOM. Arrow-key navigation starts
  // a second, faster render while the first is still in flight, and the older
  // response would then win -- showing the previous template under the new
  // caption. A monotonically increasing ticket drops superseded work.
  const seq = ++lbSeq;
  const stale = () => lbId !== id || seq !== lbSeq;
  (async () => {
    try {
      const res = await fetch(BASE + "previews/" + id + ".jpg");
      if (!res.ok) throw new Error("no preview");
      const blob = await res.blob();
      if (stale()) return;
      setLbSrc(URL.createObjectURL(blob));
    } catch {
      if (stale()) return;
      if (state.photos.length && state.engine) {
        try {
          const tplJson = await fetchTemplateJson(id);
          const out = state.engine.render_with_overrides(
            state.photos[0].bytes, JSON.stringify(tplJson), "jpeg", false, "", 640, settings.keepGps);
          if (stale()) return;
          setLbSrc(URL.createObjectURL(new Blob([out], { type: "image/jpeg" })));
        } catch { /* leave blank */ }
      }
    }
  })();
  renderBrandStrip(document.getElementById("lbBrand"), templateBrandSlugs(id));
  withViewTransition(() => document.getElementById("lightbox").classList.remove("hidden"));
  trapFocus(document.getElementById("lightbox"));
}
function closeLightbox() {
  const dlg = document.getElementById("lightbox");
  releaseFocus(dlg);
  dlg.classList.add("hidden");
  lbId = null;
}
function navLightbox(dir) {
  const list = lbList();
  if (!list.length || !lbId) return;
  let i = list.findIndex((x) => x.id === lbId);
  if (i < 0) i = 0;
  openLightbox(list[(i + dir + list.length) % list.length].id);
}

/* --------------------------------------------------------------- settings */
async function storageUsed() {
  try {
    const est = await navigator.storage.estimate();
    return ((est.usage || 0) / 1048576).toFixed(1) + " MB";
  } catch { return "?"; }
}
function openSettings() {
  document.getElementById("setTheme").value = currentTheme();
  document.getElementById("setLang").value = currentLang();
  document.getElementById("setExportSize").value = settings.exportSize;
  document.getElementById("setExportFormat").value = exportFormat();
  const sel = document.getElementById("setDefaultFont");
  sel.innerHTML = "";
  const def = document.createElement("option");
  def.value = "";
  def.textContent = t("tweak.fontDefault");
  sel.appendChild(def);
  for (const f of state.fonts) {
    const o = document.createElement("option");
    o.value = f.family;
    o.textContent = f.family;
    sel.appendChild(o);
  }
  sel.value = settings.fontFamily ?? "";
  document.getElementById("setDefaultSize").value = settings.defaultFontSize ?? 1;
  document.getElementById("setSizeVal").textContent = Math.round((settings.defaultFontSize ?? 1) * 100) + "%";
  document.getElementById("setDefaultColorOn").checked = !!settings.defaultUseColor;
  document.getElementById("setDefaultColor").value = settings.defaultTextColor ?? "#111111";
  document.getElementById("setDefaultColor").disabled = !settings.defaultUseColor;
  document.getElementById("setDefaultLogo").checked = !!settings.showLogo;
  document.getElementById("setKeepGps").checked = !!settings.keepGps;
  document.getElementById("setKeepMetadata").checked = settings.keepMetadata !== false;
  document.getElementById("setSaveMode").value = settings.saveMode ?? "dialog";
  document.getElementById("setChannel").value = settings.channel ?? "stable";
  document.getElementById("desktopSection").classList.toggle("hidden", !IS_TAURI);
  document.getElementById("aboutVersion").textContent = t("settings.version", { v: APP_VERSION });
  renderBrandKitSettings();
  storageUsed().then((v) => {
    document.getElementById("storageInfo").textContent = t("settings.storage", { v });
  });
  withViewTransition(() => document.getElementById("settings").classList.remove("hidden"));
  trapFocus(document.getElementById("settings"));
}
function closeSettings() {
  const dlg = document.getElementById("settings");
  releaseFocus(dlg);
  dlg.classList.add("hidden");
}

async function clearScope(name) {
  if (!confirm(t("settings.confirmClear"))) return false;
  try {
    if (name === "tweaks") localStorage.removeItem(LS.overrides);
    if (name === "mine") {
      localStorage.removeItem(LS.userTpl);
      state.userTemplates = [];
      state.templateCache.clear();
      buildTemplatePicker();
    }
    if (name === "assets") {
      await idbDelete("assets", "logo");
      await idbDelete("assets", "background");
      // P5: kit logos live in the same store; clear them and flip the flags so
      // no kit keeps pointing at bytes that no longer exist.
      for (const kit of state.brandKits) {
        await idbDelete("assets", kitLogoStoreKey(kit.id));
        delete state.customAssets[kitAsset(kit.id)];
        kit.logo = false;
      }
      state.brandKitLogos.clear();
      persistBrandKits();
      const db = await idb();
      await new Promise((res) => { const tx = db.transaction("fonts", "readwrite"); tx.objectStore("fonts").clear(); tx.oncomplete = res; });
      delete state.customAssets["@user/logo"];
      delete state.customAssets["@user/background"];
      state.userFonts = [];
      updateTweakUI();
      renderBrandKitSettings();
    }
    if (name === "cache") {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
    if (name === "all") {
      localStorage.clear();
      const dbs = await indexedDB.databases();
      for (const d of dbs || []) indexedDB.deleteDatabase(d.name);
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
      location.reload();
      return true;
    }
    toast("ok", t("settings.cleared", { name }));
    updateTweakUI();
    renderNow();
  } catch (e) {
    toast("error", String(e.message || e));
  }
  return true;
}

// Debug hook for perf/automation.
window.__fg = {
  state, settings, renderNow, fitStage, showWall, showEditor, useTemplate, buildWall, toast, t,
  currentTemplateObject, effectiveTemplateJson, buildOverridesJson,
  // v1.4.0: which built-in faces reached the engine (see ensureBuiltinAssets).
  registeredBuiltinAssets: () => [...registeredBuiltinAssets].sort(),
  ensureBuiltinAssets,
  loadOverrides, pushOverride, saveOverrides, syncBrandUI, syncCanvasUI,
  openLightbox, closeLightbox, ensureFont,
  // v1.5.0: save/load round-trip hooks. `buildSavedTemplate` used to drop text
  // inside groups and the info block, so a saved template rendered differently
  // from the canvas it was saved from; the E2E audit asserts the round trip.
  buildSavedTemplate,
  importTemplateFile,
  setLayerEdits,
  getLayerEdits,
  addUserTemplate: (obj) => {
    state.userTemplates.push({ id: obj.meta.id, name: obj.meta.name, category: obj.meta.category ?? "user", json: obj });
    state.templateCache.set(obj.meta.id, obj);
    return obj.meta.id;
  },
  removeUserTemplate: (id) => {
    state.userTemplates = state.userTemplates.filter((u) => u.id !== id);
    state.templateCache.delete(id);
  },
  freeActive: () => state.freeCollage,
  freeSpec: () => state.freeSpec,
  updateFreeSpec,
  freeSpecDefault,
  recentIds,
  // P4: favorites/collections are ordered template-id references, no JSON copies.
  reloadTemplateLibrary,
  setTemplateCategory: (id) => { activeCat = id; normalizeTemplateCat(); buildWall(); buildTemplatePicker(); },
  templateFavorites: () => [...templateFavorites],
  templateCollections: () => templateCollections.map((c) => ({ id: c.id, name: c.name, ids: [...c.ids] })),
  activeCollectionId: () => activeCollection,
  fujiRows,
  templateCategory,
  setSideTab,
  // v0.9.4: zoom + frame probes for the editor and E2E.
  applyZoom,
  displayMaxEdge,
  previewMaxEdge: PREVIEW_MAX_EDGE,
  // v0.9.0 badge properties panel bridge (global switch + color info).
  getShowLogo: () => settings.showLogo,
  setShowLogo: (v) => { settings.showLogo = !!v; saveSettings(); renderNow(); },
  brandColor: (slug) => {
    const groups = brandLibData?.groups ?? {};
    for (const g of Object.keys(groups)) {
      const it = (groups[g] ?? []).find((i) => i.slug === slug);
      if (it) return it.color ?? null;
    }
    return null;
  },
  renderBrandLibrary,
  // v0.9.0: badge library lookup for localized layer names.
  brandLabel: (slug) => {
    const groups = brandLibData?.groups ?? {};
    for (const g of Object.keys(groups)) {
      const it = (groups[g] ?? []).find((i) => i.slug === slug);
      if (it) return it.label ?? slug;
    }
    return slug;
  },
  get engine() { return state.engine; },
  // v0.6.0: HEIC lazy decoder + engine font offline warmup probes.
  loadHeifModule,
  warmFonts: warmEngineFonts,
  warmFontsStatus,
  // P5: brand kit probes. E2E drives the real settings panel; these expose the
  // resolved slots so assertions do not have to re-implement the matrix.
  brandKits: () => state.brandKits.map((k) => describeKit(k)),
  activeBrandKit: () => (activeBrandKit() ? describeKit(activeBrandKit()) : null),
  activateBrandKit,
  createBrandKit,
  updateBrandKit,
  deleteBrandKit,
  setBrandKitLogo,
  clearBrandKitLogo,
  brandKitResolution: () => {
    const tpl = currentTemplateObject() ? structuredClone(currentTemplateObject()) : {};
    const kit = effectiveBrandKit(tpl);
    return { kit: kit ? describeKit(kit) : null, ...resolveBrandSlot({ kit, template: tpl, settings }) };
  },
};
