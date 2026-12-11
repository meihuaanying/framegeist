//! night9 P1 (quad-parity): native-side anchor for the four-end parity set.
//!
//! The quad-parity harness (`tools/quad-parity.mjs`) compares CLI / WASM / Web
//! / Desktop outputs live. This file pins the NATIVE reference that every
//! other end is compared against, for the three representative quad cells:
//!
//!   - `minimal-letterbox`  — whitespace + text (Inter, EXIF-driven caption),
//!   - `art-vermilion-seal` — brand badge + CJK serif typography (Noto Serif
//!     SC; exercises the glyph-fallback chain that went non-deterministic —
//!     see the determinism test below),
//!   - `grid-2x2-info`      — 4-photo collage with an EXIF info bar.
//!
//! What is asserted (one test per guarantee):
//!   1. `quad_cells_deterministic_across_processes` — re-rendering the same
//!      cells through a second set of CLI processes is byte-identical. This
//!      is the regression pin for the night9 fix in `text.rs`: the cosmic-text
//!      font database was built in per-process random HashMap order, so
//!      `art-vermilion-seal` produced a different file hash on every run
//!      (observed: 3 runs → 3 hashes) and the WASM shell could never match
//!      the native one for fallback-affected text.
//!   2. `quad_parity_manifest_matches_render` — every cell hash matches the
//!      checked-in manifest (`tests/_quad_parity/manifest.json`, hashes only,
//!      same convention as `_cli_golden/manifest.json`).
//!   3. `quad_exif_writeback_preserved` — the rendered frames keep the source
//!      photo's descriptive EXIF (model/lens/focal/aperture/shutter/ISO/time/
//!      orientation/brand slugs) and never invent GPS.
//!   4. `quad_text_layout_boxes_stable_across_processes` — `boxes` output
//!      (canonically sorted JSON) is identical across two processes, so the
//!      text-layout geometry other ends mirror cannot drift.
//!
//! Regenerate the manifest with:
//!   FRAMEGEIST_UPDATE_QUAD_GOLDEN=1 cargo test -p framegeist-cli --test quad_parity

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use framegeist_core::probe_exif;
use sha2::{Digest, Sha256};

const FRAME_TEMPLATES: [&str; 2] = ["minimal-letterbox", "art-vermilion-seal"];
const COLLAGE_LAYOUT: &str = "grid-2x2-info";

/// The quad-parity fixture set: one EXIF-rich landscape drives the frames;
/// the collage needs 4 slots so it uses the repo's standard 4-photo set
/// (same order as tools/wasm-smoke.mjs).
const FRAME_PHOTO: &str = "templates/assets/test-photos/sample-landscape.jpg";
const COLLAGE_PHOTOS: [&str; 4] = [
    "templates/assets/test-photos/sample-landscape.jpg",
    "templates/assets/test-photos/sample-portrait.jpg",
    "templates/assets/test-photos/sample-square.jpg",
    "templates/assets/test-photos/sample-noexif.png",
];

/// Descriptive EXIF fields that must survive the render (metadata write-back
/// parity across all four ends — every shell funnels through the same core
/// surgery path, and any end losing a field shows up here first).
const KEPT_FIELDS: [&str; 12] = [
    "make",
    "model",
    "model_pretty",
    "lens",
    "focal_mm",
    "aperture",
    "shutter",
    "iso",
    "datetime",
    "orientation",
    "brand_slug",
    "lens_series",
];

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("repo root")
}

fn manifest_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/_quad_parity/manifest.json")
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Canonical JSON: recursively sort object keys so the CLI pretty-printer's
/// BTreeMap order and any other serializer compare equal.
fn canon_json(raw: &str) -> String {
    fn sort(v: &serde_json::Value) -> serde_json::Value {
        match v {
            serde_json::Value::Object(map) => {
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort();
                let mut out = serde_json::Map::new();
                for k in keys {
                    out.insert(k.clone(), sort(&map[k]));
                }
                serde_json::Value::Object(out)
            }
            serde_json::Value::Array(items) => {
                serde_json::Value::Array(items.iter().map(sort).collect())
            }
            other => other.clone(),
        }
    }
    let v: serde_json::Value = serde_json::from_str(raw).expect("boxes output is JSON");
    serde_json::to_string(&sort(&v)).expect("serialize canonical json")
}

/// Unique per-process temp workspace (no cleanup — same convention as
/// cli_golden; repeated runs get a fresh dir via pid + subsecond nanos).
fn unique_workspace() -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("fg-quad-parity-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp workspace");
    dir
}

fn run_cli(args: &[String]) -> Vec<u8> {
    let out = Command::new(env!("CARGO_BIN_EXE_framegeist"))
        .current_dir(repo_root())
        .args(args)
        .output()
        .expect("spawn framegeist binary (cargo builds it for integration tests)");
    assert!(
        out.status.success(),
        "framegeist {:?} failed:\nstdout: {}\nstderr: {}",
        args,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    );
    out.stdout
}

/// Render one cell through a fresh CLI process; returns the output bytes.
fn render_cell(ws: &Path, tag: &str, cell: &str) -> Vec<u8> {
    let out_path = ws.join(tag).join(format!("{cell}.jpg"));
    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent).expect("mkdir cell output dir");
    }
    let out_str = out_path.display().to_string();
    let root = repo_root();
    let args: Vec<String> = if cell == COLLAGE_LAYOUT {
        let mut a = vec!["collage".to_string()];
        for p in COLLAGE_PHOTOS {
            a.push(root.join(p).display().to_string());
        }
        a.push("--layout".to_string());
        a.push(COLLAGE_LAYOUT.to_string());
        a.push("-o".to_string());
        a.push(out_str);
        a
    } else {
        vec![
            "render".to_string(),
            root.join(FRAME_PHOTO).display().to_string(),
            "--template".to_string(),
            cell.to_string(),
            "-o".to_string(),
            out_str,
        ]
    };
    run_cli(&args);
    std::fs::read(&out_path)
        .unwrap_or_else(|e| panic!("missing output {}: {e}", out_path.display()))
}

struct Cells {
    /// pass-1 bytes per cell (determinism + manifest + exif assertions).
    pass1: BTreeMap<String, Vec<u8>>,
    /// pass-2 sha256 per cell (fresh processes).
    hashes2: BTreeMap<String, String>,
    /// canonical `boxes` JSON, invocation A per frame template.
    boxes1: BTreeMap<String, String>,
    /// canonical `boxes` JSON, invocation B per frame template.
    boxes2: BTreeMap<String, String>,
}

static CELLS: OnceLock<Cells> = OnceLock::new();

fn cells() -> &'static Cells {
    CELLS.get_or_init(|| {
        let ws = unique_workspace();
        let mut pass1 = BTreeMap::new();
        let mut hashes2 = BTreeMap::new();
        let mut boxes1 = BTreeMap::new();
        let mut boxes2 = BTreeMap::new();
        let mut all = FRAME_TEMPLATES.to_vec();
        all.push(COLLAGE_LAYOUT);
        for cell in all {
            let bytes = render_cell(&ws, "pass1", cell);
            assert_eq!(&bytes[0..2], &[0xFF, 0xD8], "{cell}: output is not a JPEG");
            pass1.insert(cell.to_string(), bytes);
            let second = render_cell(&ws, "pass2", cell);
            hashes2.insert(cell.to_string(), sha256_hex(&second));
            if FRAME_TEMPLATES.contains(&cell) {
                let tpl = cell.to_string();
                let photo = repo_root().join(FRAME_PHOTO).display().to_string();
                let raw1 = String::from_utf8(run_cli(&[
                    "boxes".to_string(),
                    photo.clone(),
                    "--template".to_string(),
                    tpl.clone(),
                ]))
                .expect("boxes output utf8");
                let raw2 = String::from_utf8(run_cli(&[
                    "boxes".to_string(),
                    photo,
                    "--template".to_string(),
                    tpl,
                ]))
                .expect("boxes output utf8");
                boxes1.insert(cell.to_string(), canon_json(&raw1));
                boxes2.insert(cell.to_string(), canon_json(&raw2));
            }
        }
        Cells {
            pass1,
            hashes2,
            boxes1,
            boxes2,
        }
    })
}

fn write_manifest(hashes: &BTreeMap<String, String>) {
    let path = manifest_path();
    std::fs::create_dir_all(path.parent().unwrap()).expect("mkdir manifest dir");
    let json = serde_json::to_string_pretty(hashes).expect("serialize manifest");
    std::fs::write(&path, json + "\n").expect("write manifest");
    println!("quad parity manifest updated: {}", path.display());
}

fn read_manifest() -> BTreeMap<String, String> {
    let path = manifest_path();
    let raw = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "quad parity manifest missing at {} ({e}); regenerate with \
             FRAMEGEIST_UPDATE_QUAD_GOLDEN=1 cargo test -p framegeist-cli --test quad_parity",
            path.display()
        )
    });
    serde_json::from_str(&raw).expect("parse quad parity manifest JSON")
}

/// Requirement ①: the same render through fresh CLI processes must be
/// byte-identical. Pre-fix, `art-vermilion-seal` produced a different hash on
/// every run (fontdb built in per-process random HashMap order).
#[test]
fn quad_cells_deterministic_across_processes() {
    let c = cells();
    for (cell, bytes) in &c.pass1 {
        let h1 = sha256_hex(bytes);
        let h2 = &c.hashes2[cell];
        assert_eq!(
            h1, *h2,
            "{cell}: re-rendering through a second process produced different bytes \
             (shaper/fontdb order is not deterministic)"
        );
    }
}

/// Requirement ②: manifest (hashes only) covers exactly the quad cells and
/// matches the render pass.
#[test]
fn quad_parity_manifest_matches_render() {
    let c = cells();
    let hashes1: BTreeMap<String, String> = c
        .pass1
        .iter()
        .map(|(k, v)| (k.clone(), sha256_hex(v)))
        .collect();
    if std::env::var("FRAMEGEIST_UPDATE_QUAD_GOLDEN").as_deref() == Ok("1") {
        write_manifest(&hashes1);
        return;
    }
    let manifest = read_manifest();
    assert_eq!(
        manifest.len(),
        hashes1.len(),
        "quad manifest must cover exactly the {} quad cells (found {})",
        hashes1.len(),
        manifest.len()
    );
    for (cell, hash) in &hashes1 {
        assert_eq!(
            manifest.get(cell),
            Some(hash),
            "{cell}: render hash drifted from the quad manifest (engine font/shape \
             order changed? regenerate only after verifying determinism)"
        );
    }
}

/// Requirement ③: the frames keep the source photo's descriptive EXIF and
/// never invent GPS (metadata write-back parity anchor).
#[test]
fn quad_exif_writeback_preserved() {
    let c = cells();
    let src = probe_exif(&std::fs::read(repo_root().join(FRAME_PHOTO)).expect("read fixture"))
        .expect("probe fixture");
    for template in FRAME_TEMPLATES {
        let out = probe_exif(&c.pass1[template]).expect("probe render");
        for field in KEPT_FIELDS {
            let src_v = serde_json::to_value(&src)
                .expect("src json")
                .get(field)
                .cloned();
            let out_v = serde_json::to_value(&out)
                .expect("out json")
                .get(field)
                .cloned();
            assert_eq!(
                src_v, out_v,
                "{template}: EXIF field {field} not preserved by the render"
            );
        }
        let json = serde_json::to_value(&out).expect("out json");
        assert!(
            json["gps_lat"].is_null() && json["gps_lon"].is_null(),
            "{template}: render must not invent GPS (keep_gps defaults false)"
        );
    }
}

/// Requirement ④: text-layout geometry (`boxes`) is identical across
/// processes — the layer boxes other ends mirror through `Engine.layer_boxes`
/// cannot drift.
#[test]
fn quad_text_layout_boxes_stable_across_processes() {
    let c = cells();
    for template in FRAME_TEMPLATES {
        let a = &c.boxes1[template];
        let b = &c.boxes2[template];
        assert_eq!(
            a, b,
            "{template}: boxes geometry differs between two CLI processes"
        );
        // The info block must produce real line boxes (the quad set's reason
        // to exist): every frame cell has at least one text line box.
        assert!(
            a.contains("info-block") || a.contains("lines") || a.contains("text"),
            "{template}: boxes output carries no text-line geometry: {a}"
        );
    }
}
