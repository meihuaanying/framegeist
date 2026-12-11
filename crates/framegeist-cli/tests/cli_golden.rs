//! night8b P2 (cli-golden): golden frames rendered through the REAL
//! `framegeist` binary — `tests/golden.rs` covers the in-process core render,
//! this file covers the command-line path (binary spawn → batch → JPEG on
//! disk) for 2 built-in templates × EXIF Orientation 1-8 = 16 golden cells.
//!
//! Fixture: one asymmetric gradient photo (r ∝ x, g ∝ y, b = (x²/3 + 5y) —
//! no axis symmetric, so every orientation must produce distinct pixels),
//! encoded as JPEG q100, with a single-field EXIF APP1 holding only
//! `Orientation = 1..8` (same mechanism as core `orientation_tests`).
//! Templates: `classic-watermark-hairline-thin` + `minimal-corner-mono` —
//! both `extend` canvas with bottom-only padding, so orientations 5-8 must
//! swap the rendered canvas axes.
//!
//! What is asserted (one test per required guarantee):
//!   1. `cli_golden_orientation_5_7_actually_transform` — orientation 5/7
//!      really transpose/transverse: canvas geometry swaps axes, the
//!      photo-region crop matches the hand-derived EXIF transform of the
//!      orientation-1 crop (mean abs diff, JPEG-tolerant), and the transform
//!      itself differs from identity on >10% of pixels (CLI `PixelDiff`
//!      ratio semantics).
//!   2. `cli_golden_deterministic_repeat` — re-rendering the same photos
//!      with the same parameters through a second set of batch processes is
//!      byte-identical (sha256) for all 16 cells.
//!   3. `cli_golden_manifest_roundtrip_stable` — `tests/_cli_golden/
//!      manifest.json` stores only hashes (no image bytes): parses back,
//!      covers exactly the 16 expected keys, matches BOTH render passes, and
//!      re-serializes byte-identically (canonical pretty JSON + newline).
//!   4. `cli_golden_orientation_matrix_full_coverage` — the full 2×8 matrix:
//!      every cell renders a real JPEG matching the golden manifest, and a
//!      single missing cell fails the test; per template the 8 outputs are
//!      pairwise distinct (orientation tag cannot be swallowed).
//!
//! Regenerate the golden manifest with:
//!   FRAMEGEIST_UPDATE_CLI_GOLDEN=1 cargo test -p framegeist-cli --test cli_golden

use std::collections::{BTreeMap, BTreeSet};
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use framegeist_core::{encode_jpeg_quality100, splice_exif_app1};
use image::{GenericImageView, RgbaImage};
use sha2::{Digest, Sha256};

/// Two built-in templates from the repo `templates/` library: one classic
/// watermark and one minimal — cheap to render, deterministic (solid
/// background, no blur/gradient layers), bottom-only padding.
const TEMPLATES: [&str; 2] = ["classic-watermark-hairline-thin", "minimal-corner-mono"];

const ORIENTATIONS: [u16; 8] = [1, 2, 3, 4, 5, 6, 7, 8];

/// Landscape fixture size — small on purpose: this golden checks orientation
/// semantics and determinism, not resampling quality.
const PHOTO_W: u32 = 240;
const PHOTO_H: u32 = 180;

/// Requirement ①: the orientation-5/7 transform must differ from orientation
/// 1 on more than this fraction of RGB pixels (differing pixels / total,
/// same semantics as the CLI `PixelDiff` gate).
const DIFF_RATIO_MIN: f64 = 0.10;

/// Requirement ① tolerance for "the rendered crop equals the hand-derived
/// transform of the orientation-1 crop": mean absolute RGB delta per channel.
/// The fixture is double-JPEG-encoded (q100 fixture → render → q100 output),
/// so a small nonzero value is expected; structural mistakes blow it up.
const MEAN_ABS_DIFF_MAX: f64 = 4.0;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("repo root")
}

fn manifest_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/_cli_golden/manifest.json")
}

fn cell_key(template: &str, orientation: u16) -> String {
    format!("{template}@orientation_{orientation}")
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Asymmetric gradient fixture (see module docs).
fn gradient(width: u32, height: u32) -> RgbaImage {
    let mut img = RgbaImage::new(width, height);
    for (x, y, px) in img.enumerate_pixels_mut() {
        *px = image::Rgba([
            ((x * 255) / width.max(1)) as u8,
            ((y * 255) / height.max(1)) as u8,
            ((x * x / 3 + 5 * y) % 256) as u8,
            255,
        ]);
    }
    img
}

/// Single-field EXIF TIFF holding only `Orientation` (same shape as the core
/// `orientation_tests` fixture).
fn orientation_tiff(raw: u16) -> Vec<u8> {
    let field = exif::Field {
        tag: exif::Tag::Orientation,
        ifd_num: exif::In::PRIMARY,
        value: exif::Value::Short(vec![raw]),
    };
    let mut writer = exif::experimental::Writer::new();
    writer.push_field(&field);
    let mut buf = Cursor::new(Vec::new());
    writer.write(&mut buf, false).expect("write exif tiff");
    buf.into_inner()
}

fn photo_with_orientation(raw: u16) -> Vec<u8> {
    let mut jpeg = encode_jpeg_quality100(&gradient(PHOTO_W, PHOTO_H)).expect("jpeg encode");
    splice_exif_app1(&mut jpeg, &orientation_tiff(raw)).expect("splice exif app1");
    jpeg
}

/// Hand-derived EXIF table (row-major indices into a W×H source), cross-checked
/// against core `orientation_tests::TABLE` / `template_orientation_matrix.rs`.
/// Only the two transposed shapes 5/7 are needed here.
fn expected_transform(src: &RgbaImage, orientation: u16) -> RgbaImage {
    let (w, h) = src.dimensions();
    let (ow, oh) = if (5..=8).contains(&orientation) {
        (h, w)
    } else {
        (w, h)
    };
    let mut out = RgbaImage::new(ow, oh);
    for y in 0..oh {
        for x in 0..ow {
            let px = match orientation {
                5 => src.get_pixel(y, x),                 // transpose
                7 => src.get_pixel(w - 1 - y, h - 1 - x), // transverse
                _ => unreachable!("only 5/7 handled"),
            };
            out.put_pixel(x, y, *px);
        }
    }
    out
}

/// Fraction of RGB pixels that differ between two same-size images.
fn diff_ratio(a: &RgbaImage, b: &RgbaImage) -> f64 {
    assert_eq!(
        a.dimensions(),
        b.dimensions(),
        "diff_ratio needs equal dims"
    );
    let total = (a.width() * a.height()) as f64;
    let mut diff = 0u64;
    for (pa, pb) in a.pixels().zip(b.pixels()) {
        if pa.0[..3] != pb.0[..3] {
            diff += 1;
        }
    }
    diff as f64 / total.max(1.0)
}

/// Mean absolute RGB delta per channel between two same-size images.
fn mean_abs_diff(a: &RgbaImage, b: &RgbaImage) -> f64 {
    assert_eq!(
        a.dimensions(),
        b.dimensions(),
        "mean_abs_diff needs equal dims"
    );
    let n = (a.width() * a.height()) as f64;
    let mut sum = 0u64;
    for (pa, pb) in a.pixels().zip(b.pixels()) {
        for c in 0..3 {
            sum += (i64::from(pa.0[c]) - i64::from(pb.0[c])).unsigned_abs();
        }
    }
    sum as f64 / (n * 3.0)
}

/// Crop the photo region from an extend-canvas render. Both golden templates
/// pad only at the bottom, so the photo starts at (0, 0) and spans the full
/// canvas width; landscape renders are PHOTO_W×PHOTO_H, portrait (5-8) are
/// PHOTO_H×PHOTO_W.
fn photo_crop(img: &RgbaImage) -> RgbaImage {
    let (cw, ch) = img.dimensions();
    let (pw, ph) = if cw == PHOTO_W {
        (PHOTO_W, PHOTO_H)
    } else {
        (PHOTO_H, PHOTO_W)
    };
    assert!(
        cw == pw && ch >= ph,
        "canvas {cw}x{ch} does not contain a {pw}x{ph} photo region"
    );
    img.view(0, 0, pw, ph).to_image()
}

fn run_cli_batch(in_dir: &Path, template: &str, out_dir: &Path) {
    let args = vec![
        "batch".to_string(),
        in_dir.display().to_string(),
        "--template".to_string(),
        template.to_string(),
        "--output".to_string(),
        out_dir.display().to_string(),
        "--format".to_string(),
        "jpeg".to_string(),
    ];
    let out = Command::new(env!("CARGO_BIN_EXE_framegeist"))
        .current_dir(repo_root())
        .args(&args)
        .output()
        .expect("spawn framegeist binary (cargo builds it for integration tests)");
    assert!(
        out.status.success(),
        "framegeist batch failed for template {template} (in={}, out={}):\nstdout: {}\nstderr: {}",
        in_dir.display(),
        out_dir.display(),
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    );
}

/// Unique per-process temp workspace (no cleanup here — tests never delete
/// files; repeated runs get a fresh dir via pid + subsecond nanos).
fn unique_workspace() -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("fg-cli-golden-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp workspace");
    dir
}

/// One full pass: for both templates, batch-render the 8 orientation photos
/// through the real binary and read every output back from disk.
fn render_pass(ws: &Path, in_dir: &Path, tag: &str) -> BTreeMap<String, Vec<u8>> {
    let mut pass = BTreeMap::new();
    for template in TEMPLATES {
        let out_dir = ws.join(tag).join(template);
        run_cli_batch(in_dir, template, &out_dir);
        for ori in ORIENTATIONS {
            let out_path = out_dir.join(format!("ori{ori}.jpg"));
            let bytes = std::fs::read(&out_path).unwrap_or_else(|e| {
                panic!(
                    "[{tag}] missing output {} ({template} orientation {ori}): {e}",
                    out_path.display()
                )
            });
            assert_eq!(
                &bytes[0..2],
                &[0xFF, 0xD8],
                "[{tag}] {template} orientation {ori}: output is not a JPEG"
            );
            pass.insert(cell_key(template, ori), bytes);
        }
    }
    pass
}

struct Matrix {
    /// pass 1 cells with full output bytes (pixel assertions read these).
    pass1: BTreeMap<String, Vec<u8>>,
    /// sha256 of pass 1 outputs.
    hashes1: BTreeMap<String, String>,
    /// sha256 of pass 2 outputs (fresh batch processes, fresh output dirs).
    hashes2: BTreeMap<String, String>,
}

fn write_manifest(hashes: &BTreeMap<String, String>) {
    let path = manifest_path();
    std::fs::create_dir_all(path.parent().unwrap()).expect("mkdir manifest dir");
    let json = serde_json::to_string_pretty(hashes).expect("serialize manifest");
    std::fs::write(&path, json + "\n").expect("write manifest");
    println!("cli golden manifest updated: {}", path.display());
}

fn read_manifest() -> BTreeMap<String, String> {
    let path = manifest_path();
    let raw = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "cli golden manifest missing at {} ({e}); regenerate with \
             FRAMEGEIST_UPDATE_CLI_GOLDEN=1 cargo test -p framegeist-cli --test cli_golden",
            path.display()
        )
    });
    serde_json::from_str(&raw).expect("parse cli golden manifest JSON")
}

/// The expensive shared fixture: built at most once per test process, so the
/// four assertions share four total batch invocations (2 templates × 2 passes).
static MATRIX: OnceLock<Matrix> = OnceLock::new();

fn matrix() -> &'static Matrix {
    MATRIX.get_or_init(|| {
        let ws = unique_workspace();
        let in_dir = ws.join("photos");
        std::fs::create_dir_all(&in_dir).expect("create photo dir");
        for ori in ORIENTATIONS {
            std::fs::write(
                in_dir.join(format!("ori{ori}.jpg")),
                photo_with_orientation(ori),
            )
            .expect("write photo fixture");
        }
        let pass1 = render_pass(&ws, &in_dir, "pass1");
        let pass2 = render_pass(&ws, &in_dir, "pass2");
        let hashes1: BTreeMap<String, String> = pass1
            .iter()
            .map(|(k, v)| (k.clone(), sha256_hex(v)))
            .collect();
        let hashes2: BTreeMap<String, String> = pass2
            .iter()
            .map(|(k, v)| (k.clone(), sha256_hex(v)))
            .collect();
        if std::env::var("FRAMEGEIST_UPDATE_CLI_GOLDEN").as_deref() == Ok("1") {
            write_manifest(&hashes1);
        }
        Matrix {
            pass1,
            hashes1,
            hashes2,
        }
    })
}

/// Requirement ①: orientation 5/7 really mirror/transpose relative to
/// orientation 1, with a pixel diff far above the threshold.
#[test]
fn cli_golden_orientation_5_7_actually_transform() {
    let m = matrix();
    for template in TEMPLATES {
        let ori1_full = image::load_from_memory(&m.pass1[&cell_key(template, 1)])
            .expect("decode orientation-1 render")
            .to_rgba8();
        let c1 = photo_crop(&ori1_full);
        for ori in [5u16, 7] {
            let img = image::load_from_memory(&m.pass1[&cell_key(template, ori)])
                .unwrap_or_else(|e| panic!("{template} orientation {ori}: decode failed: {e}"))
                .to_rgba8();
            let (w1, h1) = c1.dimensions();
            let (w, h) = img.dimensions();
            // Geometry: 5-8 transpose the photo, so the canvas width must be
            // the photo height — a plain rotation-swallow cannot produce this.
            assert_eq!(
                w, PHOTO_H,
                "{template} orientation {ori}: canvas width {w} must equal photo height \
                 {PHOTO_H} (transposed axes)"
            );
            assert_ne!(
                (w, h),
                (w1, h1),
                "{template} orientation {ori}: canvas axes must differ from orientation 1"
            );
            // Pixel diff vs orientation 1, measured on the same-size square
            // region (top-left 180×180 — pure photo content in both renders,
            // no resampling involved). The transposed photo content differs
            // from the untransposed one on most of the gradient.
            let square1 = image::imageops::crop_imm(&ori1_full, 0, 0, PHOTO_H, PHOTO_H).to_image();
            let squareo = image::imageops::crop_imm(&img, 0, 0, PHOTO_H, PHOTO_H).to_image();
            let ratio = diff_ratio(&square1, &squareo);
            assert!(
                ratio > DIFF_RATIO_MIN,
                "{template} orientation {ori}: pixel diff vs orientation 1 is only {ratio:.4} \
                 (threshold {DIFF_RATIO_MIN}) — mirror/transpose did not happen"
            );
            // And the CLI render actually performed the exact EXIF transform.
            let expected = expected_transform(&c1, ori);
            let crop = photo_crop(&img);
            let mad = mean_abs_diff(&crop, &expected);
            assert!(
                mad <= MEAN_ABS_DIFF_MAX,
                "{template} orientation {ori}: rendered photo region mean abs diff {mad:.3} \
                 exceeds {MEAN_ABS_DIFF_MAX} vs the hand-derived EXIF transform — wrong or \
                 missing mirror/transpose"
            );
            println!(
                "{template} orientation {ori}: canvas {w}x{h}, diff-ratio vs 1 {ratio:.4}, \
                 mean-abs-diff vs expected {mad:.3}"
            );
        }
        // 5 and 7 are different transforms — must not collide.
        assert_ne!(
            m.hashes1[&cell_key(template, 5)],
            m.hashes1[&cell_key(template, 7)],
            "{template}: orientation 5 and 7 rendered identically"
        );
    }
}

/// Requirement ②: identical parameters re-rendered byte-identically.
#[test]
fn cli_golden_deterministic_repeat() {
    let m = matrix();
    assert_eq!(m.hashes1.len(), TEMPLATES.len() * ORIENTATIONS.len());
    for key in m.hashes1.keys() {
        let h1 = &m.hashes1[key];
        let h2 = m
            .hashes2
            .get(key)
            .unwrap_or_else(|| panic!("pass 2 missing {key}"));
        assert_eq!(h1, h2, "re-render of {key} is not byte-identical");
        println!("{key}: deterministic (sha256 {h1})");
    }
}

/// Requirement ③: manifest reads/writes back and the hashes are stable.
#[test]
fn cli_golden_manifest_roundtrip_stable() {
    let m = matrix();
    let path = manifest_path();
    let raw = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "manifest missing at {} ({e}); regenerate with FRAMEGEIST_UPDATE_CLI_GOLDEN=1 \
             cargo test -p framegeist-cli --test cli_golden",
            path.display()
        )
    });
    let parsed: BTreeMap<String, String> = serde_json::from_str(&raw).expect("manifest JSON parse");

    let mut expected = BTreeSet::new();
    for template in TEMPLATES {
        for ori in ORIENTATIONS {
            expected.insert(cell_key(template, ori));
        }
    }
    assert_eq!(
        parsed.len(),
        expected.len(),
        "manifest must hold exactly the 16 matrix cells (hashes only, no image data)"
    );
    for key in &expected {
        let v = parsed
            .get(key)
            .unwrap_or_else(|| panic!("manifest missing cell {key}"));
        assert_eq!(v.len(), 64, "{key}: hash must be 64-char sha256 hex");
        assert!(v.chars().all(|c| c.is_ascii_hexdigit()), "{key}: not hex");
        assert_eq!(v, &m.hashes1[key], "{key}: manifest hash != pass 1 render");
        assert_eq!(
            v, &m.hashes2[key],
            "{key}: manifest hash != pass 2 render (hash not stable)"
        );
    }
    for key in parsed.keys() {
        assert!(expected.contains(key), "manifest has stale key {key}");
    }
    // Canonical roundtrip: pretty-JSON re-serialization is byte-identical.
    let rewritten = serde_json::to_string_pretty(&parsed).expect("re-serialize") + "\n";
    assert_eq!(
        rewritten, raw,
        "manifest is not canonical pretty JSON — read/write roundtrip unstable"
    );
    println!("manifest OK: {} cells at {}", parsed.len(), path.display());
}

/// Requirement ④: full orientation 1-8 coverage — one missing cell fails.
#[test]
fn cli_golden_orientation_matrix_full_coverage() {
    let m = matrix();
    let manifest = read_manifest();
    for template in TEMPLATES {
        let mut seen = BTreeSet::new();
        for ori in ORIENTATIONS {
            let key = cell_key(template, ori);
            let bytes = m
                .pass1
                .get(&key)
                .unwrap_or_else(|| panic!("cell {key} missing — orientation {ori} not covered"));
            assert_eq!(&bytes[0..2], &[0xFF, 0xD8], "{key}: output is not a JPEG");
            let stored = manifest
                .get(&key)
                .unwrap_or_else(|| panic!("manifest missing {key} — golden cell not recorded"));
            assert_eq!(
                stored, &m.hashes1[&key],
                "{key}: golden regression mismatch"
            );
            assert_eq!(
                stored, &m.hashes2[&key],
                "{key}: re-render deviates from golden"
            );
            assert!(
                seen.insert(m.hashes1[&key].clone()),
                "{key}: duplicate output — orientation tag swallowed"
            );
            println!("cell {key}: PASS (sha256 {})", m.hashes1[&key]);
        }
    }
    println!(
        "full matrix OK: {} cells ({} templates × {} orientations)",
        TEMPLATES.len() * ORIENTATIONS.len(),
        TEMPLATES.len(),
        ORIENTATIONS.len()
    );
}
