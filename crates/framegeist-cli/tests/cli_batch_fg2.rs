//! FG-② CLI batch tests.
//!
//! ① a 5-photo batch cold-starts `FontBook`/`Shaper` exactly once
//!    (counted by the framegeist-core test counters);
//! ② one broken photo in the middle of the directory neither aborts the
//!    batch nor affects the other photos' outputs (failure list names it);
//! ③ the single-render path is byte-identical to the frozen pre-change
//!    golden baseline and still builds its own fonts per render.

use std::collections::BTreeMap;
use std::io::Cursor;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use framegeist_cli::batch::run_batch;
use framegeist_core::{
    encode_jpeg_quality100, font_build_count, load_model_map, load_template, render,
    reset_font_build_count, reset_shaper_build_count, shaper_build_count, splice_exif_app1,
    OutputFormat, RenderOptions, Sampling,
};
use sha2::{Digest, Sha256};

/// The three tests share one process; the build counters are process-global,
/// so every counter-observing test serialises on this lock.
static COUNTER_LOCK: Mutex<()> = Mutex::new(());

fn counter_lock() -> MutexGuard<'static, ()> {
    COUNTER_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("repo root")
}

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

/// Fresh, unique temp directory so repeated runs never hit "skip existing".
fn temp_dir(tag: &str) -> PathBuf {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis();
    let dir = std::env::temp_dir().join(format!("fg2-{tag}-{}-{millis}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("mkdir temp");
    dir
}

fn load_fixture_template(id: &str) -> framegeist_core::Template {
    let path = fixture_dir().join(format!("{id}.json"));
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("missing template {id}: {e}"));
    load_template(&bytes).unwrap_or_else(|e| panic!("template {id} invalid: {e}"))
}

/// Options mirroring `build_opts` for the CLI batch/render commands
/// (jpeg, full sampling, repo assets dir; model-map.json is absent in the
/// repo so `load_model_map` resolves to None — same as `golden.rs`).
fn cli_opts() -> RenderOptions {
    let assets_dir = repo_root().join("templates/assets");
    RenderOptions {
        format: OutputFormat::Jpeg,
        sampling: Sampling::Full,
        assets_dir: Some(assets_dir.clone()),
        model_map: load_model_map(&assets_dir).expect("model map"),
        ..RenderOptions::default()
    }
}

// Deterministic fixture helpers below are copied verbatim from
// `golden.rs` so the baseline hash comparison is apples-to-apples.

fn gradient(width: u32, height: u32) -> image::RgbaImage {
    let mut img = image::RgbaImage::new(width, height);
    for (x, y, px) in img.enumerate_pixels_mut() {
        let r = ((x * 255) / width.max(1)) as u8;
        let g = ((y * 255) / height.max(1)) as u8;
        let b = ((x + y) % 256) as u8;
        *px = image::Rgba([r, g, b, 255]);
    }
    img
}

fn ascii(s: &str) -> exif::Value {
    exif::Value::Ascii(vec![s.as_bytes().to_vec()])
}

fn rational(num: u32, den: u32) -> exif::Value {
    exif::Value::Rational(vec![exif::Rational { num, denom: den }])
}

fn short(v: u16) -> exif::Value {
    exif::Value::Short(vec![v])
}

fn exif_tiff(full: bool) -> Vec<u8> {
    let tuples: Vec<(exif::Tag, exif::In, exif::Value)> = if full {
        vec![
            (exif::Tag::Make, exif::In::PRIMARY, ascii("Sony")),
            (exif::Tag::Model, exif::In::PRIMARY, ascii("ILCE-7CM2")),
            (
                exif::Tag::LensModel,
                exif::In::PRIMARY,
                ascii("FE 35mm F1.4 GM"),
            ),
            (exif::Tag::FNumber, exif::In::PRIMARY, rational(28, 10)),
            (exif::Tag::ExposureTime, exif::In::PRIMARY, rational(1, 125)),
            (
                exif::Tag::PhotographicSensitivity,
                exif::In::PRIMARY,
                short(200),
            ),
            (exif::Tag::FocalLength, exif::In::PRIMARY, rational(35, 1)),
            (exif::Tag::Orientation, exif::In::PRIMARY, short(1)),
            (
                exif::Tag::DateTimeOriginal,
                exif::In::PRIMARY,
                ascii("2026:09:09 08:30:00"),
            ),
        ]
    } else {
        vec![
            (exif::Tag::Make, exif::In::PRIMARY, ascii("Fujifilm")),
            (exif::Tag::Model, exif::In::PRIMARY, ascii("X100VI")),
            (
                exif::Tag::PhotographicSensitivity,
                exif::In::PRIMARY,
                short(125),
            ),
        ]
    };
    let fields: Vec<exif::Field> = tuples
        .into_iter()
        .map(|(tag, ifd_num, value)| exif::Field {
            tag,
            ifd_num,
            value,
        })
        .collect();
    let mut writer = exif::experimental::Writer::new();
    for field in &fields {
        writer.push_field(field);
    }
    let mut buf = Cursor::new(Vec::new());
    writer.write(&mut buf, false).expect("exif writer");
    buf.into_inner()
}

fn build_photo(variant: &str, shape: (u32, u32)) -> Vec<u8> {
    let img = gradient(shape.0, shape.1);
    match variant {
        "png" => {
            let mut out = Vec::new();
            image::DynamicImage::ImageRgba8(img)
                .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
                .expect("png encode");
            out
        }
        v => {
            let mut jpeg = encode_jpeg_quality100(&img).expect("jpeg encode");
            match v {
                "jpeg-full-exif" => splice_exif_app1(&mut jpeg, &exif_tiff(true)).expect("splice"),
                "jpeg-partial-exif" => {
                    splice_exif_app1(&mut jpeg, &exif_tiff(false)).expect("splice")
                }
                _ => {}
            }
            jpeg
        }
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

// ---------------------------------------------------------------- ① counter

#[test]
fn batch_of_five_builds_fonts_exactly_once() {
    let _guard = counter_lock();
    reset_font_build_count();
    reset_shaper_build_count();

    let input = temp_dir("batch5-in");
    let output = temp_dir("batch5-out");
    for i in 0..5u32 {
        std::fs::write(
            input.join(format!("photo_{i}.png")),
            build_photo("png", (96, 64)),
        )
        .expect("write photo");
    }

    let tpl = load_fixture_template("classic-white-bottom-param");
    let outcome = run_batch(&input, &output, &tpl, &cli_opts()).expect("batch runs");

    assert_eq!(outcome.total, 5, "all five photos discovered");
    assert_eq!(outcome.rendered, 5, "all five photos rendered");
    assert_eq!(outcome.skipped, 0);
    assert_eq!(outcome.failed, 0, "no failures: {:?}", outcome.failures);
    assert_eq!(
        font_build_count(),
        1,
        "a 5-photo batch must cold-start FontBook exactly once"
    );
    assert_eq!(
        shaper_build_count(),
        1,
        "a 5-photo batch must cold-start Shaper exactly once"
    );
    for i in 0..5u32 {
        assert!(
            output.join(format!("photo_{i}.jpg")).exists(),
            "photo_{i} output missing"
        );
    }

    let _ = std::fs::remove_dir_all(&input);
    let _ = std::fs::remove_dir_all(&output);
}

// ------------------------------------------------------- ② failure isolation

#[test]
fn batch_bad_image_does_not_abort_the_rest() {
    let _guard = counter_lock();

    let input = temp_dir("badimg-in");
    let output = temp_dir("badimg-out");
    // Sorted order puts the broken file in the middle of the batch.
    std::fs::write(input.join("a_ok.png"), build_photo("png", (96, 64))).expect("write a");
    std::fs::write(
        input.join("b_broken.png"),
        b"this is definitely not an image",
    )
    .expect("write b");
    std::fs::write(input.join("c_ok.png"), build_photo("png", (96, 80))).expect("write c");
    std::fs::write(input.join("d_ok.png"), build_photo("png", (96, 96))).expect("write d");

    let tpl = load_fixture_template("classic-white-bottom-param");
    let outcome = run_batch(&input, &output, &tpl, &cli_opts()).expect("batch runs");

    assert_eq!(outcome.total, 4);
    assert_eq!(outcome.rendered, 3, "the three good photos still render");
    assert_eq!(outcome.failed, 1);
    assert_eq!(outcome.failures.len(), 1, "exactly one failure listed");
    let f = &outcome.failures[0];
    assert!(
        f.file.contains("b_broken"),
        "failure must name the broken file, got {:?}",
        f.file
    );
    assert_eq!(f.stage, "render", "garbage bytes fail at the render stage");
    assert!(!f.reason.is_empty(), "the failure carries a human reason");

    assert!(output.join("a_ok.jpg").exists(), "a_ok output missing");
    assert!(output.join("c_ok.jpg").exists(), "c_ok output missing");
    assert!(output.join("d_ok.jpg").exists(), "d_ok output missing");
    assert!(
        !output.join("b_broken.jpg").exists(),
        "the broken photo must not produce an output"
    );

    let _ = std::fs::remove_dir_all(&input);
    let _ = std::fs::remove_dir_all(&output);
}

// --------------------------------------------- ③ single-render byte parity

fn read_baseline(key: &str) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/baselines.json");
    let raw = std::fs::read_to_string(&path).expect("read baselines.json");
    let map: BTreeMap<String, String> = serde_json::from_str(&raw).expect("parse baselines.json");
    map.get(key)
        .unwrap_or_else(|| panic!("baseline {key} missing"))
        .clone()
}

#[test]
fn single_render_path_bytes_unchanged() {
    let _guard = counter_lock();

    // (a) Byte parity with the frozen pre-change golden baseline: the photo,
    //     template and options match `golden.rs` exactly (plus the absent
    //     model-map.json, so identical to the CLI single-render path).
    let photo = build_photo("jpeg-full-exif", (1600, 1200));
    let tpl = load_fixture_template("classic-white-bottom-param");
    let out = render(&photo, &tpl, &cli_opts()).expect("single render");
    let key = "jpeg-full-exif_landscape@classic-white-bottom-param";
    assert_eq!(
        sha256_hex(&out),
        read_baseline(key),
        "single-render bytes must equal the frozen pre-change baseline ({key})"
    );

    // (b) The single path keeps its per-render font cold start (behaviour
    //     unchanged by the batch hoist): exactly one FontBook + one Shaper,
    //     and the bytes stay deterministic.
    reset_font_build_count();
    reset_shaper_build_count();
    let out2 = render(&photo, &tpl, &cli_opts()).expect("single render again");
    assert_eq!(
        sha256_hex(&out2),
        sha256_hex(&out),
        "single render must stay deterministic"
    );
    assert_eq!(
        font_build_count(),
        1,
        "single render builds its own FontBook"
    );
    assert_eq!(
        shaper_build_count(),
        1,
        "single render builds its own Shaper"
    );
}
