//! v1.6.0: read-only `zones` geometry emitted alongside editor boxes.
//!
//! Zones describe the displayed frame in integer pixels: the photo rectangle
//! plus the whitespace bands created by `canvas.mode: "extend"`. They are a
//! pure output channel (the renderer never consumes them).

use framegeist_core::boxes::layer_boxes_frame_json;
use framegeist_core::{
    encode_jpeg_quality100, load_template_from_str, render, render_rgba, RenderOptions, Template,
    TemplateOverrides,
};
use image::{Rgba, RgbaImage};
use serde_json::Value;

type Zone = (String, String, u32, u32, u32, u32);

const FOUR_SIDES: (f64, f64, f64, f64) = (0.1, 0.2, 0.3, 0.4); // top/right/bottom/left
const NO_PADDING: (f64, f64, f64, f64) = (0.0, 0.0, 0.0, 0.0);

fn photo(w: u32, h: u32) -> Vec<u8> {
    let mut img = RgbaImage::new(w, h);
    for (x, y, px) in img.enumerate_pixels_mut() {
        *px = Rgba([(x % 256) as u8, (y % 256) as u8, 128, 255]);
    }
    encode_jpeg_quality100(&img).expect("jpeg")
}

fn template(id: &str, mode: &str, padding: (f64, f64, f64, f64)) -> Template {
    let (top, right, bottom, left) = padding;
    let json = format!(
        r##"{{
          "meta": {{"id":"{id}","name":"Zones Test","version":"1.0.0","minEngineVersion":"0.1.0","author":"FrameGeist","license":"CC0-1.0","category":"minimal"}},
          "canvas": {{"mode":"{mode}","padding":{{"top":{top},"right":{right},"bottom":{bottom},"left":{left}}},"background":{{"type":"solid","color":"#FBF8F1"}}}},
          "layers": []
        }}"##
    );
    load_template_from_str(&json).expect("template loads")
}

fn opts() -> RenderOptions {
    RenderOptions::default()
}

fn opts_aspect(name: &str) -> RenderOptions {
    RenderOptions {
        overrides: Some(
            TemplateOverrides::from_json(&format!(r#"{{"aspect":"{name}"}}"#))
                .expect("overrides valid"),
        ),
        ..RenderOptions::default()
    }
}

fn zones(json: &str) -> Vec<Zone> {
    let v: Value = serde_json::from_str(json).expect("boxes JSON");
    v["zones"]
        .as_array()
        .expect("zones array")
        .iter()
        .map(|z| {
            let text = |k: &str| {
                z[k].as_str()
                    .unwrap_or_else(|| panic!("zone.{k} must be a string"))
                    .to_string()
            };
            let num = |k: &str| {
                u32::try_from(
                    z[k].as_u64()
                        .unwrap_or_else(|| panic!("zone.{k} must be an unsigned integer")),
                )
                .unwrap_or_else(|_| panic!("zone.{k} must fit in u32"))
            };
            (
                text("id"),
                text("kind"),
                num("x"),
                num("y"),
                num("w"),
                num("h"),
            )
        })
        .collect()
}

fn zone(id: &str, kind: &str, x: u32, y: u32, w: u32, h: u32) -> Zone {
    (id.into(), kind.into(), x, y, w, h)
}

#[test]
fn extend_emits_photo_and_four_padding_bands() {
    let tpl = template("zones-extend-four", "extend", FOUR_SIDES);
    let json = layer_boxes_frame_json(&photo(100, 100), &tpl, &opts()).expect("boxes");

    let v: Value = serde_json::from_str(&json).expect("boxes JSON");
    assert_eq!(v["frame"], serde_json::json!([160, 140]));
    assert!(v["boxes"].is_array(), "legacy boxes field stays intact");
    assert_eq!(
        zones(&json),
        vec![
            zone("photo", "photo", 40, 10, 100, 100),
            zone("whitespace-top", "whitespace", 0, 0, 160, 10),
            zone("whitespace-left", "whitespace", 0, 10, 40, 100),
            zone("whitespace-right", "whitespace", 140, 10, 20, 100),
            zone("whitespace-bottom", "whitespace", 0, 110, 160, 30),
        ]
    );
}

#[test]
fn extend_single_side_emits_only_that_band() {
    let tpl = template("zones-extend-left", "extend", (0.0, 0.0, 0.0, 0.25));
    let json = layer_boxes_frame_json(&photo(100, 100), &tpl, &opts()).expect("boxes");

    let v: Value = serde_json::from_str(&json).expect("boxes JSON");
    assert_eq!(v["frame"], serde_json::json!([125, 100]));
    assert_eq!(
        zones(&json),
        vec![
            zone("photo", "photo", 25, 0, 100, 100),
            zone("whitespace-left", "whitespace", 0, 0, 25, 100),
        ]
    );
}

#[test]
fn overlay_and_cover_have_no_whitespace() {
    for mode in ["overlay", "cover"] {
        let tpl = template(&format!("zones-{mode}"), mode, FOUR_SIDES);
        let json = layer_boxes_frame_json(&photo(100, 80), &tpl, &opts()).expect("boxes");
        let v: Value = serde_json::from_str(&json).expect("boxes JSON");
        assert_eq!(v["frame"], serde_json::json!([100, 80]), "{mode}");
        assert_eq!(
            zones(&json),
            vec![zone("photo", "photo", 0, 0, 100, 80)],
            "{mode}"
        );
    }

    // The single photo zone always covers the (aspect-expanded) frame.
    let tpl = template("zones-overlay-aspect", "overlay", NO_PADDING);
    let json = layer_boxes_frame_json(&photo(100, 80), &tpl, &opts_aspect("1:1")).expect("boxes");
    let v: Value = serde_json::from_str(&json).expect("boxes JSON");
    assert_eq!(v["frame"], serde_json::json!([100, 100]));
    assert_eq!(zones(&json), vec![zone("photo", "photo", 0, 0, 100, 100)]);
}

#[test]
fn aspect_expansion_is_centered_on_the_photo() {
    let tpl = template("zones-aspect", "extend", NO_PADDING);
    let p = photo(100, 100);

    // 16:9 grows the 100x100 base to 178x100; the renderer centers it, so the
    // photo starts at x=39 and both side bands are 39 px wide.
    let landscape = layer_boxes_frame_json(&p, &tpl, &opts_aspect("16:9")).expect("boxes");
    let v: Value = serde_json::from_str(&landscape).expect("boxes JSON");
    assert_eq!(v["frame"], serde_json::json!([178, 100]));
    assert_eq!(
        zones(&landscape),
        vec![
            zone("photo", "photo", 39, 0, 100, 100),
            zone("whitespace-left", "whitespace", 0, 0, 39, 100),
            zone("whitespace-right", "whitespace", 139, 0, 39, 100),
        ]
    );

    // 9:16 grows the height to 178; the photo starts at y=39 and both top and
    // bottom bands are 39 px high.
    let portrait = layer_boxes_frame_json(&p, &tpl, &opts_aspect("9:16")).expect("boxes");
    let v: Value = serde_json::from_str(&portrait).expect("boxes JSON");
    assert_eq!(v["frame"], serde_json::json!([100, 178]));
    assert_eq!(
        zones(&portrait),
        vec![
            zone("photo", "photo", 0, 39, 100, 100),
            zone("whitespace-top", "whitespace", 0, 0, 100, 39),
            zone("whitespace-bottom", "whitespace", 0, 139, 100, 39),
        ]
    );

    // Padding is part of the centered base: 100x100 with left padding 10 is a
    // 110x100 base, so a 16:9 frame (178x100) offsets the photo to x=44.
    let padded = template("zones-aspect-padded", "extend", (0.0, 0.0, 0.0, 0.1));
    let landscape = layer_boxes_frame_json(&p, &padded, &opts_aspect("16:9")).expect("boxes");
    assert_eq!(
        zones(&landscape),
        vec![
            zone("photo", "photo", 44, 0, 100, 100),
            zone("whitespace-left", "whitespace", 0, 0, 44, 100),
            zone("whitespace-right", "whitespace", 144, 0, 34, 100),
        ]
    );
}

#[test]
fn zones_do_not_change_rendered_frame_bytes() {
    let tpl = template("zones-render", "extend", FOUR_SIDES);
    let p = photo(100, 100);
    let before = render(&p, &tpl, &opts()).expect("render before boxes");
    let before_px = render_rgba(&p, &tpl, &opts()).expect("rgba before boxes");

    let json = layer_boxes_frame_json(&p, &tpl, &opts()).expect("boxes");
    assert!(json.contains("\"zones\""));

    let after = render(&p, &tpl, &opts()).expect("render after boxes");
    let after_px = render_rgba(&p, &tpl, &opts()).expect("rgba after boxes");
    assert_eq!(before, after, "zones must not alter encoded frame bytes");
    assert_eq!(
        before_px.as_raw(),
        after_px.as_raw(),
        "zones must not alter rendered pixels"
    );
}
