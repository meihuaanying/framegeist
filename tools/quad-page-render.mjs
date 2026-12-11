// night9 P1 quad-parity: the page-side render snippet shared by the WEB end
// (served by tools/serve.mjs, driven by a real browser) and the DESKTOP end
// (Tauri WebView2, driven over CDP via WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS).
//
// The snippet is evaluated inside the page. It only fetches same-origin
// assets (engine glue, engine fonts, brand faces) and receives all repo-side
// bytes (photo / template JSON / layout JSON) as base64 arguments, so it works
// identically under both origins and never needs cross-origin access (the
// desktop CSP `connect-src 'self'` would reject it).
//
// Exports buildQuadPageRender(args) -> JS expression string whose evaluation
// yields [{ name, b64 }] — the rendered JPEG(s) as base64.

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const b64 = (file) => readFileSync(file).toString("base64");
const txt = (file) => readFileSync(file, "utf8");

/** Build the in-page expression. cells: [{name, kind, tplPath, layoutPath?, photos?: [paths]}] */
export function buildQuadPageRender(cells) {
  const payload = {
    fontsBase: "/fonts/engine/",
    brandBase: "/brand/",
    glueBase: "/pkg/framegeist_wasm.js",
    fontNames: null, // filled in-page from fonts.json (same-origin fetch)
    photos: {}, // name -> base64
    texts: {}, // name -> utf8 string
    cells: cells.map((c) => ({
      name: c.name,
      kind: c.kind,
      tpl: txt(c.tplPath),
      layout: c.layoutPath ? txt(c.layoutPath) : null,
      photos: (c.photos ?? []).map((p) => join(p)),
      photoKeys: (c.photos ?? []).map((p) => "photo:" + p),
    })),
  };
  // pass every referenced file once
  const photoPaths = new Set();
  for (const c of cells) for (const p of c.photos ?? []) photoPaths.add(p);
  // frames always use the single EXIF fixture as their photo
  const FRAME_PHOTO = join(ROOT, "templates/assets/test-photos/sample-landscape.jpg");
  photoPaths.add(FRAME_PHOTO);
  payload.photos = {};
  for (const p of photoPaths) payload.photos["photo:" + p] = b64(p);
  payload.framePhotoKey = "photo:" + FRAME_PHOTO;

  return `(() => {
  const P = ${JSON.stringify(payload)};
  const u8FromB64 = (s) => {
    const bin = atob(s);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  };
  const b64FromU8 = (u) => {
    let s = "";
    const CH = 0x8000;
    for (let i = 0; i < u.length; i += CH) s += String.fromCharCode.apply(null, u.subarray(i, i + CH));
    return btoa(s);
  };
  return (async () => {
    const meta = await (await fetch(P.fontsBase + "fonts.json", { cache: "no-store" })).json();
    const names = [];
    const datas = [];
    for (const f of meta.fonts) {
      names.push(f.family);
      datas.push(u8FromB64(await (await fetch(P.fontsBase + f.file, { cache: "no-store" })).arrayBuffer()));
    }
    const mod = await import(P.glueBase);
    await mod.default();
    const engine = new mod.Engine(names, datas);
    // mirror web/app.js ensureBuiltinAssets: probe EXIF -> register the 4
    // brand faces for the produced slugs (brand + lens), same-origin only.
    const photo = u8FromB64(P.photos[P.framePhotoKey]);
    const exif = JSON.parse(engine.probe_exif(photo));
    const variants = ["", "-light", "-mono", "-accent"];
    for (const slug of new Set([exif.brand_slug, exif.lens_slug].filter(Boolean))) {
      for (const v of variants) {
        try {
          const res = await fetch(P.brandBase + slug + v + ".png");
          if (!res.ok) continue;
          engine.register_asset("@builtin/brand/" + slug + v, new Uint8Array(await res.arrayBuffer()));
        } catch (e) { /* missing asset -> blank slot (by design) */ }
      }
    }
    const out = [];
    for (const c of P.cells) {
      let bytes;
      if (c.kind === "frame") {
        bytes = engine.render_with_overrides(photo, c.tpl, "jpeg", false, "", 0, false);
      } else {
        const refs = c.photoKeys.map((k) => u8FromB64(P.photos[k]));
        bytes = engine.render_collage(refs, c.layout, "jpeg", false);
      }
      out.push({ name: c.name, b64: b64FromU8(new Uint8Array(bytes)) });
    }
    return { ok: true, outputs: out };
  })().catch((e) => ({ ok: false, error: String(e && e.message ? e.message : e) }));
})()`;
}
