use std::path::PathBuf;

use framegeist_core::{load_template, Category, Template};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("repo root")
}
fn all_templates() -> Vec<(String, PathBuf, Template)> {
    let dir = repo_root().join("templates");
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir).expect("templates dir") {
        let path = entry.expect("entry").path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let bytes = std::fs::read(&path).expect("read template");
        let tpl = load_template(&bytes)
            .unwrap_or_else(|e| panic!("template {} failed to load: {e}", path.display()));
        out.push((tpl.meta.id.clone(), path, tpl));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

#[test]
fn library_meets_c4_quota() {
    let templates = all_templates();
    assert!(
        templates.len() >= 60,
        "built-in library must hold >= 60 templates, found {}",
        templates.len()
    );
    let mut by_category = std::collections::BTreeMap::new();
    for (_, _, tpl) in &templates {
        *by_category.entry(tpl.meta.category).or_insert(0usize) += 1;
    }
    let categories = [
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
    for cat in categories {
        let count = by_category.get(&cat).copied().unwrap_or(0);
        assert!(
            count >= 4,
            "category {cat} holds {count} templates, needs >= 4"
        );
    }
}

#[test]
fn unique_ids_and_valid_versions() {
    let templates = all_templates();
    let mut seen = std::collections::HashSet::new();
    for (id, path, tpl) in &templates {
        assert!(seen.insert(id.clone()), "duplicate template id {id}");
        let semver_ok = |s: &str| {
            s.split('.')
                .filter(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
                .count()
                == 3
        };
        assert!(
            semver_ok(&tpl.meta.version),
            "bad version in {}",
            path.display()
        );
        assert!(
            semver_ok(&tpl.meta.min_engine_version),
            "bad minEngineVersion in {}",
            path.display()
        );
    }
}

/// night8b P2 (template-matrix): the old single
/// `every_template_renders_via_engine` rendered all ~204 templates in one
/// test (measured 1115s on the night8 run, docs/testing.md). One failing
/// template near the end of the list meant zero citable coverage for the
/// rest, and no runner could finish it inside a bounded window. It is now
/// split into 8 deterministic index-range segments over the same sorted
/// `all_templates()` list; together they cover the identical set with the
/// identical per-template body. Run one segment at a time:
/// `cargo test -p framegeist-cli --test templates_all_valid --offline
/// every_template_renders_via_engine_s1` (…_s2 …_s8).
const ENGINE_SEGMENTS: usize = 8;

fn segment_bounds(seg: usize, total: usize) -> (usize, usize) {
    assert!((1..=ENGINE_SEGMENTS).contains(&seg), "segment out of range");
    let per = total / ENGINE_SEGMENTS;
    let rem = total % ENGINE_SEGMENTS;
    let start = (seg - 1) * per + (seg - 1).min(rem);
    let len = per + if seg <= rem { 1 } else { 0 };
    (start, start + len)
}

fn render_engine_segment(seg: usize) {
    let templates = all_templates();
    let (start, end) = segment_bounds(seg, templates.len());
    // Render each template against an in-memory synthetic photo (test-photos
    // are derived artifacts, so nothing on disk is assumed here).
    let mut img = image::RgbaImage::new(1600, 1200);
    for (x, y, px) in img.enumerate_pixels_mut() {
        *px = image::Rgba([
            ((x * 255) / 1600) as u8,
            ((y * 255) / 1200) as u8,
            (((x + y) * 3) % 256) as u8,
            255,
        ]);
    }
    let photo = framegeist_core::encode_jpeg_quality100(&img).expect("synthetic photo");
    let opts = framegeist_core::RenderOptions {
        assets_dir: Some(repo_root().join("templates/assets")),
        ..framegeist_core::RenderOptions::default()
    };
    // night9 P1 (template-bucket-speedup): the 8-segment split already exists,
    // so the remaining work is observability. Each segment emits one coverage
    // line (rendered / total, first..last id, wall time) plus its slowest
    // templates, so a `--nocapture` run doubles as a citable
    // count-reconciliation ledger (8 disjoint id ranges summing to the
    // library total) and the long pole is named by template id instead of
    // just "one segment failed".
    let wall = std::time::Instant::now();
    let mut timings: Vec<(std::time::Duration, &str)> = Vec::new();
    for (id, _, tpl) in &templates[start..end] {
        let t = std::time::Instant::now();
        let out = framegeist_core::render(&photo, tpl, &opts)
            .unwrap_or_else(|e| panic!("render failed for {id}: {e}"));
        assert_eq!(&out[0..2], &[0xFF, 0xD8], "{id} produced non-JPEG");
        timings.push((t.elapsed(), id));
    }
    timings.sort_by_key(|(d, _)| std::cmp::Reverse(*d));
    timings.truncate(3);
    let slow: Vec<String> = timings
        .iter()
        .map(|(d, id)| format!("{id} {:.2?}", d))
        .collect();
    println!(
        "engine-segment s{seg} covered {} of {} templates [{} .. {}] in {:.2?}; slowest: {}",
        end - start,
        templates.len(),
        templates[start].0,
        templates[end - 1].0,
        wall.elapsed(),
        slow.join(", ")
    );
}

/// The 8 segments must partition `all_templates()` exactly once — guards
/// against off-by-one drift if the segment count is ever retuned.
#[test]
fn engine_segments_partition_the_library() {
    let templates = all_templates();
    let total = templates.len();
    let mut covered = 0usize;
    let mut prev_end = 0usize;
    for seg in 1..=ENGINE_SEGMENTS {
        let (start, end) = segment_bounds(seg, total);
        assert_eq!(start, prev_end, "segment {seg} leaves a gap at {start}");
        assert!(end > start, "segment {seg} is empty");
        covered += end - start;
        prev_end = end;
    }
    assert_eq!(covered, total, "segments cover {covered} of {total}");
    assert!(
        total >= ENGINE_SEGMENTS,
        "library smaller than segment count"
    );
}

#[test]
fn every_template_renders_via_engine_s1() {
    render_engine_segment(1);
}
#[test]
fn every_template_renders_via_engine_s2() {
    render_engine_segment(2);
}
#[test]
fn every_template_renders_via_engine_s3() {
    render_engine_segment(3);
}
#[test]
fn every_template_renders_via_engine_s4() {
    render_engine_segment(4);
}
#[test]
fn every_template_renders_via_engine_s5() {
    render_engine_segment(5);
}
#[test]
fn every_template_renders_via_engine_s6() {
    render_engine_segment(6);
}
#[test]
fn every_template_renders_via_engine_s7() {
    render_engine_segment(7);
}
#[test]
fn every_template_renders_via_engine_s8() {
    render_engine_segment(8);
}
