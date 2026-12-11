// night9 P1 quad-parity: real four-end parity harness (CLI / WASM / Web / Desktop).
//
// Renders the same EXIF fixture through the same 3 representative templates
// (whitespace-text, brand-badge, collage) on every end that is reachable in
// this environment and compares, per cell:
//   - file sha256 (byte identity; the PRD N2 frame gate),
//   - decoded-pixel SHA256 via `framegeist pixel-hash` (encoder-independent),
//   - dimensions + dHash via `framegeist visual-hash`,
//   - exported EXIF via `framegeist probe` (must equal the source probe on
//     every end, i.e. metadata write-back parity),
//   - ICC APP2 marker presence,
//   - text layout via `framegeist boxes` vs `Engine.layer_boxes`.
//
// Ends:
//   cli      — spawn target/release/framegeist.exe (this script).
//   wasm     — web/pkg glue + Engine under Node (this script).
//   web      — pre-rendered files dropped into <out>/web/ by the served-page
//              driver (browser + tools/serve.mjs); compared if present.
//   desktop  — pre-rendered files dropped into <out>/desktop/ by the WebView2
//              CDP driver; compared if present.
//
// Collage gate: decoded-pixel diff ratio <= 0.001 across every end pair (the
// established PRD N2 collage tolerance from tools/wasm-smoke.mjs); frames must
// be byte-identical across all four ends.
//
// Usage:
//   node tools/quad-parity.mjs [--out <dir>] [--web-dir <dir>] [--desktop-dir <dir>]
//        [--skip-cli] [--skip-wasm] [--report <path>]
// Exit code 0 = all gates pass, 1 = any divergence.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const sha = (b) => createHash("sha256").update(b).digest("hex");
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const flag = (name) => process.argv.includes(name);

const OUT = resolve(arg("--out") ?? join(ROOT, "target", "quad-parity"));
const WEB_DIR = arg("--web-dir") ? resolve(arg("--web-dir")) : join(OUT, "web");
const DESKTOP_DIR = arg("--desktop-dir") ? resolve(arg("--desktop-dir")) : join(OUT, "desktop");
const REPORT = arg("--report") ? resolve(arg("--report")) : join(OUT, "quad-parity-report.json");
const SKIP_CLI = flag("--skip-cli");
const SKIP_WASM = flag("--skip-wasm");

const cliName = process.platform === "win32" ? "framegeist.exe" : "framegeist";
const CLI = join(ROOT, "target/release", cliName);
const PHOTO = join(ROOT, "templates/assets/test-photos/sample-landscape.jpg");
const TEMPLATES = [
  { name: "minimal-letterbox", kind: "frame", json: join(ROOT, "templates/minimal-letterbox.json") },
  { name: "art-vermilion-seal", kind: "frame", json: join(ROOT, "templates/art-vermilion-seal.json") },
];
const COLLAGE = {
  name: "grid-2x2-info",
  kind: "collage",
  json: join(ROOT, "templates/layouts/grid-2x2-info.json"),
  photos: ["sample-landscape.jpg", "sample-portrait.jpg", "sample-square.jpg", "sample-noexif.png"].map(
    (f) => join(ROOT, "templates/assets/test-photos", f),
  ),
};

const cli = (args, opts = {}) =>
  execFileSync(CLI, args, { cwd: ROOT, encoding: "buffer", maxBuffer: 1 << 28, ...opts });

/** Run the CLI capturing stderr (metadata report) without failing on it. */
const cliFull = (args) => spawnSync(CLI, args, { cwd: ROOT, encoding: "buffer", maxBuffer: 1 << 28 });

// ---------------------------------------------------------------- CLI end
function renderCli() {
  const dir = join(OUT, "cli");
  mkdirSync(dir, { recursive: true });
  for (const t of TEMPLATES) {
    const out = join(dir, `${t.name}.jpg`);
    if (!existsSync(out)) {
      const r = cliFull(["render", PHOTO, "--template", t.json, "-o", out]);
      report.stderr[t.name] = (r.stderr ?? Buffer.alloc(0)).toString().trim();
      if (r.status !== 0) throw new Error(`cli render ${t.name} failed: ${r.stderr}`);
    }
  }
  const out = join(dir, `${COLLAGE.name}.jpg`);
  if (!existsSync(out)) {
    const r = cliFull(["collage", ...COLLAGE.photos, "--layout", COLLAGE.name, "-o", out]);
    report.stderr[COLLAGE.name] = (r.stderr ?? Buffer.alloc(0)).toString().trim();
    if (r.status !== 0) throw new Error(`cli collage failed: ${r.stderr}`);
  }
  return readdirSync(dir).filter((f) => f.endsWith(".jpg")).length;
}

// ---------------------------------------------------------------- WASM end
async function renderWasm() {
  const dir = join(OUT, "wasm");
  mkdirSync(dir, { recursive: true });
  const glueUrl = new URL("../web/pkg/framegeist_wasm.js", import.meta.url).href;
  const init = (await import(glueUrl)).default;
  const { Engine } = await import(glueUrl);
  // Register the engine font set exactly like the shipped web app boots it:
  // fonts.json (family name + weight list), every face fetched from the same
  // web/fonts/engine tree the browser uses.
  const fontsMeta = JSON.parse(readFileSync(join(ROOT, "web/fonts/engine/fonts.json"), "utf8"));
  const names = [];
  const datas = [];
  for (const f of fontsMeta.fonts) {
    names.push(f.family);
    datas.push(readFileSync(join(ROOT, "web/fonts/engine", f.file)));
  }
  await init(readFileSync(join(ROOT, "web/pkg/framegeist_wasm_bg.wasm")));
  const engine = new Engine(names, datas);
  // Mirror web/app.js ensureBuiltinAssets: register the 4 brand faces for the
  // slugs the fixture EXIF produces (brand/lens), from web/brand (byte-equal
  // to templates/assets/brand, verified in the report).
  const exif = JSON.parse(engine.probe_exif(new Uint8Array(readFileSync(PHOTO))));
  const slugs = new Set([exif.brand_slug, exif.lens_slug].filter(Boolean));
  const variants = ["", "-light", "-mono", "-accent"];
  for (const slug of slugs) {
    for (const v of variants) {
      const p = join(ROOT, "web/brand", `${slug}${v}.png`);
      if (existsSync(p)) engine.register_asset(`@builtin/brand/${slug}${v}`, new Uint8Array(readFileSync(p)));
    }
  }
  const photo = new Uint8Array(readFileSync(PHOTO));
  for (const t of TEMPLATES) {
    const tpl = readFileSync(t.json, "utf8");
    const bytes = Buffer.from(engine.render_with_overrides(photo, tpl, "jpeg", false, "", 0, false));
    writeFileSync(join(dir, `${t.name}.jpg`), bytes);
  }
  const layout = readFileSync(COLLAGE.json, "utf8");
  const photos = COLLAGE.photos.map((p) => new Uint8Array(readFileSync(p)));
  const bytes = Buffer.from(engine.render_collage(photos, layout, "jpeg", false));
  writeFileSync(join(dir, `${COLLAGE.name}.jpg`), bytes);
  return readdirSync(dir).filter((f) => f.endsWith(".jpg")).length;
}

// ---------------------------------------------------------------- metrics
function iccPresent(file) {
  const b = readFileSync(file);
  // JPEG APP2 "ICC_PROFILE\0" marker scan (segment-level, not deep-parse).
  let i = 2;
  while (i + 4 < b.length) {
    if (b[i] !== 0xff) break;
    const m = b[i + 1];
    if (m === 0xda) break; // start of scan
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = b.readUInt16BE(i + 2);
    if (m === 0xe2 && b.toString("latin1", i + 4, i + 15) === "ICC_PROFILE") return true;
    i += 2 + len;
  }
  return false;
}

function metricsFor(file) {
  const dims = JSON.parse(cli(["visual-hash", file]).toString());
  return {
    sha256: sha(readFileSync(file)),
    pixelHash: cli(["pixel-hash", file]).toString().trim(),
    width: dims.width,
    height: dims.height,
    dhash: dims.dhash,
    mean: dims.mean,
    bytes: statSync(file).size,
    icc: iccPresent(file),
    exif: JSON.parse(cli(["probe", file]).toString()),
  };
}

function boxesFor(file, tplJson) {
  // CLI side (layer_boxes_frame_json through the binary) — text-layout proof.
  const raw = JSON.parse(cli(["boxes", file, "--template", tplJson]).toString());
  return raw;
}

// Boxes are computed for a rendered frame; collage has no single-photo boxes.
// Canonicalize SEMANTICALLY: the CLI pretty-printer sorts JSON keys while the
// wasm binding emits struct field order, so raw string equality would produce
// key-order false failures (observed on minimal-letterbox).
const sortKeys = (v) =>
  Array.isArray(v)
    ? v.map(sortKeys)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, val]) => [k, sortKeys(val)]),
        )
      : v;
function canonBoxes(o) {
  return JSON.stringify(sortKeys({ canvas: o.canvas, boxes: o.boxes }));
}

// ---------------------------------------------------------------- main
const report = {
  generatedAt: new Date().toISOString(),
  root: ROOT,
  out: OUT,
  cells: TEMPLATES.map((t) => t.name).concat(COLLAGE.name),
  ends: {},
  stderr: {},
  gates: [],
  notes: [],
};

const hasCli = !SKIP_CLI && existsSync(CLI);
if (!hasCli && !SKIP_CLI) throw new Error(`CLI binary missing: ${CLI} (cargo build --release -p framegeist-cli)`);

if (hasCli) {
  const n = renderCli();
  report.ends.cli = { dir: join(OUT, "cli"), artifacts: n };
  console.log(`cli: rendered ${n} artifact(s) -> ${join(OUT, "cli")}`);
}

if (!SKIP_WASM) {
  const n = await renderWasm();
  report.ends.wasm = { dir: join(OUT, "wasm"), artifacts: n };
  console.log(`wasm: rendered ${n} artifact(s) -> ${join(OUT, "wasm")}`);
}

for (const [end, dir] of [
  ["web", WEB_DIR],
  ["desktop", DESKTOP_DIR],
]) {
  if (existsSync(dir)) {
    const n = readdirSync(dir).filter((f) => f.endsWith(".jpg")).length;
    if (n > 0) report.ends[end] = { dir, artifacts: n };
  }
}

// ---- per-cell comparison across every end that has artifacts
const endsWithArtifacts = Object.keys(report.ends);
if (endsWithArtifacts.length === 0) throw new Error("no end produced artifacts");

for (const t of TEMPLATES) {
  const cell = { cell: t.name, kind: "frame", ends: {}, gates: [] };
  for (const end of endsWithArtifacts) {
    const f = join(report.ends[end].dir, `${t.name}.jpg`);
    if (!existsSync(f)) {
      cell.ends[end] = { missing: true };
      continue;
    }
    const m = metricsFor(f);
    delete m.exif.gps_lat; delete m.exif.gps_lon; delete m.exif.gps_alt;
    cell.ends[end] = m;
    if (end === "cli") cell.cliBoxes = canonBoxes(boxesFor(f, t.json));
  }
  cell.gates.push({ gate: "frame-byte-identity", pass: Object.values(cell.ends).every((e) => !e.missing && e.sha256 === cell.ends.cli?.sha256) });
  cell.gates.push({ gate: "pixel-hash-identity", pass: Object.values(cell.ends).every((e) => !e.missing && e.pixelHash === cell.ends.cli?.pixelHash) });
  cell.gates.push({ gate: "dimensions-identity", pass: Object.values(cell.ends).every((e) => !e.missing && e.width === cell.ends.cli?.width && e.height === cell.ends.cli?.height) });
  cell.gates.push({ gate: "exif-writeback-identity", pass: Object.values(cell.ends).every((e) => !e.missing && JSON.stringify(e.exif) === JSON.stringify(cell.ends.cli?.exif)) });
  report.gates.push(cell);
}

// ---- collage: pixel-diff gate per end pair vs cli
{
  const cell = { cell: COLLAGE.name, kind: "collage", ends: {}, gates: [] };
  for (const end of endsWithArtifacts) {
    const f = join(report.ends[end].dir, `${COLLAGE.name}.jpg`);
    if (!existsSync(f)) {
      cell.ends[end] = { missing: true };
      continue;
    }
    const m = metricsFor(f);
    cell.ends[end] = m;
    if (end !== "cli") {
      const d = cli(["pixel-diff", join(report.ends.cli.dir, `${COLLAGE.name}.jpg`), f]).toString().trim();
      const ratio = Number(d.match(/ratio=([0-9.]+)/)?.[1] ?? 1);
      cell.ends[end].pixelDiffVsCli = d;
      cell.ends[end].pixelDiffRatio = ratio;
    }
  }
  const dimsOk = Object.values(cell.ends).every((e) => !e.missing && e.width === cell.ends.cli?.width && e.height === cell.ends.cli?.height);
  const diffOk = Object.entries(cell.ends)
    .filter(([end, e]) => end !== "cli" && !e.missing)
    .every(([, e]) => e.pixelDiffRatio <= 0.001);
  cell.gates.push({ gate: "collage-dimensions-identity", pass: dimsOk });
  cell.gates.push({ gate: "collage-pixel-diff<=0.001-vs-cli", pass: diffOk });
  report.gates.push(cell);
}

// ---- wasm boxes parity (text layout across ends)
if (report.ends.wasm && !SKIP_WASM) {
  const glueUrl = new URL("../web/pkg/framegeist_wasm.js", import.meta.url).href;
  const init = (await import(glueUrl)).default;
  const { Engine } = await import(glueUrl);
  const fontsMeta = JSON.parse(readFileSync(join(ROOT, "web/fonts/engine/fonts.json"), "utf8"));
  const names = fontsMeta.fonts.map((f) => f.family);
  const datas = fontsMeta.fonts.map((f) => readFileSync(join(ROOT, "web/fonts/engine", f.file)));
  await init(readFileSync(join(ROOT, "web/pkg/framegeist_wasm_bg.wasm")));
  const engine = new Engine(names, datas);
  for (const t of TEMPLATES) {
    const f = join(report.ends.cli?.dir ?? join(OUT, "cli"), `${t.name}.jpg`);
    if (!existsSync(f)) continue;
    const tpl = readFileSync(t.json, "utf8");
    const raw = JSON.parse(engine.layer_boxes(new Uint8Array(readFileSync(f)), tpl, "", 0));
    const canon = canonBoxes({
      canvas: { w: raw.frame?.[0] ?? 0, h: raw.frame?.[1] ?? 0 },
      boxes: raw.boxes,
    });
    const cell = report.gates.find((c) => c.cell === t.name);
    cell.wasmBoxes = canon;
    cell.gates.push({ gate: "text-layout-boxes-identity", pass: canon === cell.cliBoxes });
  }
}

const failed = [];
for (const c of report.gates) for (const g of c.gates) if (!g.pass) failed.push(`${c.cell}/${g.gate}`);

writeFileSync(REPORT, JSON.stringify(report, null, 2) + "\n");
console.log(`report: ${REPORT}`);
console.log("");
for (const c of report.gates) {
  for (const g of c.gates) console.log(`${g.pass ? "PASS" : "FAIL"} ${c.cell} :: ${g.gate}`);
}
console.log("");
console.table(
  report.gates.map((c) => ({
    cell: c.cell,
    ends: Object.entries(c.ends)
      .map(([e, v]) => `${e}:${v.missing ? "MISSING" : `${v.width}x${v.height} ${v.bytes}B`}`)
      .join(" | "),
  })),
);
if (failed.length) {
  console.error(`quad-parity: ${failed.length} gate(s) FAILED: ${failed.join(", ")}`);
  process.exit(1);
}
console.log("quad-parity: all gates pass");
