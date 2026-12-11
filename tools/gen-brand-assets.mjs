// Generates the v0.9.0 badge asset library:
//  - brand/   official Simple Icons (CC0) when available, otherwise an
//             original typographic wordmark (never official logo artwork)
//  - lockup/  original typographic lockups for EVERY brand slug ("original" style)
//  - series/  lens-series emblems (GM/G, L/RF L, Art/DG DN, XCD/XF, Batis, APO, SP)
//  - game/    original game wordmarks (no official assets)
//  - brand/exif-auto  neutral "EXIF" marker for expression-based template cards
//
// v0.9.0 variant matrix (docs/V0.9.0-CONSTRAINTS.md §3.1):
//   brand/lockup : <slug>.png (primary: official hex when the brand color is
//                  "colorful" per tools/brand-colors.json, else black),
//                  <slug>-mono.png (black), <slug>-light.png (white)
//   series/game  : <slug>.png (black), <slug>-light.png (white)
//   all          : 512px (assets) + 96px thumbs (web library grid)
// Primary color lands on the SAME file path as before (brand/<slug>.png), so
// existing template references keep working.
//
// Icons are fetched through the GitHub Contents API (api.github.com) because
// raw.githubusercontent.com is not always reachable; see tools/brand-colors.json
// for the locked official hex snapshot.
// Usage: node tools/gen-brand-assets.mjs [--only slug[,slug]]
import { writeFileSync, mkdirSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { inflateSync, deflateSync } from "node:zlib";
import { Resvg } from "@resvg/resvg-js";

const ONLY = (() => {
  const i = process.argv.indexOf("--only");
  return i >= 0 ? new Set(process.argv[i + 1].split(",")) : null;
})();
const wanted = (slug) => !ONLY || ONLY.has(slug);

// v1.2.0: @resvg/resvg-js has no dispose API — every `new Resvg(...)` leaks its
// Rust-side fontdb/usvg tree for the lifetime of the process, and JS GC never
// returns it to the OS. A full library run renders ~500 times, which is what
// drove a node process to 128 GB committed and the machine into a blue screen
// (docs/reports/v1.2.0/incident-resvg-leak.md). So every asset is rendered in
// its own short-lived child process: the parent only enumerates work and
// aggregates results, and each child returns all native memory on exit.
const SELF = fileURLToPath(import.meta.url);
const RENDER_ONE = (() => {
  const i = process.argv.indexOf("--render-one");
  return i >= 0 ? { kind: process.argv[i + 1], slug: process.argv[i + 2] } : null;
})();
const SVG_FILE = (() => {
  const i = process.argv.indexOf("--svg-file");
  return i >= 0 ? process.argv[i + 1] : null;
})();

const FONT_DIR = "templates/assets/fonts";
const SIZE = 512;
const THUMB = 96;

const OFFICIAL_SLUGS = [
  // cameras / lenses / accessories
  "sony", "canon", "nikon", "fujifilm", "leica", "hasselblad", "panasonic",
  "ricoh", "sigma", "zeiss", "dji", "apple", "tamron", "epson", "olympus",
  "pentax", "gopro", "insta360", "sandisk", "phaseone", "profoto", "smallrig",
  // phones / tablets / laptops
  "samsung", "vivo", "oppo", "oneplus", "huawei", "honor", "google",
  "motorola", "nokia", "blackmagicdesign",
];

// Lens-first brands (no camera make in EXIF Make) — wordmarks only.
const LENS_ONLY = [
  "viltrox", "laowa", "ttartisan", "tokina", "samyang", "meike",
  "7artisans", "sirui", "yongnuo", "voigtlander",
];

// v0.9.3: phone/tablet brands get their own library group (user request).
const PHONE_SLUGS = [
  "apple", "google", "honor", "huawei", "motorola", "nokia",
  "oneplus", "oppo", "samsung", "vivo",
];

// Human-readable labels for the library grid (proper nouns stay as-is).
const LABELS = {
  sony: "Sony", canon: "Canon", nikon: "Nikon", fujifilm: "Fujifilm", leica: "Leica",
  hasselblad: "Hasselblad", panasonic: "Lumix", ricoh: "Ricoh", sigma: "Sigma",
  zeiss: "Zeiss", dji: "DJI", apple: "Apple", tamron: "Tamron", epson: "Epson",
  olympus: "OM System", pentax: "Pentax", gopro: "GoPro", insta360: "Insta360",
  sandisk: "SanDisk", phaseone: "Phase One", profoto: "Profoto", smallrig: "SmallRig",
  samsung: "Samsung", vivo: "vivo", oppo: "OPPO", oneplus: "OnePlus", huawei: "Huawei",
  honor: "HONOR", google: "Google", motorola: "Motorola", nokia: "Nokia",
  blackmagicdesign: "Blackmagic", viltrox: "Viltrox", laowa: "Laowa",
  ttartisan: "TTArtisan", tokina: "Tokina", samyang: "Samyang", meike: "Meike",
  "7artisans": "7Artisans", sirui: "Sirui", yongnuo: "Yongnuo", voigtlander: "Voigtlander",
};

const WORDMARKS = [
  { slug: "canon", text: "Canon", font: "NotoSerifSC-700.otf", weight: 700, spacing: -2 },
  { slug: "ricoh", text: "RICOH", font: "Inter-700.ttf", weight: 700, spacing: 6 },
  { slug: "sigma", text: "SIGMA", font: "SpaceGrotesk-700.ttf", weight: 700, spacing: 8 },
  { slug: "zeiss", text: "ZEISS", font: "Inter-400.ttf", weight: 400, spacing: 14 },
  { slug: "hasselblad", text: "HASSELBLAD", font: "InstrumentSans-600.ttf", weight: 600, spacing: 4 },
  { slug: "olympus", text: "OLYMPUS", font: "Inter-500.ttf", weight: 500, spacing: 10 },
  { slug: "pentax", text: "PENTAX", font: "SpaceGrotesk-600.ttf", weight: 600, spacing: 8 },
  { slug: "tamron", text: "TAMRON", font: "SpaceGrotesk-700.ttf", weight: 700, spacing: 6 },
  { slug: "viltrox", text: "VILTROX", font: "Geist-700.ttf", weight: 700, spacing: 6 },
  { slug: "laowa", text: "LAOWA", font: "Geist-600.ttf", weight: 600, spacing: 10 },
  { slug: "ttartisan", text: "TTArtisan", font: "Geist-600.ttf", weight: 600, spacing: 0 },
  { slug: "tokina", text: "TOKINA", font: "Geist-700.ttf", weight: 700, spacing: 6 },
  { slug: "samyang", text: "SAMYANG", font: "Geist-600.ttf", weight: 600, spacing: 8 },
  { slug: "meike", text: "MEIKE", font: "Geist-700.ttf", weight: 700, spacing: 6 },
  { slug: "7artisans", text: "7Artisans", font: "Geist-600.ttf", weight: 600, spacing: 0 },
  { slug: "sirui", text: "SIRUI", font: "Geist-700.ttf", weight: 700, spacing: 10 },
  { slug: "yongnuo", text: "YONGNUO", font: "Geist-600.ttf", weight: 600, spacing: 6 },
  { slug: "voigtlander", text: "VOIGTLANDER", font: "InstrumentSerif-400.ttf", weight: 400, spacing: 6 },
  { slug: "phaseone", text: "PHASE ONE", font: "Geist-600.ttf", weight: 600, spacing: 8 },
  { slug: "blackmagicdesign", text: "BLACKMAGIC", font: "Geist-700.ttf", weight: 700, spacing: 6 },
  // neutral marker shown on wall cards for expression-based templates
  { slug: "exif-auto", text: "EXIF", font: "GeistMono-500.ttf", weight: 500, spacing: 10 },
];

// Lockups: typographic render for every brand (Q2 "原创 lockup 可切换").
const LOCKUPS = [
  ...new Set([...OFFICIAL_SLUGS, ...WORDMARKS.filter((w) => w.slug !== "exif-auto").map((w) => w.slug)]),
].map((slug) => ({ slug, text: slug === "7artisans" ? "7Artisans" : slug.toUpperCase(), font: "Geist-600.ttf", weight: 600, spacing: 8 }));

const SERIES = [
  { slug: "sony-gm", text: "GM", font: "Geist-700.ttf", weight: 700, spacing: 2 },
  { slug: "sony-g", text: "G", font: "Geist-600.ttf", weight: 600, spacing: 0 },
  { slug: "canon-l", text: "L", font: "InstrumentSerif-400.ttf", weight: 400, spacing: 0 },
  // v1.6.0: nikon-s keeps the OFFICIAL S-Line artwork (brand-official-inbox/nikon-s.svg,
  // rendered to 512x512 by import-brand-inbox.mjs); it is cropped to its ink box here
  // instead of being re-drawn as the generic "S" wordmark. Enumerated for template
  // references and the library manifest only — renderOfficialSeries owns the pixels.
  { slug: "nikon-s", text: "S", font: "Geist-700.ttf", weight: 700, spacing: 0, officialSeries: true },
  { slug: "sigma-art", text: "ART", font: "Geist-700.ttf", weight: 700, spacing: 6 },
  { slug: "sigma-dgdn", text: "DG DN", font: "Geist-500.ttf", weight: 500, spacing: 4 },
  { slug: "sigma-apo", text: "APO", font: "Geist-600.ttf", weight: 600, spacing: 8 },
  { slug: "hasselblad-xcd", text: "XCD", font: "Geist-600.ttf", weight: 600, spacing: 6 },
  { slug: "fujifilm-xf", text: "XF", font: "Geist-700.ttf", weight: 700, spacing: 4 },
  { slug: "zeiss-batis", text: "BATIS", font: "Geist-500.ttf", weight: 500, spacing: 8 },
  { slug: "leica-apo", text: "APO", font: "InstrumentSerif-400.ttf", weight: 400, spacing: 8 },
  { slug: "tamron-sp", text: "SP", font: "Geist-700.ttf", weight: 700, spacing: 4 },
];

const GAMES = [
  { slug: "genshin", text: "GENSHIN", font: "CormorantGaramond-700.ttf", weight: 700, spacing: 8, size: 0.42 },
  { slug: "zzz", text: "ZZZ", font: "Unbounded-700.ttf", weight: 700, spacing: 10, size: 0.42 },
  { slug: "honkai", text: "HONKAI", font: "Geist-600.ttf", weight: 600, spacing: 8, size: 0.42 },
  { slug: "arknights", text: "ARKNIGHTS", font: "Oswald-600.ttf", weight: 600, spacing: 6, size: 0.42 },
  { slug: "wwmeet", text: "\u71d5\u4e91\u5341\u516d\u58f0", font: "MaShanZheng-400.ttf", weight: 400, spacing: 2, size: 0.62 },
  { slug: "wukong", text: "WUKONG", font: "Oswald-700.ttf", weight: 700, spacing: 10, size: 0.42 },
];

const DIRS = {
  brand: ["templates/assets/brand", "web/brand"],
  lockup: ["templates/assets/lockup", "web/lockup"],
  series: ["templates/assets/series", "web/series"],
  game: ["templates/assets/game", "web/game"],
};
for (const [a, b] of Object.values(DIRS)) {
  mkdirSync(a, { recursive: true });
  mkdirSync(join(a, "thumbs"), { recursive: true });
  mkdirSync(b, { recursive: true });
  mkdirSync(join(b, "thumbs"), { recursive: true });
}

// ------------------------------------------------------------ brand colors
const COLORS = JSON.parse(readFileSync("tools/brand-colors.json", "utf8"));
const colorFor = (slug) => {
  const entry = COLORS.icons?.[slug];
  if (entry?.colorful && !(COLORS.monoOverride ?? []).includes(slug)) return entry.hex;
  const override = COLORS.originalColorOverride?.[slug];
  if (override && !(COLORS.monoOverride ?? []).includes(slug)) return override;
  return "#000000";
};
const hasColor = (slug) => colorFor(slug) !== "#000000";

// Variants per kind: [suffix, color, creditKey]
const variantsFor = (kind, slug) => {
  if (kind === "series" || kind === "game") {
    return [["", "#000000"], ["-light", "#ffffff"]];
  }
  return [["", colorFor(slug)], ["-mono", "#000000"], ["-light", "#ffffff"]];
};

function writeVariants(entry, render, label) {
  let ok = false;
  for (const [variant, color] of variantsFor(entry.kind, entry.slug)) {
    for (const [size, sub] of [[SIZE, ""], [THUMB, "thumbs/"]]) {
      try {
        const png = render(color, size);
        for (const dir of DIRS[entry.kind]) writeFileSync(join(dir, `${sub}${entry.slug}${variant}.png`), png);
        ok = true;
      } catch (e) {
        console.log(`${label ?? entry.slug}${variant}@${size}: ${e.message}`);
      }
    }
  }
  return ok;
}

// ------------------------------------------------------- official series art
// nikon-s is genuine brand artwork, not a typographic placeholder: the yellow
// S-Line mark comes from brand-official-inbox/nikon-s.svg and is rasterised by
// tools/import-brand-inbox.mjs into a SQUARE 512px canvas (the square-canvas bug
// this work removes). The importer is intentionally left untouched, so the four
// imported faces are cropped here, losslessly, to their common alpha >= 128 ink
// box: canvas == ink, no recolour, no upscale. Main files stay 1:1 pixel crops
// (≈512x111); thumbs are rendered from the same box at height THUMB.
function pngDecode(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error(`unsupported bit depth ${bitDepth}`);
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!channels) throw new Error(`unsupported color type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(width * height * channels);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = Buffer.alloc(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[x] = v & 0xff;
    }
    cur.copy(out, y * stride);
    prev = cur;
  }
  return { width, height, channels, data: out };
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
function pngEncodeRgba(width, height, data) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
function pngInkBox(png, threshold) {
  const { width, height, channels, data } = png;
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let i = 0; i < width * height; i++) {
    if ((channels === 4 ? data[i * channels + 3] : 255) < threshold) continue;
    const x = i % width;
    const y = (i / width) | 0;
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return x1 < 0 ? null : { x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}
function pngCrop(png, box) {
  const out = Buffer.alloc(box.w * box.h * 4);
  for (let y = 0; y < box.h; y++) {
    for (let x = 0; x < box.w; x++) {
      const si = ((box.y0 + y) * png.width + (box.x0 + x)) * png.channels;
      const di = (y * box.w + x) * 4;
      out[di] = png.data[si];
      out[di + 1] = png.data[si + 1];
      out[di + 2] = png.data[si + 2];
      out[di + 3] = png.channels === 4 ? png.data[si + 3] : 255;
    }
  }
  return pngEncodeRgba(box.w, box.h, out);
}

function renderOfficialSeries(entry) {
  const variants = ["", "-light", "-mono", "-accent"];
  const files = variants.map((v) => join(DIRS.series[0], `${entry.slug}${v}.png`));
  const missing = files.filter((p) => !existsSync(p));
  if (missing.length) {
    console.log(`${entry.slug}: official faces missing (${missing.map((p) => p.split(/[\\/]/).pop()).join(", ")})`);
    return false;
  }
  const decoded = files.map((p) => pngDecode(readFileSync(p)));
  const boxes = decoded.map((png) => pngInkBox(png, 128));
  if (boxes.some((b) => !b)) return false;
  // Common ink box = intersection of the four faces. They share one geometry
  // today; the intersection keeps the crop identical even if a faint fringe
  // differs between recolours.
  const x0 = Math.max(...boxes.map((b) => b.x0));
  const y0 = Math.max(...boxes.map((b) => b.y0));
  const x1 = Math.min(...boxes.map((b) => b.x1));
  const y1 = Math.min(...boxes.map((b) => b.y1));
  const box = { x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  const thumbW = Math.max(1, Math.round((box.w * THUMB) / box.h));
  let ok = false;
  for (let i = 0; i < variants.length; i++) {
    const main = pngCrop(decoded[i], box);
    const b64 = readFileSync(files[i]).toString("base64");
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="${x0} ${y0} ${box.w} ${box.h}" width="${thumbW}" height="${THUMB}">` +
      `<image x="0" y="0" width="${decoded[i].width}" height="${decoded[i].height}" xlink:href="data:image/png;base64,${b64}"/></svg>`;
    const thumb = new Resvg(svg, { fitTo: { mode: "height", value: THUMB } }).render().asPng();
    for (const dir of DIRS.series) {
      writeFileSync(join(dir, `${entry.slug}${variants[i]}.png`), main);
      writeFileSync(join(dir, `thumbs/${entry.slug}${variants[i]}.png`), thumb);
    }
    ok = true;
  }
  console.log(`official-series ${entry.slug}: canvas ${box.w}x${box.h} from ${decoded[0].width}x${decoded[0].height}, ${variants.length} faces + thumbs`);
  return ok;
}

function renderWordmark(entry) {
  const fontPath = join(FONT_DIR, entry.font);
  if (!existsSync(fontPath)) {
    console.log(`${entry.slug}: font ${entry.font} missing, skip`);
    return false;
  }
  if (entry.kind === "series" && entry.officialSeries && existsSync(join(DIRS.series[0], `${entry.slug}.png`))) {
    return renderOfficialSeries(entry);
  }
  if (entry.kind === "series" || entry.kind === "game") return renderTightWordmark(entry);
  const svgFor = wordmarkSvg(entry);
  return writeVariants(entry, (color, size) => {
    const resvg = new Resvg(svgFor(color), {
      fitTo: { mode: "height", value: size },
      font: { fontFiles: [fontPath], loadSystemFonts: false, defaultFontFamily: "Wordmark" },
    });
    return resvg.render().asPng();
  });
}

// v1.2.0: centre on the ink bounding box, not the em box.
// `dominant-baseline="central"` centres the em box, so faces with asymmetric
// ascenders/descenders (CJK brush faces, Oswald's caps) ended up a few percent
// off-centre inside the 512px canvas — wwmeet sat 17px low, arknights 21px.
// Ink-centred placement makes every series/game badge optically centred and
// gives tools/check-brand-colors.mjs an exact invariant to assert.
const inkOffsetCache = new Map();
function inkOffset(entry, width, fontSize) {
  const key = `${entry.slug}:${fontSize}:${width}`;
  const cached = inkOffsetCache.get(key);
  if (cached) return cached;
  const fontPath = join(FONT_DIR, entry.font);
  const probe = new Resvg(wordmarkSvgRaw(entry, width, fontSize, "#000000", 0, 0), {
    font: { fontFiles: [fontPath], loadSystemFonts: false, defaultFontFamily: "Wordmark" },
  }).render();
  // Copy the render out of resvg before scanning it: reading `.pixels` lazily
  // inside the loop kills the process outright (silent exit 1, no message).
  const px = Uint8Array.from(probe.pixels);
  let x0 = probe.width, y0 = probe.height, x1 = -1, y1 = -1;
  for (let y = 0; y < probe.height; y++) {
    for (let x = 0; x < probe.width; x++) {
      if (px[(y * probe.width + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  const offset =
    x1 < 0
      ? { dx: 0, dy: 0 }
      : { dx: (width - (x0 + x1)) / 2, dy: (SIZE - (y0 + y1)) / 2 };
  inkOffsetCache.set(key, offset);
  return offset;
}

function wordmarkSvgRaw(entry, width, fontSize, color, dx, dy) {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${SIZE}" width="${width}" height="${SIZE}">` +
    `<text x="${(width / 2 + dx).toFixed(2)}" y="${(SIZE / 2 + dy).toFixed(2)}" fill="${color}" font-family="Wordmark" font-size="${fontSize}" ` +
    `font-weight="${entry.weight}" letter-spacing="${entry.spacing}" text-anchor="middle" dominant-baseline="central">${entry.text}</text></svg>`
  );
}

function wordmarkGeometry(entry) {
  const H = SIZE;
  const ratio = entry.size ?? 0.42;
  const cjk = /[\u4e00-\u9fff]/.test(entry.text);
  const fontSize = Math.round(H * ratio);
  const perChar = cjk ? 1.05 : 0.62;
  const width = Math.round(entry.text.length * fontSize * perChar + entry.spacing * entry.text.length + 40);
  const { dx, dy } = inkOffset(entry, width, fontSize);
  return { width, fontSize, dx, dy };
}

function wordmarkSvg(entry) {
  const { width, fontSize, dx, dy } = wordmarkGeometry(entry);
  return (color) => wordmarkSvgRaw(entry, width, fontSize, color, dx, dy);
}

// ------------------------------------------------------------------ tight box
// v1.5.0 badge contract: the engine draws a badge at `size.height × photo_h` using
// the PNG's canvas height, but series/game wordmarks shipped as a 512-high canvas
// whose ink only covered 22-59% of it. A nominal `size.height: 0.06` therefore drew
// visible ink of just 0.013-0.035 of the photo. These faces are now rendered with
// the viewBox cropped to the ink box — canvas == ink (pad <= 1px), so the template's
// size.height *is* the drawn ink height. Cropping happens in the SVG viewBox, so
// resvg re-renders the glyph at the target size instead of downsampling a
// pre-cropped PNG (no antialiasing loss). The name/size/variant matrix is unchanged:
// the longest side of a tight face is still SIZE (512) / THUMB (96).
function inkBoxOf(render, threshold) {
  const px = Uint8Array.from(render.pixels);
  const { width, height } = render;
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (px[(y * width + x) * 4 + 3] < threshold) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? null : { x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

function renderSvg(svg, size, fontPath) {
  const resvg = new Resvg(svg, {
    ...(size ? { fitTo: { mode: "height", value: size } } : {}),
    font: { fontFiles: [fontPath], loadSystemFonts: false, defaultFontFamily: "Wordmark" },
  });
  return resvg.render();
}

function wordmarkSvgCropped(entry, width, fontSize, color, dx, dy, box) {
  const [x, y, w, h] = box;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x.toFixed(3)} ${y.toFixed(3)} ${w.toFixed(3)} ${h.toFixed(3)}" width="${w.toFixed(3)}" height="${h.toFixed(3)}">` +
    `<text x="${(width / 2 + dx).toFixed(2)}" y="${(SIZE / 2 + dy).toFixed(2)}" fill="${color}" font-family="Wordmark" font-size="${fontSize}" ` +
    `font-weight="${entry.weight}" letter-spacing="${entry.spacing}" text-anchor="middle" dominant-baseline="central">${entry.text}</text></svg>`
  );
}

// The box is derived once per face: (1) the ink box of the centred 1:1 render gives
// the starting crop; (2) the crop is re-rendered at SIZE and its ink box measured
// with the gate's alpha >= 128 rule — any residual padding larger than one pixel is
// cancelled by insetting the viewBox and re-rendering (≤ 3 passes, deterministic).
const tightBoxCache = new Map();
function tightBox(entry, width, fontSize, dx, dy) {
  const key = `${entry.slug}:${fontSize}:${width}`;
  const hit = tightBoxCache.get(key);
  if (hit) return hit;
  const fontPath = join(FONT_DIR, entry.font);
  const natural = inkBoxOf(renderSvg(wordmarkSvgRaw(entry, width, fontSize, "#000000", dx, dy), 0, fontPath), 9);
  if (!natural) return null;
  let box = [natural.x0, natural.y0, natural.w, natural.h];
  for (let pass = 0; pass < 4; pass++) {
    const render = renderSvg(wordmarkSvgCropped(entry, width, fontSize, "#000000", dx, dy, box), SIZE, fontPath);
    const ink = inkBoxOf(render, 128);
    if (!ink) break;
    const pads = [ink.x0, render.width - 1 - ink.x1, ink.y0, render.height - 1 - ink.y1];
    if (pads.every((p) => p <= 1)) break;
    const scale = SIZE / box[3];
    const inset = (p) => (p > 1 ? (p - 0.4) / scale : 0);
    const [left, right, top, bottom] = pads.map(inset);
    if (left + right <= 0 && top + bottom <= 0) break;
    box = [box[0] + left, box[1] + top, box[2] - left - right, box[3] - top - bottom];
  }
  tightBoxCache.set(key, box);
  return box;
}

function renderTightWordmark(entry) {
  const fontPath = join(FONT_DIR, entry.font);
  const { width, fontSize, dx, dy } = wordmarkGeometry(entry);
  const box = tightBox(entry, width, fontSize, dx, dy);
  if (!box) return false;
  return writeVariants(entry, (color, size) =>
    renderSvg(wordmarkSvgCropped(entry, width, fontSize, color, dx, dy, box), size, fontPath).asPng(),
  );
}

// ------------------------------------------------- isolated single-asset render
// Child mode (`--render-one <kind> <slug> [--svg-file <path>]`): render exactly
// one asset and exit, so the OS reclaims every resvg allocation immediately.
// It never writes CREDITS.json or the library manifest — that stays in the
// parent, which keeps the "render is isolated, semantics unchanged" contract.
if (RENDER_ONE) {
  const { kind, slug } = RENDER_ONE;
  let mode = "wordmark";
  let ok = false;
  if (kind === "brand" && SVG_FILE && existsSync(SVG_FILE)) {
    const svg = readFileSync(SVG_FILE, "utf8");
    const withFill = (color) =>
      svg.replace("<svg ", `<svg fill="${color}" `).replace(/fill="currentColor"/g, `fill="${color}"`);
    mode = "official";
    ok = writeVariants({ kind, slug }, (color, size) => {
      const resvg = new Resvg(withFill(color), { fitTo: { mode: "height", value: size } });
      return resvg.render().asPng();
    });
  } else {
    const table =
      kind === "lockup" ? LOCKUPS : kind === "series" ? SERIES : kind === "game" ? GAMES : WORDMARKS;
    const entry = table.find((e) => e.slug === slug);
    if (entry) {
      ok = renderWordmark({ ...entry, kind });
      if (kind === "series" || kind === "game") mode = "tight";
    }
  }
  console.log(`RENDER_OK ${kind} ${slug} ${mode} ${ok ? 1 : 0}`);
  process.exit(0);
}

const RENDER_OK = /^RENDER_OK (\S+) (\S+) (\S+) (\S+)$/m;

// Parent side: fan out one child per asset. Rendering parameters are untouched,
// so the produced bytes are identical to an in-process run.
function renderIsolated(kind, slug, svg) {
  const args = ["--max-old-space-size=1024", SELF, "--render-one", kind, slug];
  let tmp = null;
  if (svg) {
    tmp = join(tmpdir(), `fg-brand-${slug}.svg`);
    writeFileSync(tmp, svg);
    args.push("--svg-file", tmp);
  }
  try {
    const out = execFileSync(process.execPath, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
    for (const line of out.split("\n")) {
      if (line && !line.startsWith("RENDER_OK")) console.log(line);
    }
    const m = out.match(RENDER_OK);
    return { ok: Boolean(m) && m[4] === "1", mode: m ? m[3] : "wordmark" };
  } catch (e) {
    console.log(`${kind} ${slug}: isolated render failed (${e.status ?? e.message})`);
    return { ok: false, mode: "wordmark" };
  } finally {
    if (tmp) {
      try {
        unlinkSync(tmp);
      } catch {
        /* best effort */
      }
    }
  }
}

// ---------------------------------------------------------------- official
const SI_REPO = "simple-icons/simple-icons";
const SI_REF = "develop";
let siToken = null;
try {
  siToken = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
} catch {
  /* tokenless fallback below */
}
async function fetchIcon(slug) {
  const api = `https://api.github.com/repos/${SI_REPO}/contents/icons/${slug}.svg?ref=${SI_REF}`;
  const raw = `https://raw.githubusercontent.com/${SI_REPO}/${SI_REF}/icons/${slug}.svg`;
  const attempts = [];
  if (siToken) {
    attempts.push(() =>
      fetch(api, {
        headers: { authorization: `Bearer ${siToken}`, accept: "application/vnd.github.raw", "user-agent": "FrameGeist/0.9" },
      })
    );
  }
  attempts.push(() => fetch(raw, { headers: { "user-agent": "FrameGeist/0.9" } }));
  for (const attempt of attempts) {
    for (let retry = 1; retry <= 2; retry++) {
      try {
        const res = await attempt();
        if (res.ok) return await res.text();
        if (res.status === 404) break;
      } catch {
        if (retry < 2) await new Promise((r) => setTimeout(r, 800));
      }
    }
  }
  return null;
}

const iconSlugs = [];
const iconCredits = {};
for (const slug of OFFICIAL_SLUGS) {
  if (!wanted(slug)) continue;
  const svg = await fetchIcon(slug);
  if (!svg) {
    console.log(`brand ${slug}: icon fetch failed (fallback to wordmark)`);
    continue;
  }
  const r = renderIsolated("brand", slug, svg);
  if (r.ok) {
    iconSlugs.push(slug);
    iconCredits[slug] = { hex: COLORS.icons?.[slug]?.hex ?? "#000000", colorful: hasColor(slug), title: COLORS.icons?.[slug]?.title ?? slug };
  }
}
console.log(`official icons: ${iconSlugs.length}/${OFFICIAL_SLUGS.length} (${iconSlugs.filter(hasColor).length} colorful)`);

// ------------------------------------------------- wordmarks (brand fallback)
const wordCredits = [];
for (const w of WORDMARKS) {
  const kind = "brand";
  if (!wanted(w.slug)) continue;
  if (iconSlugs.includes(w.slug)) {
    // Official Simple Icons mark wins for the "official" style (Q2 default).
    wordCredits.push({ slug: w.slug, kind, font: w.font, note: "official icon preferred" });
    continue;
  }
  if (renderIsolated("brand", w.slug).ok) {
    wordCredits.push({ slug: w.slug, kind, font: w.font });
    console.log(`brand wordmark ${w.slug}.png`);
  }
}

// ------------------------------------------------------------------- lockups
const lockupCredits = [];
for (const l of LOCKUPS) {
  if (!wanted(l.slug)) continue;
  if (renderIsolated("lockup", l.slug).ok) lockupCredits.push({ slug: l.slug, font: l.font, colorful: hasColor(l.slug), hex: hasColor(l.slug) ? colorFor(l.slug) : null });
}
console.log(`lockups: ${lockupCredits.length} (${lockupCredits.filter((l) => l.colorful).length} colorful)`);

// --------------------------------------------------------------- series/game
for (const [kind, items] of [["series", SERIES], ["game", GAMES]]) {
  for (const item of items) {
    if (!wanted(item.slug)) continue;
    if (renderIsolated(kind, item.slug).ok) console.log(`${kind} ${item.slug}.png`);
  }
}

// ------------------------------------------------------------------ credits
if (!ONLY) {
writeFileSync(
  join(DIRS.brand[0], "CREDITS.json"),
  JSON.stringify(
    {
      source: "Simple Icons (https://simpleicons.org) + original FrameGeist typographic wordmarks/lockups (OFL fonts)",
      license:
        "CC0-1.0 (icon files); wordmarks/lockups rendered from OFL fonts by this project; brand names and logos remain trademarks of their owners",
      disclaimer:
        "Icons/wordmarks/lockups are used to indicate the camera/lens/device brand from EXIF metadata. No endorsement or affiliation is implied.",
      officialIcons: iconSlugs,
      officialColors: iconCredits,
      wordmarks: wordCredits,
      lockups: lockupCredits.map((l) => l.slug),
      variants: "primary (official color when colorful) + -mono + -light; 512px + 96px thumbs",
      colorRule: COLORS.rule,
      colorSource: COLORS.source,
      originalColorOverride: COLORS.originalColorOverride ?? {},
      neutral: "brand/exif-auto (original EXIF marker for expression-based templates)",
    },
    null,
    2,
  ) + "\n",
);

// -------------------------------------------------------- library manifest v4
const allSlugs = Array.from(new Set([...iconSlugs, ...WORDMARKS.map((w) => w.slug)])).sort()
  .filter((s) => s !== "exif-auto");
const cameraGroup = allSlugs.filter((s) => !LENS_ONLY.includes(s) && !PHONE_SLUGS.includes(s));
const phoneGroup = allSlugs.filter((s) => PHONE_SLUGS.includes(s));
const lensGroup = allSlugs.filter((s) => !PHONE_SLUGS.includes(s));
const label = (slug) => LABELS[slug] ?? slug.replace(/(^|-)([a-z])/g, (_, p, c) => `${p ? " " : ""}${c.toUpperCase()}`);
const item = (slug) => ({
  slug,
  label: label(slug),
  official: iconSlugs.includes(slug),
  color: hasColor(slug) ? colorFor(slug) : null,
});
const manifest = {
  version: 4,
  generatedAt: new Date().toISOString(),
  neutral: "exif-auto",
  colorRule: COLORS.rule,
  groups: {
    camera: cameraGroup.map(item),
    phone: phoneGroup.map(item),
    lens: lensGroup.map(item),
    series: SERIES.map((s) => ({ slug: s.slug, label: s.text, official: false, color: null })),
    game: GAMES.map((g) => ({ slug: g.slug, label: g.slug.toUpperCase(), official: false, color: null })),
  },
};
writeFileSync(join(DIRS.brand[1], "index.json"), JSON.stringify(manifest, null, 2) + "\n");
writeFileSync(join(DIRS.lockup[1], "index.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`library manifest v4: camera ${manifest.groups.camera.length}, phone ${manifest.groups.phone.length}, lens ${manifest.groups.lens.length}, series ${manifest.groups.series.length}, game ${manifest.groups.game.length}`);
console.log(`colorful brands: ${cameraGroup.filter(hasColor).join(", ")}`);
}
console.log(ONLY ? `only mode: regenerated ${[...ONLY].join(",")} (manifest/credits untouched)` : "all brand assets done");
