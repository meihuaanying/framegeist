// P5 (v1.6.0): brand kits — host-side data model and slot resolution.
//
// The engine has no concept of a "brand kit": a kit is a host-side bundle of
// presentation defaults that the web app resolves into an ordinary template
// JSON before rendering. Keeping the resolver here (DOM-free, no WASM import)
// lets node:test pin the priority matrix without a browser.
//
// Priority (high → low), see docs/reports/v1.6.0/PROGRESS.md §12.1.1:
//   logo      showLogo:false  >  kit logo  >  template logo layer  >  none
//   watermark kit watermark   >  template watermark layer        >  none
//   text      per-template tweak  >  kit textDefaults  >  settings defaults
//   export    preset.brandKitId  >  settings.activeBrandKit  >  template.brandKit
//
// Security/discipline notes:
//   - kit ids are slugs and are also used in asset paths + IndexedDB keys.
//   - watermark copy is a sandbox expression built from a literal; quotes,
//     backslashes and newlines are rewritten because the engine rejects them.
//   - a template's `brandKit` field is never forwarded to the engine: the
//     engine denies unknown template fields, so applyBrandKit() strips it.

export const BRAND_KITS_KEY = "fg-brand-kits-v1";
export const BRAND_KIT_ASSET_PREFIX = "@user/brand-kit/";
// IndexedDB `assets` store keys holding the raw logo bytes per kit.
export const BRAND_KIT_LOGO_KEY_PREFIX = "brandkit:";
export const MAX_BRAND_KITS = 24;
export const WATERMARK_LAYER_ID = "brandkit-watermark";
export const DEFAULT_WATERMARK = {
  enabled: false,
  text: "",
  position: "bottom-right",
  color: "auto",
  opacity: 0.9,
};
export const DEFAULT_TEXT_DEFAULTS = {
  fontFamily: "",
  textColor: "",
  useColor: false,
};
export const WATERMARK_POSITIONS = [
  "bottom-right",
  "bottom-left",
  "bottom-center",
  "top-right",
  "top-left",
  "top-center",
];
// EXIF keys the engine's `fmt()` evaluator can resolve; anything else would
// make the expression return None and drop the watermark entirely.
const WATERMARK_KEYS = new Set([
  "make",
  "model",
  "model_pretty",
  "lens",
  "focal",
  "aperture",
  "shutter",
  "iso",
  "datetime",
  "brand_slug",
  "lens_slug",
  "lens_series",
]);
const HEX_RE = /^#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?$/;
const KIT_ID_RE = /^bk-[a-z0-9-]{1,48}$/;

const asString = (v, max = 80) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const clamp = (n, min, max, fallback) => {
  const x = Number(n);
  return Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : fallback;
};

export function kitAsset(id) {
  return `${BRAND_KIT_ASSET_PREFIX}${id}`;
}
export function kitLogoStoreKey(id) {
  return `${BRAND_KIT_LOGO_KEY_PREFIX}${id}`;
}
export function isBrandKitId(value) {
  return typeof value === "string" && KIT_ID_RE.test(value);
}
export function newKitId(seed = Date.now()) {
  // Deterministic enough for storage keys; caller may pass an explicit seed.
  return `bk-${Number(seed).toString(36)}`;
}

export function normalizeWatermark(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const position = WATERMARK_POSITIONS.includes(source.position)
    ? source.position
    : DEFAULT_WATERMARK.position;
  const color = typeof source.color === "string" && (source.color === "auto" || HEX_RE.test(source.color))
    ? source.color
    : DEFAULT_WATERMARK.color;
  return {
    enabled: source.enabled === true,
    text: asString(source.text, 80),
    position,
    color,
    opacity: clamp(source.opacity, 0.2, 1, DEFAULT_WATERMARK.opacity),
  };
}

export function normalizeTextDefaults(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const textColor = typeof source.textColor === "string" && HEX_RE.test(source.textColor)
    ? source.textColor
    : "";
  return {
    fontFamily: asString(source.fontFamily, 64),
    textColor,
    useColor: source.useColor === true && !!textColor,
  };
}

/** Normalize one kit. Unknown/partial payloads are tolerated (old data). */
export function normalizeKit(raw, fallback = {}) {
  const source = raw && typeof raw === "object" ? raw : {};
  const id = isBrandKitId(source.id)
    ? source.id
    : isBrandKitId(fallback.id)
      ? fallback.id
      : newKitId(fallback.seed ?? Date.now());
  const name = asString(source.name, 40) || asString(fallback.name, 40) || `${fallback.label ?? "Kit"} ${fallback.index ?? 1}`;
  return {
    id,
    name: name.slice(0, 40),
    logo: source.logo === true || !!fallback.logo,
    watermark: normalizeWatermark(source.watermark),
    textDefaults: normalizeTextDefaults(source.textDefaults),
    exportPresetId: asString(source.exportPresetId, 64),
  };
}

/**
 * Accept every shape this key has plausibly had:
 *   null | [] | {kits:[...]} | {version:1,kits:[...]} | {<id>: {...}}
 * Returns a de-duplicated, normalized array (never throws).
 */
export function migrateKits(raw) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw && typeof raw === "object" && Array.isArray(raw.kits)) list = raw.kits;
  else if (raw && typeof raw === "object") {
    list = Object.entries(raw).map(([id, value]) =>
      value && typeof value === "object" ? { id, ...value } : { id });
  }
  const seen = new Set();
  const out = [];
  for (const [index, entry] of list.slice(0, MAX_BRAND_KITS).entries()) {
    const kit = normalizeKit(entry, { index: index + 1, label: "Kit", seed: Date.now() + index });
    if (seen.has(kit.id)) continue;
    seen.add(kit.id);
    out.push(kit);
  }
  return out;
}

/** Fill fields added after a settings blob was written (export presets). */
export function migrateSettings(raw) {
  const out = { ...(raw && typeof raw === "object" ? raw : {}) };
  out.activeBrandKit = typeof out.activeBrandKit === "string" ? out.activeBrandKit : "";
  const presets = Array.isArray(out.exportPresets) ? out.exportPresets : [];
  out.exportPresets = presets.map((p) => ({
    ...(p && typeof p === "object" ? p : {}),
    brandKitId: typeof p?.brandKitId === "string" && isBrandKitId(p.brandKitId) ? p.brandKitId : "",
  }));
  return out;
}

/**
 * Expression + fallback for a watermark line. Literal-only copy becomes
 * `'…'`; whitelisted `{exif_key}` placeholders become `fmt('…', exif)` and
 * `{year}` is substituted at apply time (local wall clock).
 */
export function buildWatermarkContent(text, { year = new Date().getFullYear() } = {}) {
  let literal = String(text ?? "")
    .replace(/\{year\}/gi, String(year))
    .replace(/['\\]/g, (c) => (c === "'" ? "\u2019" : "/"))
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  if (!literal) return null;
  const keys = [...literal.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1].toLowerCase());
  const dynamic = keys.filter((k) => WATERMARK_KEYS.has(k));
  if (dynamic.length === 0) {
    return [{ expr: `'${literal}'`, fallback: literal }];
  }
  const expr = literal.replace(/\{([A-Za-z0-9_]+)\}/g, (m, key) =>
    WATERMARK_KEYS.has(String(key).toLowerCase()) ? `{${key}}` : "");
  // Fallback is the copy with placeholders blanked: showing raw `{model}` to
  // the user when the photo has no EXIF would look like a broken template.
  const fallback = literal.replace(/\{[A-Za-z0-9_]+\}/g, "").replace(/\s+/g, " ").trim();
  return [{ expr: `fmt('${expr}', exif)`, fallback }];
}

/** Engine text layer for the kit watermark (null when disabled/empty). */
export function watermarkLayer(kit) {
  const wm = normalizeWatermark(kit?.watermark);
  if (!wm.enabled) return null;
  const content = buildWatermarkContent(wm.text);
  if (!content) return null;
  const right = wm.position.endsWith("right");
  const left = wm.position.endsWith("left");
  const bottom = wm.position.startsWith("bottom");
  // `auto` is the engine's contrast-aware text colour (v0.3 rule), so a kit
  // watermark stays readable on white, black and photographic bands alike.
  const color = wm.color === "auto" ? "auto" : wm.color;
  return {
    type: "text",
    id: WATERMARK_LAYER_ID,
    anchor: wm.position,
    offset: {
      x: right ? -0.035 : left ? 0.035 : 0,
      y: bottom ? -0.04 : 0.04,
    },
    z: 900,
    align: right ? "right" : left ? "left" : "center",
    opacity: wm.opacity,
    font: { family: ["Inter"], size: 0.018, weight: 500, color },
    content,
  };
}

function allLayers(layers) {
  const out = [];
  const walk = (list) => {
    for (const layer of list ?? []) {
      out.push(layer);
      if (layer?.type === "group") walk(layer.children);
    }
  };
  walk(layers);
  return out;
}

function isBrandAsset(asset) {
  if (typeof asset !== "string") return false;
  return asset.startsWith("@builtin/brand/")
    || asset.startsWith("@builtin/lockup/")
    || asset.startsWith("@builtin/series/")
    || asset.startsWith("@builtin/lens/")
    || asset === "@user/logo"
    || asset.startsWith(BRAND_KIT_ASSET_PREFIX);
}

function isTemplateWatermarkLayer(layer) {
  return layer?.type === "text" && /^watermark(?:-|$)/.test(String(layer.id ?? ""));
}

/**
 * Resolve which source wins for each slot. Pure: no storage, no engine.
 * `settings.showLogo === false` is the hard kill switch for the logo slot
 * (it already disables built-in badges in the engine).
 */
export function resolveBrandSlot({ kit = null, template = null, settings = {} } = {}) {
  const layers = allLayers(template?.layers);
  const brandLayers = layers.filter((l) => l?.type === "image" && isBrandAsset(l.asset));
  const templateWatermarks = layers.filter(isTemplateWatermarkLayer);
  const showLogo = settings?.showLogo !== false;
  const hasKitLogo = !!(kit && kit.logo);
  const wm = normalizeWatermark(kit?.watermark);
  const hasKitWatermark = wm.enabled && wm.text.length > 0;
  return {
    kitId: kit?.id ?? "",
    showLogo,
    logo: {
      source: !showLogo ? "disabled" : hasKitLogo ? "kit" : brandLayers.length ? "template" : "none",
      asset: showLogo && hasKitLogo ? kitAsset(kit.id) : "",
      layerIds: brandLayers.map((l) => l.id),
    },
    watermark: {
      source: hasKitWatermark ? "kit" : templateWatermarks.length ? "template" : "none",
      layer: hasKitWatermark ? watermarkLayer(kit) : null,
      replaces: hasKitWatermark ? templateWatermarks.map((l) => l.id) : [],
    },
    textDefaults: normalizeTextDefaults(kit?.textDefaults),
  };
}

/**
 * Apply a resolution to a template object (mutates and returns it).
 * Always strips `brandKit` so the engine's deny_unknown_fields stays happy.
 */
export function applyBrandKit(template, resolution) {
  if (!template || typeof template !== "object") return template;
  delete template.brandKit;
  if (!resolution) return template;
  if (resolution.logo?.source === "kit" && resolution.logo.asset) {
    for (const layer of allLayers(template.layers)) {
      if (layer?.type !== "image" || !isBrandAsset(layer.asset)) continue;
      if (!resolution.logo.layerIds.includes(layer.id)) continue;
      layer.asset = resolution.logo.asset;
      delete layer.tint;
    }
  }
  if (resolution.watermark?.source === "kit" && resolution.watermark.layer) {
    const replaces = new Set(resolution.watermark.replaces ?? []);
    // Drop both the template's own watermark slot and any kit layer from a
    // previous pass, so re-applying the same kit is idempotent.
    template.layers = (template.layers ?? []).filter(
      (l) => !replaces.has(l.id) && l.id !== WATERMARK_LAYER_ID,
    );
    template.layers.push(structuredCloneSafe(resolution.watermark.layer));
  } else if (resolution.watermark?.source !== "kit") {
    // Kit watermark disabled: a stale layer baked into an edited template
    // must not survive, otherwise turning the kit off keeps its watermark.
    template.layers = (template.layers ?? []).filter((l) => l.id !== WATERMARK_LAYER_ID);
  }
  return template;
}

function structuredCloneSafe(value) {
  return typeof structuredClone === "function"
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value));
}

/**
 * Which kit applies to a template: an explicitly activated kit wins; else a
 * template reference resolved against the local store; else the template's
 * embedded snapshot (logo dropped — its bytes never travel inside JSON).
 */
export function chooseBrandKit({ activeKit = null, template = null, kits = [] } = {}) {
  if (activeKit) return activeKit;
  const ref = template?.brandKit;
  if (!ref || typeof ref !== "object") return null;
  const linked = Array.isArray(kits) ? kits.find((k) => k.id === ref.id) : null;
  if (linked) return linked;
  if (!ref.watermark && !ref.textDefaults) return null;
  return normalizeKit({ ...ref, logo: false }, { index: 1, label: "Kit" });
}

/** Human-readable dump for the settings panel and E2E probes. */
export function describeKit(kit) {
  const wm = normalizeWatermark(kit?.watermark);
  return {
    id: kit?.id ?? "",
    name: kit?.name ?? "",
    logo: !!kit?.logo,
    watermark: { enabled: wm.enabled && !!wm.text, text: wm.text, position: wm.position },
    textDefaults: normalizeTextDefaults(kit?.textDefaults),
    exportPresetId: kit?.exportPresetId ?? "",
  };
}
