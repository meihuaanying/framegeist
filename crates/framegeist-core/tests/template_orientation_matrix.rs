//! night8b P2 (template-matrix): template × EXIF-Orientation × aspect matrix.
//!
//! Layer 1 — `orientation_table_ground_truth`: re-derives the engine's
//! orientation table from hand-written pixel formulas (independent of
//! `image::metadata::Orientation`) and pins it against the same 3×2
//! six-pixel table the libtest `orientation_tests` module hand-derived from
//! the EXIF spec, plus a 2×2 quadrant layout table. Any drift in either
//! representation fails here first, so the layers below can trust both.
//!
//! Layer 2 — `matrix_*` (one per template category): every built-in template
//! × 8 EXIF orientations × 2 aspect ratios (landscape 120×90, portrait
//! 90×120), rendered small through the blessed preview path
//! (`RenderOptions::max_edge = Some(240)`). Asserts, per combo:
//!   • render succeeds (no panic on any orientation),
//!   • canvas dimensions are EXACTLY the geometry contract: Overlay/Cover
//!     canvas == oriented photo dims, Extend canvas == oriented dims +
//!     rounded padding fractions (recomputed from the template JSON), so
//!     orientation 5-8 must swap the canvas axes,
//!   • the photo is actually drawn (canvas not uniform),
//!   • the output genuinely differs across orientations (mean abs pixel
//!     diff > 0.5) — catches "orientation tag swallowed" regressions.
//!
//! Layer 3 — `composite_matches_manual_orientation_*`: deep pixel case. For
//! 6 representative templates × 8 orientations × both aspects, the engine's
//! composite of an orientation-tagged photo must be byte-identical to the
//! composite of the SAME pixels pre-oriented by the layer-1 formula table
//! (via the public `render_rgba_with_image` path with the same probed
//! `ExifInfo`). This is the exact "direction correct in the composed output"
//! assertion: any post-decode re-orientation, wrong quadrant placement or
//! axis swap shows up as a pixel mismatch.
//!
//! Layer 4 — `text_confined_to_<side>_*`: text-position case. Two renders of
//! the same template from photos that are pixel-identical and differ ONLY in
//! EXIF DateTimeOriginal (same year+month, different day, so calendar grids
//! stay put). Every differing pixel must lie inside the band the template's
//! `infoBlock.side` declares (and the declared-opposite region must be
//! byte-identical), proving the caption really renders in its declared
//! region — not mirrored with the photo, not stuck in a corner.

use std::io::Cursor;
use std::path::PathBuf;

use framegeist_core::template::CanvasMode;
use framegeist_core::{
    load_template, probe_exif, render_rgba, render_rgba_with_image, splice_png_exif, Category,
    RenderOptions, Template,
};
use image::RgbaImage;

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

const LANDSCAPE: (u32, u32) = (120, 90);
const PORTRAIT: (u32, u32) = (90, 120);

/// Quadrant colors: A=NW, B=NE, C=SW, D=SE.
const QUAD: [[u8; 4]; 4] = [
    [255, 0, 0, 255],   // A red
    [0, 255, 0, 255],   // B green
    [0, 0, 255, 255],   // C blue
    [255, 255, 0, 255], // D yellow
];

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("repo root")
}

fn all_templates() -> Vec<Template> {
    let dir = repo_root().join("templates");
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir).expect("templates dir") {
        let path = entry.expect("entry").path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let bytes = std::fs::read(&path).expect("read template");
        out.push(
            load_template(&bytes)
                .unwrap_or_else(|e| panic!("template {} failed to load: {e}", path.display())),
        );
    }
    out.sort_by(|a, b| a.meta.id.cmp(&b.meta.id));
    out
}

fn template_by_id(id: &str) -> Template {
    all_templates()
        .into_iter()
        .find(|t| t.meta.id == id)
        .unwrap_or_else(|| panic!("template {id} not found"))
}

/// Blessed preview path: tiny canvas, real fonts/assets.
fn matrix_opts() -> RenderOptions {
    RenderOptions {
        assets_dir: Some(repo_root().join("templates/assets")),
        max_edge: Some(240),
        ..RenderOptions::default()
    }
}

fn quadrant_photo(w: u32, h: u32) -> RgbaImage {
    let (hw, hh) = (w / 2, h / 2);
    let mut img = RgbaImage::new(w, h);
    for y in 0..h {
        for x in 0..w {
            let c = match (x >= hw, y >= hh) {
                (false, false) => QUAD[0],
                (true, false) => QUAD[1],
                (false, true) => QUAD[2],
                (true, true) => QUAD[3],
            };
            img.put_pixel(x, y, image::Rgba(c));
        }
    }
    img
}

// ---------------------------------------------------------------------------
// orientation tables (layer 1)
// ---------------------------------------------------------------------------

/// 3×2 six-pixel fixture, row-major (same as libtest `orientation_tests`):
/// A B C / D E F.
const COLORS: [[u8; 3]; 6] = [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
    [255, 255, 0],
    [255, 0, 255],
    [0, 255, 255],
];

/// Hand-derived from the EXIF spec, cross-checked against FrameLoom
/// exif/orientation.rs and image 0.25 (copied from
/// `orientation_tests::TABLE` semantics): (ori, out_w, out_h, cells).
const TABLE: [(u16, u32, u32, &[usize]); 8] = [
    (1, 3, 2, &[0, 1, 2, 3, 4, 5]), // A B C / D E F  (identity)
    (2, 3, 2, &[2, 1, 0, 5, 4, 3]), // C B A / F E D  (mirror horizontal)
    (3, 3, 2, &[5, 4, 3, 2, 1, 0]), // F E D / C B A  (rotate 180)
    (4, 3, 2, &[3, 4, 5, 0, 1, 2]), // D E F / A B C  (mirror vertical)
    (5, 2, 3, &[0, 3, 1, 4, 2, 5]), // A D / B E / C F  (transpose)
    (6, 2, 3, &[3, 0, 4, 1, 5, 2]), // D A / E B / F C  (rotate 90 CW)
    (7, 2, 3, &[5, 2, 4, 1, 3, 0]), // F C / E B / D A  (transverse)
    (8, 2, 3, &[2, 5, 1, 4, 0, 3]), // C F / B E / A D  (rotate 270 CW)
];

/// Direct pixel formulas (x = col, y = row; in dims W×H; out dims W×H for
/// 1-4 and H×W for 5-8). Independent of `image::metadata::Orientation`.
fn oriented_pixelwise(img: &RgbaImage, ori: u16) -> RgbaImage {
    let (w, h) = img.dimensions();
    let (ow, oh) = oriented_dims(w, h, ori);
    let mut out = RgbaImage::new(ow, oh);
    for y in 0..oh {
        for x in 0..ow {
            let px = match ori {
                1 => img.get_pixel(x, y),
                2 => img.get_pixel(w - 1 - x, y),
                3 => img.get_pixel(w - 1 - x, h - 1 - y),
                4 => img.get_pixel(x, h - 1 - y),
                5 => img.get_pixel(y, x),                 // transpose
                6 => img.get_pixel(y, h - 1 - x),         // rotate 90 CW
                7 => img.get_pixel(w - 1 - y, h - 1 - x), // transverse
                8 => img.get_pixel(w - 1 - y, x),         // rotate 270 CW
                _ => unreachable!("orientation {ori}"),
            };
            out.put_pixel(x, y, *px);
        }
    }
    out
}

fn oriented_dims(w: u32, h: u32, ori: u16) -> (u32, u32) {
    if (5..=8).contains(&ori) {
        (h, w)
    } else {
        (w, h)
    }
}

/// Expected quadrant layout per orientation on the 2×2 quadrant fixture:
/// `[NW, NE, SW, SE]` as indices into `QUAD`.
const QUAD_LAYOUT: [[usize; 4]; 8] = [
    [0, 1, 2, 3], // 1: A B / C D
    [1, 0, 3, 2], // 2: B A / D C
    [3, 2, 1, 0], // 3: D C / B A
    [2, 3, 0, 1], // 4: C D / A B
    [0, 2, 1, 3], // 5: A C / B D (transpose)
    [2, 0, 3, 1], // 6: C A / D B (rot90)
    [3, 1, 2, 0], // 7: D B / C A (transverse)
    [1, 3, 0, 2], // 8: B D / A C (rot270)
];

fn quadrant_expected(ori: u16, w: u32, h: u32) -> RgbaImage {
    let (ow, oh) = oriented_dims(w, h, ori);
    let (hw, hh) = (ow / 2, oh / 2);
    let layout = &QUAD_LAYOUT[(ori - 1) as usize];
    let mut img = RgbaImage::new(ow, oh);
    for y in 0..oh {
        for x in 0..ow {
            let q = match (x >= hw, y >= hh) {
                (false, false) => layout[0],
                (true, false) => layout[1],
                (false, true) => layout[2],
                (true, true) => layout[3],
            };
            img.put_pixel(x, y, image::Rgba(QUAD[q]));
        }
    }
    img
}

#[test]
fn orientation_table_ground_truth() {
    // 3×2 fixture: direct formulas must reproduce the hand-derived TABLE.
    let mut src = RgbaImage::new(3, 2);
    for (i, c) in COLORS.iter().enumerate() {
        src.put_pixel(
            (i % 3) as u32,
            (i / 3) as u32,
            image::Rgba([c[0], c[1], c[2], 255]),
        );
    }
    for (ori, w, h, cells) in TABLE {
        let out = oriented_pixelwise(&src, ori);
        assert_eq!(out.dimensions(), (w, h), "ori {ori} dims");
        for (i, cell) in cells.iter().enumerate() {
            let got = out.get_pixel((i % w as usize) as u32, (i / w as usize) as u32);
            let c = COLORS[*cell];
            assert_eq!(
                got.0,
                [c[0], c[1], c[2], 255],
                "ori {ori} cell ({},{})",
                i % w as usize,
                i / w as usize
            );
        }
        // 2×2 quadrant layout table must agree with the pixel formulas.
        let quad = quadrant_photo(120, 90);
        let via_formula = oriented_pixelwise(&quad, ori);
        let via_layout = quadrant_expected(ori, 120, 90);
        assert_eq!(
            via_formula.dimensions(),
            via_layout.dimensions(),
            "ori {ori} quadrant dims"
        );
        for (p, q) in via_formula.pixels().zip(via_layout.pixels()) {
            assert_eq!(p, q, "ori {ori} quadrant pixel mismatch");
        }
    }
}

// ---------------------------------------------------------------------------
// exif fixture plumbing
// ---------------------------------------------------------------------------

fn orientation_tiff(ori: u16) -> Vec<u8> {
    let field = exif::Field {
        tag: exif::Tag::Orientation,
        ifd_num: exif::In::PRIMARY,
        value: exif::Value::Short(vec![ori]),
    };
    let mut writer = exif::experimental::Writer::new();
    writer.push_field(&field);
    let mut buf = Cursor::new(Vec::new());
    writer.write(&mut buf, false).expect("write exif tiff");
    buf.into_inner()
}

fn png_photo(img: &RgbaImage, ori: u16) -> Vec<u8> {
    let mut buf = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(img.clone())
        .write_to(&mut buf, image::ImageFormat::Png)
        .expect("encode png");
    let mut png = buf.into_inner();
    splice_png_exif(&mut png, &orientation_tiff(ori)).expect("splice orientation");
    png
}

/// Which EXIF field varies between the two photos of a text-position case.
/// Templates render different subsets of EXIF, so the pair must vary a
/// field the template actually prints (first iteration learned this the
/// hard way: a day-only pair yields zero diff on year-only captions).
#[derive(Debug, Clone, Copy)]
enum DatePair {
    /// Same year+month, different day — safe for calendar-grid templates.
    Day,
    /// Different year — for captions that print only the year.
    Year,
    /// Different FNumber (full lens field set present) — for captions that
    /// print camera/params but no date at all.
    Params,
}

impl DatePair {
    /// Exactly ONE field varies between the two photos (duplicate tags in
    /// the TIFF would let the fixed value overwrite the varying one — the
    /// first fixture iteration shipped exactly that bug and rendered 0-diff
    /// pairs). Params pairs must also supply the full lens field set: the
    /// `fmt('{model} · {focal}MM · F{aperture}…')` caption style renders
    /// empty when params are missing.
    fn build(&self, which: u8) -> Vec<exif::Field> {
        let (tag, value) = match self {
            DatePair::Day => (
                exif::Tag::DateTimeOriginal,
                ascii(if which == 0 {
                    "2024:01:15 10:30:00"
                } else {
                    "2024:01:28 18:45:00"
                }),
            ),
            DatePair::Year => (
                exif::Tag::DateTimeOriginal,
                ascii(if which == 0 {
                    "2024:01:15 10:30:00"
                } else {
                    "2025:01:15 10:30:00"
                }),
            ),
            DatePair::Params => (
                exif::Tag::FNumber,
                exif::Value::Rational(vec![exif::Rational {
                    num: if which == 0 { 14 } else { 28 },
                    denom: 10,
                }]),
            ),
        };
        let mut fields = vec![
            exif::Field {
                tag: exif::Tag::Orientation,
                ifd_num: exif::In::PRIMARY,
                value: exif::Value::Short(vec![1]),
            },
            exif::Field {
                tag: exif::Tag::Make,
                ifd_num: exif::In::PRIMARY,
                value: ascii("MatrixCam"),
            },
            exif::Field {
                tag,
                ifd_num: exif::In::PRIMARY,
                value,
            },
        ];
        if matches!(self, DatePair::Params) {
            fields.extend([
                exif::Field {
                    tag: exif::Tag::Model,
                    ifd_num: exif::In::PRIMARY,
                    value: ascii("MX-1"),
                },
                exif::Field {
                    tag: exif::Tag::FocalLength,
                    ifd_num: exif::In::PRIMARY,
                    value: exif::Value::Rational(vec![exif::Rational { num: 23, denom: 1 }]),
                },
                exif::Field {
                    tag: exif::Tag::ExposureTime,
                    ifd_num: exif::In::PRIMARY,
                    value: exif::Value::Rational(vec![exif::Rational { num: 1, denom: 500 }]),
                },
                exif::Field {
                    tag: exif::Tag::PhotographicSensitivity,
                    ifd_num: exif::In::PRIMARY,
                    value: exif::Value::Short(vec![400]),
                },
                exif::Field {
                    tag: exif::Tag::DateTimeOriginal,
                    ifd_num: exif::In::PRIMARY,
                    value: ascii("2024:01:15 10:30:00"),
                },
            ]);
        }
        fields
    }
}

fn ascii(s: &str) -> exif::Value {
    exif::Value::Ascii(vec![s.as_bytes().to_vec()])
}

/// Two photos with identical pixels; only the chosen EXIF field differs.
fn png_photo_pair(img: &RgbaImage, pair: DatePair) -> (Vec<u8>, Vec<u8>) {
    let build = |which: u8| {
        let fields = pair.build(which);
        let mut writer = exif::experimental::Writer::new();
        for f in &fields {
            writer.push_field(f);
        }
        let mut tiff = Cursor::new(Vec::new());
        writer.write(&mut tiff, false).expect("write exif tiff");
        let mut buf = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img.clone())
            .write_to(&mut buf, image::ImageFormat::Png)
            .expect("encode png");
        let mut png = buf.into_inner();
        splice_png_exif(&mut png, &tiff.into_inner()).expect("splice exif");
        png
    };
    (build(0), build(1))
}

// ---------------------------------------------------------------------------
// pixel helpers
// ---------------------------------------------------------------------------

fn is_uniform(img: &RgbaImage) -> bool {
    let first = img.get_pixel(0, 0);
    img.pixels().all(|p| p == first)
}

fn mean_abs_diff(a: &RgbaImage, b: &RgbaImage) -> f64 {
    assert_eq!(a.dimensions(), b.dimensions(), "diff on mismatched dims");
    let mut total: u64 = 0;
    for (pa, pb) in a.pixels().zip(b.pixels()) {
        for ch in 0..3 {
            total += (pa.0[ch] as i32 - pb.0[ch] as i32).unsigned_abs() as u64;
        }
    }
    total as f64 / (a.width() as f64 * a.height() as f64 * 3.0)
}

fn first_mismatch(a: &RgbaImage, b: &RgbaImage) -> Option<(u32, u32, [u8; 4], [u8; 4])> {
    for (x, y, pa) in a.enumerate_pixels() {
        let pb = b.get_pixel(x, y);
        if pa != pb {
            return Some((x, y, pa.0, pb.0));
        }
    }
    None
}

/// Exact canvas dims contract from compute_geometry (no overrides):
/// Extend = oriented photo dims + rounded padding fractions; Overlay/Cover
/// = oriented photo dims.
fn expected_canvas_dims(tpl: &Template, ow: u32, oh: u32) -> (u32, u32) {
    match tpl.canvas.mode {
        CanvasMode::Extend => {
            let p = &tpl.canvas.padding;
            let pad = |v: f64, base: u32| (v.clamp(0.0, 1.0) * base as f64).round() as u32;
            (
                ow + pad(p.left, ow) + pad(p.right, ow),
                oh + pad(p.top, oh) + pad(p.bottom, oh),
            )
        }
        CanvasMode::Overlay | CanvasMode::Cover => (ow, oh),
    }
}

// ---------------------------------------------------------------------------
// layer 2: full matrix, one test per category (segmentable)
// ---------------------------------------------------------------------------

fn matrix_category(cat: Category, label: &str) {
    let opts = matrix_opts();
    let library = all_templates();
    let tpls: Vec<&Template> = library.iter().filter(|t| t.meta.category == cat).collect();
    assert!(
        !tpls.is_empty(),
        "category {label} has no templates — library drift"
    );
    for &tpl in &tpls {
        let id = &tpl.meta.id;
        for (pw, ph) in [LANDSCAPE, PORTRAIT] {
            let tag = if pw > ph { "landscape" } else { "portrait" };
            let base = quadrant_photo(pw, ph);
            let mut ref_landscape: Option<RgbaImage> = None;
            let mut ref_portrait: Option<RgbaImage> = None;
            for ori in 1u16..=8 {
                let photo = png_photo(&base, ori);
                let out = render_rgba(&photo, tpl, &opts).unwrap_or_else(|e| {
                    panic!("[{label}/{id}] ori {ori} {tag}: render failed: {e}")
                });
                let (ow, oh) = oriented_dims(pw, ph, ori);
                let (ew, eh) = expected_canvas_dims(tpl, ow, oh);
                assert_eq!(
                    out.dimensions(),
                    (ew, eh),
                    "[{label}/{id}] ori {ori} {tag}: canvas dims wrong (expected {ew}x{eh}) — orientation/crop geometry drift"
                );
                assert!(
                    !is_uniform(&out),
                    "[{label}/{id}] ori {ori} {tag}: canvas uniform — photo never drawn"
                );
                let same_dims_ref = if (5..=8).contains(&ori) {
                    ref_portrait.as_ref()
                } else {
                    ref_landscape.as_ref()
                };
                match same_dims_ref {
                    Some(r) => {
                        let d = mean_abs_diff(&out, r);
                        assert!(
                            d >= 0.5,
                            "[{label}/{id}] ori {ori} {tag}: output identical to ori-{ref_ori} (mean diff {d:.3}) — orientation not applied",
                            ref_ori = if (5..=8).contains(&ori) { 5 } else { 1 }
                        );
                    }
                    None => {
                        if (5..=8).contains(&ori) {
                            ref_portrait = Some(out);
                        } else {
                            ref_landscape = Some(out);
                        }
                    }
                }
            }
        }
    }
}

macro_rules! matrix_tests {
    ($($fn_name:ident => ($cat:expr, $label:expr)),+ $(,)?) => {
        $(
            #[test]
            fn $fn_name() {
                matrix_category($cat, $label);
            }
        )+
    };
}

matrix_tests! {
    matrix_white_border => (Category::WhiteBorder, "white-border"),
    matrix_camera => (Category::Camera, "camera"),
    matrix_phone => (Category::Phone, "phone"),
    matrix_drone => (Category::Drone, "drone"),
    matrix_fuji => (Category::Fuji, "fuji"),
    matrix_film => (Category::Film, "film"),
    matrix_colorwalk => (Category::Colorwalk, "colorwalk"),
    matrix_colorful => (Category::Colorful, "colorful"),
    matrix_classic_watermark => (Category::ClassicWatermark, "classic-watermark"),
    matrix_portfolio => (Category::Portfolio, "portfolio"),
    matrix_black_frame => (Category::BlackFrame, "black-frame"),
    matrix_sports => (Category::Sports, "sports"),
    matrix_calendar => (Category::Calendar, "calendar"),
    matrix_magazine => (Category::Magazine, "magazine"),
    matrix_minimal => (Category::Minimal, "minimal"),
    matrix_borderless => (Category::Borderless, "borderless"),
    matrix_master => (Category::Master, "master"),
    matrix_personal => (Category::Personal, "personal"),
    matrix_polaroid => (Category::Polaroid, "polaroid"),
    matrix_festival => (Category::Festival, "festival"),
    matrix_effect => (Category::Effect, "effect"),
    matrix_colorcard => (Category::Colorcard, "colorcard"),
    matrix_blur_bg => (Category::BlurBg, "blur-bg"),
    matrix_ticket => (Category::Ticket, "ticket"),
    matrix_game => (Category::Game, "game"),
}

/// No template may use a category outside the matrix above (legacy variants
/// included) — otherwise the matrix silently skips templates.
#[test]
fn matrix_covers_every_category_in_library() {
    let known: [Category; 25] = [
        Category::WhiteBorder,
        Category::Camera,
        Category::Phone,
        Category::Drone,
        Category::Fuji,
        Category::Film,
        Category::Colorwalk,
        Category::Colorful,
        Category::ClassicWatermark,
        Category::Portfolio,
        Category::BlackFrame,
        Category::Sports,
        Category::Calendar,
        Category::Magazine,
        Category::Minimal,
        Category::Borderless,
        Category::Master,
        Category::Personal,
        Category::Polaroid,
        Category::Festival,
        Category::Effect,
        Category::Colorcard,
        Category::BlurBg,
        Category::Ticket,
        Category::Game,
    ];
    let templates = all_templates();
    assert!(
        templates.len() >= 100,
        "library shrunk: {}",
        templates.len()
    );
    for t in &templates {
        assert!(
            known.contains(&t.meta.category),
            "template {} uses category {:?} not covered by the matrix",
            t.meta.id,
            t.meta.category
        );
    }
}

// ---------------------------------------------------------------------------
// layer 3: composite-equality deep pixel cases
// ---------------------------------------------------------------------------

fn assert_composite_matches_manual_orientation(tpl_id: &str) {
    let tpl = template_by_id(tpl_id);
    let opts = matrix_opts();
    for (pw, ph) in [LANDSCAPE, PORTRAIT] {
        let tag = if pw > ph { "landscape" } else { "portrait" };
        let base = quadrant_photo(pw, ph);
        for ori in 1u16..=8 {
            let photo = png_photo(&base, ori);
            let info = probe_exif(&photo)
                .unwrap_or_else(|e| panic!("[{tpl_id}] ori {ori} {tag}: probe failed: {e}"));
            assert_eq!(
                info.orientation,
                Some(ori),
                "[{tpl_id}] ori {ori}: probe lost the tag"
            );
            let via_engine = render_rgba(&photo, &tpl, &opts)
                .unwrap_or_else(|e| panic!("[{tpl_id}] ori {ori} {tag}: render failed: {e}"));
            let manual = oriented_pixelwise(&base, ori);
            let via_manual =
                render_rgba_with_image(&manual, &tpl, &info, &opts).unwrap_or_else(|e| {
                    panic!("[{tpl_id}] ori {ori} {tag}: render(manual) failed: {e}")
                });
            assert_eq!(
                via_engine.dimensions(),
                via_manual.dimensions(),
                "[{tpl_id}] ori {ori} {tag}: composite dims diverge"
            );
            if let Some((x, y, pe, pm)) = first_mismatch(&via_engine, &via_manual) {
                panic!(
                    "[{tpl_id}] ori {ori} {tag}: composite not byte-identical to manual-orientation render at ({x},{y}): engine {:?} vs manual {:?}",
                    pe, pm
                );
            }
        }
    }
}

#[test]
fn composite_matches_manual_orientation_minimal_copyright() {
    assert_composite_matches_manual_orientation("minimal-copyright");
}
#[test]
fn composite_matches_manual_orientation_white_border_editorial() {
    assert_composite_matches_manual_orientation("white-border-editorial-01");
}
#[test]
fn composite_matches_manual_orientation_black_frame_gold_line() {
    assert_composite_matches_manual_orientation("black-frame-gold-line-01");
}
#[test]
fn composite_matches_manual_orientation_borderless_one_liner() {
    assert_composite_matches_manual_orientation("borderless-one-liner-01");
}
#[test]
fn composite_matches_manual_orientation_polaroid_classic_script() {
    assert_composite_matches_manual_orientation("polaroid-classic-script-03");
}
#[test]
fn composite_matches_manual_orientation_film_sprocket() {
    assert_composite_matches_manual_orientation("film-sprocket-01");
}

// ---------------------------------------------------------------------------
// layer 4: text-position pixel cases
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
enum Band {
    Bottom,
    Right,
    Left,
}

/// Text cases render at 2× the matrix photo so caption digits are well
/// above the sub-pixel font floor (at 120×90 the day "15"→"28" difference
/// collapses to ~5 px of antialiasing noise).
fn text_opts() -> RenderOptions {
    RenderOptions {
        assets_dir: Some(repo_root().join("templates/assets")),
        max_edge: Some(480),
        ..RenderOptions::default()
    }
}

fn assert_text_confined(tpl_id: &str, band: Band, pair: DatePair) {
    let tpl = template_by_id(tpl_id);
    let opts = text_opts();
    let base = quadrant_photo(320, 240);
    let (photo_a, photo_b) = png_photo_pair(&base, pair);
    let a = render_rgba(&photo_a, &tpl, &opts)
        .unwrap_or_else(|e| panic!("[{tpl_id}] text render A failed: {e}"));
    let b = render_rgba(&photo_b, &tpl, &opts)
        .unwrap_or_else(|e| panic!("[{tpl_id}] text render B failed: {e}"));
    assert_eq!(a.dimensions(), b.dimensions(), "[{tpl_id}] dims diverge");
    let (w, h) = a.dimensions();
    let mut diffs = Vec::new();
    for (x, y, pa) in a.enumerate_pixels() {
        if *pa != *b.get_pixel(x, y) {
            diffs.push((x, y));
        }
    }
    assert!(
        diffs.len() >= 20,
        "[{tpl_id}] only {} pixels differ between the two EXIF dates — datetime-driven text missing",
        diffs.len()
    );
    let (inside, strict_edge) = match band {
        Band::Bottom => {
            let edge = (h as f64 * 0.35).ceil() as u32;
            (diffs.iter().all(|&(_, y)| y >= edge), edge)
        }
        Band::Right => {
            let edge = (w as f64 * 0.45).floor() as u32;
            (diffs.iter().all(|&(x, _)| x >= edge), edge)
        }
        Band::Left => {
            let edge = (w as f64 * 0.55).ceil() as u32;
            (diffs.iter().all(|&(x, _)| x < edge), edge)
        }
    };
    assert!(
        inside,
        "[{tpl_id}] datetime text bleeds outside its declared {:?} band (edge {strict_edge}); sample offenders: {:?}",
        band,
        &diffs[..diffs.len().min(8)]
    );
}

#[test]
fn text_confined_to_bottom_minimal_copyright() {
    assert_text_confined("minimal-copyright", Band::Bottom, DatePair::Year);
}
#[test]
fn text_confined_to_bottom_borderless_one_liner() {
    assert_text_confined("borderless-one-liner-01", Band::Bottom, DatePair::Params);
}
#[test]
fn text_confined_to_bottom_classic_watermark_single_row() {
    assert_text_confined(
        "classic-watermark-single-row",
        Band::Bottom,
        DatePair::Params,
    );
}
#[test]
fn text_confined_to_bottom_polaroid_classic_script() {
    assert_text_confined("polaroid-classic-script-03", Band::Bottom, DatePair::Day);
}
#[test]
fn text_confined_to_right_portfolio_vertical_scroll() {
    assert_text_confined("portfolio-vertical-scroll-01", Band::Right, DatePair::Day);
}
#[test]
fn text_confined_to_right_calendar_rail_date() {
    assert_text_confined("calendar-rail-date-01", Band::Right, DatePair::Day);
}
#[test]
fn text_confined_to_left_festival_dragon_boat() {
    assert_text_confined("festival-dragon-boat-01", Band::Left, DatePair::Day);
}
