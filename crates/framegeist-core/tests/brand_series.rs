//! Lens-series mapping must only emit slugs that ship a badge asset, and the
//! camera-series template's dynamic `@builtin/series/{exif.lens_series}`
//! layer must evaluate to a real file.

use std::path::{Path, PathBuf};

use framegeist_core::brand::lens_series;
use framegeist_core::exif::ExifInfo;
use framegeist_core::{eval_asset_path, load_template_from_str};

fn assets_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../templates/assets")
}

/// Representative lens → series badge. Keep in sync with brand.rs tests.
const SERIES: &[(&str, &str)] = &[
    ("FE 35mm F1.4 GM", "sony-gm"),
    ("FE 70-200mm F4 G OSS", "sony-g"),
    ("RF24-70mm F2.8 L IS USM", "canon-l"),
    ("EF 70-200mm f/2.8L IS II USM", "canon-l"),
    ("NIKKOR Z 24-70mm f/2.8 S", "nikon-s"),
    ("SIGMA 35mm F1.4 DG HSM | Art", "sigma-art"),
    ("35mm F1.4 DG DN", "sigma-dgdn"),
    ("XF23mmF1.4 R LM WR", "fujifilm-xf"),
    ("XCD 45mm F3.5", "hasselblad-xcd"),
    ("APO-Summicron-SL 35mm F2 ASPH", "leica-apo"),
    ("Batis 40mm F2 CF", "zeiss-batis"),
    ("SP 35mm F1.4 Di USD", "tamron-sp"),
];

#[test]
fn every_emitted_series_slug_has_a_shipped_asset() {
    let dir = assets_dir().join("series");
    for (lens, slug) in SERIES {
        assert_eq!(lens_series(Some(lens)).as_deref(), Some(*slug), "{lens}");
        let file = dir.join(format!("{slug}.png"));
        assert!(
            file.is_file(),
            "{lens} maps to {slug} but {} is missing",
            file.display()
        );
        let light = dir.join(format!("{slug}-light.png"));
        assert!(
            light.is_file(),
            "{slug} is missing its light variant {}",
            light.display()
        );
    }
}

#[test]
fn camera_series_emblem_07_resolves_its_dynamic_series_layer() {
    let template_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../templates/camera-series-emblem-07.json");
    let json = std::fs::read_to_string(&template_path)
        .unwrap_or_else(|e| panic!("read {}: {e}", template_path.display()));
    let _tpl = load_template_from_str(&json).expect("camera-series-emblem-07 validates");

    let value: serde_json::Value = serde_json::from_str(&json).expect("template JSON");
    let asset = value["layers"]
        .as_array()
        .expect("layers array")
        .iter()
        .find_map(|layer| {
            layer
                .get("asset")
                .and_then(|a| a.as_str())
                .filter(|a| a.contains("exif.lens_series"))
        })
        .expect("camera-series-emblem-07 must keep its dynamic series layer");

    let series_dir = assets_dir().join("series");
    for (lens, slug) in SERIES {
        let series = lens_series(Some(lens)).expect("lens must map");
        let info = ExifInfo {
            lens_series: Some(series),
            ..ExifInfo::default()
        };
        let expected = format!("@builtin/series/{slug}");
        assert_eq!(
            eval_asset_path(asset, &info).as_deref(),
            Some(expected.as_str()),
            "{lens}"
        );
        assert!(
            series_dir.join(format!("{slug}.png")).is_file(),
            "{slug}.png must exist for {lens}"
        );
    }
}
