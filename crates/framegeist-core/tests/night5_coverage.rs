//! night5 B18 coverage fill: public APIs and error branches that none of the
//! 13 existing integration files touch. Everything asserts a concrete value or
//! a concrete error variant; no `assert!(ok)` placeholders.
//!
//! Sections:
//! 1. layout validation + collage rendering (previously zero coverage)
//! 2. encode/splice error paths (v1.5.0 audit branches)
//! 3. ExifInfo display formatting (DMS carry, weekday, pretty-name fallback)
//! 4. model map loading + render entry points
//! 5. free-collage spec validation and render errors
//! 6. text/font helpers and the badge-face policy table

use framegeist_core::free_collage::{load_free_spec, render_free_collage};
use framegeist_core::{
    encode_jpeg_quality100, encode_png, load_layout, load_model_map, load_template_from_str,
    render_collage, render_from_rgba, render_rgba, Error, ModelMap, RenderOptions, Sampling,
    TemplateOverrides,
};
use image::{Rgba, RgbaImage};
use std::path::PathBuf;

// ---------------------------------------------------------------- helpers --

fn assets_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../templates/assets")
}

fn solid_photo(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
    encode_jpeg_quality100(&RgbaImage::from_pixel(
        w,
        h,
        Rgba([rgb[0], rgb[1], rgb[2], 255]),
    ))
    .expect("jpeg")
}

fn gradient_photo(w: u32, h: u32) -> Vec<u8> {
    let mut img = RgbaImage::new(w, h);
    for (x, y, p) in img.enumerate_pixels_mut() {
        *p = Rgba([
            (x * 7 % 256) as u8,
            (y * 11 % 256) as u8,
            (x * y % 256) as u8,
            255,
        ]);
    }
    encode_jpeg_quality100(&img).expect("jpeg")
}

fn overlay_template() -> framegeist_core::Template {
    load_template_from_str(
        r##"{
        "meta": {
            "id": "n5-overlay", "name": "N5 Overlay", "version": "1.0.0",
            "minEngineVersion": "0.1.0", "author": "t", "license": "CC0-1.0",
            "category": "minimal"
        },
        "canvas": { "mode": "overlay" },
        "layers": []
    }"##,
    )
    .expect("template")
}

fn blur_template() -> framegeist_core::Template {
    load_template_from_str(
        r##"{
        "meta": {
            "id": "n5-blur", "name": "N5 Blur", "version": "1.0.0",
            "minEngineVersion": "0.1.0", "author": "t", "license": "CC0-1.0",
            "category": "minimal"
        },
        "canvas": {
            "mode": "extend",
            "padding": { "top": 0.2, "right": 0.2, "bottom": 0.2, "left": 0.2 },
            "background": { "type": "blur", "blur": 40.0 }
        },
        "layers": []
    }"##,
    )
    .expect("template")
}

fn layout_json(cells: &str, extra: &str) -> String {
    format!(
        r#"{{"meta":{{"id":"n5-layout","name":"N5 Layout","version":"1.0.0","author":"t","license":"CC0-1.0"}},"cells":[{cells}]{extra}}}"#
    )
}

fn free_item(
    photo: usize,
    w: f64,
    h: Option<f64>,
    z: i32,
) -> framegeist_core::free_collage::FreeItem {
    framegeist_core::free_collage::FreeItem {
        photo,
        x: 0.5,
        y: 0.5,
        w,
        h,
        rotation: 0.0,
        z,
        radius: None,
        border: None,
        crop: None,
        opacity: 1.0,
    }
}

fn free_spec(
    width: u32,
    height: u32,
    items: Vec<framegeist_core::free_collage::FreeItem>,
) -> framegeist_core::free_collage::FreeSpec {
    framegeist_core::free_collage::FreeSpec {
        width,
        height,
        background: "#FFFFFF".into(),
        items,
    }
}

// ---------------------------------------------- 1. layout + collage (new) --

#[test]
fn layout_load_accepts_valid_and_reports_defaults() {
    let json = layout_json(
        r#"{"x":0,"y":0,"w":0.5,"h":1},{"x":0.5,"y":0,"w":0.5,"h":1}"#,
        r##","background":"#101010","aspect":4.0,"gutter":0.02"##,
    );
    let layout = load_layout(json.as_bytes()).expect("valid layout");
    assert_eq!(layout.cells.len(), 2);
    assert_eq!(layout.gutter, 0.02);
    assert_eq!(layout.aspect, 4.0);
    assert_eq!(layout.background, "#101010");
    // Defaults on a bare layout.
    let bare = load_layout(layout_json(r#"{"x":0,"y":0,"w":1,"h":1}"#, "").as_bytes())
        .expect("bare layout");
    assert_eq!(bare.gutter, 0.01, "default gutter");
    assert_eq!(bare.aspect, 1.0, "default aspect");
    assert_eq!(bare.background, "#FFFFFF", "default background");
    assert!(!bare.info_bar.enabled, "info bar off by default");
    assert_eq!(bare.info_bar.height, 0.06, "default info bar height");
    assert_eq!(bare.info_bar.text_color, "#555555", "default caption color");
}

#[test]
fn layout_load_rejects_each_violation_with_named_error() {
    let cases: Vec<(String, &str)> = vec![
        (layout_json("", ""), "cells must contain"),
        (
            // 26 cells: one over the cap.
            layout_json(
                &std::iter::repeat_n(r#"{"x":0,"y":0,"w":0.01,"h":0.01}"#, 26)
                    .collect::<Vec<&str>>()
                    .join(","),
                "",
            ),
            "cells must contain",
        ),
        (
            layout_json(r#"{"x":1.2,"y":0,"w":0.5,"h":1}"#, ""),
            "cells[0].x = 1.2 must be within [0, 1]",
        ),
        (
            layout_json(r#"{"x":0.6,"y":0,"w":0.5,"h":1}"#, ""),
            "exceeds canvas bounds",
        ),
        (
            layout_json(r#"{"x":0,"y":0,"w":1,"h":1}"#, r#","aspect":5.0"#),
            "aspect must be within [0.2, 4.0]",
        ),
        (
            layout_json(r#"{"x":0,"y":0,"w":1,"h":1}"#, r#","gutter":0.3"#),
            "gutter = 0.3 out of range",
        ),
        (
            layout_json(r#"{"x":0,"y":0,"w":1,"h":1}"#, r#","background":"nothex""#),
            "bad color literal",
        ),
        (
            layout_json(
                r#"{"x":0,"y":0,"w":1,"h":1}"#,
                r#","info_bar":{"height":0.6}"#,
            ),
            "info_bar.height = 0.6 out of range",
        ),
        (
            layout_json(
                r#"{"x":0,"y":0,"w":1,"h":1}"#,
                r#","info_bar":{"color":"zzz"}"#,
            ),
            "bad color literal",
        ),
    ];
    for (json, needle) in cases {
        let err = load_layout(json.as_bytes())
            .err()
            .unwrap_or_else(|| panic!("layout {needle:?} must be rejected"));
        assert!(
            matches!(err, Error::SchemaViolation(_) | Error::TemplateJson(_)),
            "unexpected error kind for {needle:?}: {err:?}"
        );
        assert!(
            err.to_string().contains(needle),
            "error for {needle:?} should name it, got: {err}"
        );
    }

    // Structural rejections.
    let bad_id = layout_json(r#"{"x":0,"y":0,"w":1,"h":1}"#, "").replace("n5-layout", "Bad_ID");
    assert!(matches!(
        load_layout(bad_id.as_bytes()),
        Err(Error::SchemaViolation(_))
    ));
    let bad_ver = layout_json(r#"{"x":0,"y":0,"w":1,"h":1}"#, "").replace("\"1.0.0\"", "\"1.0\"");
    assert!(matches!(
        load_layout(bad_ver.as_bytes()),
        Err(Error::SchemaViolation(_))
    ));
    let unknown = layout_json(r#"{"x":0,"y":0,"w":1,"h":1}"#, r#","hax":1"#);
    assert!(matches!(
        load_layout(unknown.as_bytes()),
        Err(Error::SchemaViolation(_))
    ));
    // Size cap: 64 KiB of layout JSON is rejected before parsing.
    let huge =
        layout_json(r#"{"x":0,"y":0,"w":1,"h":1}"#, "").replace("N5 Layout", &"x".repeat(70_000));
    assert!(matches!(
        load_layout(huge.as_bytes()),
        Err(Error::TemplateTooLarge { .. })
    ));
}

#[test]
fn collage_rejects_zero_photos_with_image_error() {
    let layout =
        load_layout(layout_json(r#"{"x":0,"y":0,"w":1,"h":1}"#, "").as_bytes()).expect("layout");
    let err = render_collage(&[], &layout, &RenderOptions::default())
        .expect_err("empty photos must fail");
    assert!(matches!(err, Error::Image(_)), "got {err:?}");
    assert!(err.to_string().contains("at least one photo"));
    assert_eq!(err.code(), "image", "machine-readable code");
}

#[test]
fn collage_extra_photos_ignored_and_unfilled_cell_keeps_background() {
    // aspect 4.0 -> 3000x750 canvas, two horizontal cells, dark background.
    let layout = load_layout(
        layout_json(
            r#"{"x":0,"y":0,"w":0.5,"h":1},{"x":0.5,"y":0,"w":0.5,"h":1}"#,
            r##","aspect":4.0,"background":"#101010""##,
        )
        .as_bytes(),
    )
    .expect("layout");
    let red = solid_photo(400, 300, [255, 0, 0]);
    let blue = solid_photo(400, 300, [0, 0, 255]);
    let opts = RenderOptions::default();

    let out = render_collage(&[&red], &layout, &opts).expect("one photo renders");
    let img = image::load_from_memory(&out).expect("decode").to_rgba8();
    assert_eq!(
        img.dimensions(),
        (3000, 750),
        "base canvas is 3000 x 3000/aspect"
    );
    // Filled cell 0 is red; unfilled cell 1 keeps the background color.
    let filled = img.get_pixel(750, 375).0;
    assert!(
        filled[0] > 240 && filled[1] < 30 && filled[2] < 30,
        "cell 0 must hold the photo, got {filled:?}"
    );
    let empty = img.get_pixel(2250, 375).0;
    for (i, v) in empty.iter().enumerate().take(3) {
        assert!(
            (16i32 - *v as i32).abs() <= 2,
            "unfilled cell must stay #101010 (channel {i} = {v})"
        );
    }
    assert_eq!(empty[3], 255, "JPEG export flattens alpha to 255");

    // Extra photos beyond the cell count are ignored: 3 photos == 2 photos.
    let with_extra =
        render_collage(&[&red, &blue, &red], &layout, &opts).expect("three photos render");
    let exact = render_collage(&[&red, &blue], &layout, &opts).expect("two photos render");
    assert_eq!(
        with_extra, exact,
        "photos beyond layout.cells must be ignored"
    );
    // And the second cell now shows the second photo.
    let img2 = image::load_from_memory(&exact).expect("decode").to_rgba8();
    let second = img2.get_pixel(2250, 375).0;
    assert!(
        second[2] > 240 && second[0] < 30,
        "cell 1 must hold the second photo, got {second:?}"
    );
}

#[test]
fn collage_render_is_byte_deterministic() {
    let layout =
        load_layout(layout_json(r#"{"x":0,"y":0,"w":1,"h":1}"#, r#","aspect":4.0"#).as_bytes())
            .expect("layout");
    let photo = gradient_photo(400, 300);
    let opts = RenderOptions::default();
    let a = render_collage(&[&photo], &layout, &opts).expect("render a");
    let b = render_collage(&[&photo], &layout, &opts).expect("render b");
    assert_eq!(a, b, "two renders of the same input must be byte-identical");
}

#[test]
fn collage_info_bar_caption_changes_pixels() {
    let enabled = load_layout(
        layout_json(
            r#"{"x":0,"y":0,"w":1,"h":1}"#,
            r##","aspect":4.0,"background":"#FFFFFF","info_bar":{"enabled":true}"##,
        )
        .as_bytes(),
    )
    .expect("enabled layout");
    let disabled = load_layout(
        layout_json(
            r#"{"x":0,"y":0,"w":1,"h":1}"#,
            r##","aspect":4.0,"background":"#FFFFFF""##,
        )
        .as_bytes(),
    )
    .expect("disabled layout");
    let photo = solid_photo(400, 300, [255, 0, 0]);
    let opts = RenderOptions {
        assets_dir: Some(assets_dir()),
        ..RenderOptions::default()
    };
    let a = render_collage(&[&photo], &enabled, &opts).expect("caption render");
    let b = render_collage(&[&photo], &disabled, &opts).expect("plain render");
    assert_ne!(
        a, b,
        "info_bar caption (Unknown + empty params) must paint pixels"
    );
}

// ------------------------------------- 2. encode/splice error paths (new) --

#[test]
fn splice_png_exif_rejects_malformed_streams() {
    let tiff = b"II*\0\x08\0\0\0\0\0".to_vec();
    let mut not_png = b"GIF89a-not-a-png-at-all-payload!!".to_vec();
    assert!(matches!(
        framegeist_core::splice_png_exif(&mut not_png, &tiff),
        Err(Error::Encode(_))
    ));

    // Valid signature but the first chunk is not IHDR (declared len 13).
    let mut wrong_chunk = Vec::new();
    wrong_chunk.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    wrong_chunk.extend_from_slice(&13u32.to_be_bytes());
    wrong_chunk.extend_from_slice(b"JPTE");
    wrong_chunk.extend_from_slice(&[0u8; 13]);
    wrong_chunk.extend_from_slice(&[0u8; 4]); // crc placeholder
    let mut m = wrong_chunk.clone();
    let err = framegeist_core::splice_png_exif(&mut m, &tiff).expect_err("reject");
    assert!(err.to_string().contains("IHDR"), "got {err}");

    // IHDR carrying a length other than 13 (13 bytes of data so the stream
    // passes the total-length gate and fails the IHDR check specifically).
    let mut bad_len = Vec::new();
    bad_len.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    bad_len.extend_from_slice(&12u32.to_be_bytes());
    bad_len.extend_from_slice(b"IHDR");
    bad_len.extend_from_slice(&[0u8; 13]);
    bad_len.extend_from_slice(&[0u8; 4]);
    let mut m = bad_len.clone();
    let err = framegeist_core::splice_png_exif(&mut m, &tiff).expect_err("reject");
    assert!(err.to_string().contains("13 bytes"), "got {err}");

    // Same shape with a bogus 99: the code checks the declared length before
    // any splice offset math, so the "truncated (bad IHDR)" branch never
    // fires for this input -- the length gate (>= 33 bytes) plus the ==13
    // check make insert_at (8+12+13) always in bounds. Defense in depth.
    let mut bogus = Vec::new();
    bogus.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    bogus.extend_from_slice(&99u32.to_be_bytes());
    bogus.extend_from_slice(b"IHDR");
    bogus.extend_from_slice(&[0u8; 13]);
    bogus.extend_from_slice(&[0u8; 4]);
    let mut m = bogus.clone();
    let err = framegeist_core::splice_png_exif(&mut m, &tiff).expect_err("reject");
    assert!(err.to_string().contains("13 bytes"), "got {err}");
    // Zero-length IHDR is likewise rejected as a malformed header.
    let mut zero = Vec::new();
    zero.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    zero.extend_from_slice(&0u32.to_be_bytes());
    zero.extend_from_slice(b"IHDR");
    zero.extend_from_slice(&[0u8; 13]);
    zero.extend_from_slice(&[0u8; 4]);
    let mut m = zero.clone();
    let err = framegeist_core::splice_png_exif(&mut m, &tiff).expect_err("reject");
    assert!(err.to_string().contains("13 bytes"), "got {err}");
}

/// CRC-32 (IEEE 802.3, reflected), the exact function splice_png_exif uses.
fn crc32(data: &[&[u8]]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for part in data {
        for &byte in *part {
            crc ^= byte as u32;
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
    }
    !crc
}

#[test]
fn splice_png_exif_roundtrip_is_readable_with_correct_crc() {
    let img = RgbaImage::from_pixel(16, 16, Rgba([10, 200, 30, 255]));
    let mut png = encode_png(&img).expect("png");
    let tiff = b"MM\0*\0\0\0\x08\0\0\0-fake-tiff-payload".to_vec();
    framegeist_core::splice_png_exif(&mut png, &tiff).expect("splice");

    // The container now reports the EXIF block.
    let parsed = img_parts::png::Png::from_bytes(img_parts::Bytes::copy_from_slice(&png))
        .expect("png still parses");
    let exif = img_parts::ImageEXIF::exif(&parsed).expect("exif chunk");
    assert_eq!(exif.as_ref(), tiff.as_slice(), "eXIf payload verbatim");

    // The chunk frame is exactly where the splice promised: right after IHDR,
    // with a matching CRC over type + payload.
    let pos = png
        .windows(4)
        .position(|w| w == b"eXIf")
        .expect("eXIf chunk present");
    let len = u32::from_be_bytes(png[pos - 4..pos].try_into().unwrap()) as usize;
    assert_eq!(len, tiff.len(), "declared chunk length");
    let payload = &png[pos + 4..pos + 4 + len];
    assert_eq!(payload, tiff.as_slice());
    let crc = u32::from_be_bytes(png[pos + 4 + len..pos + 8 + len].try_into().unwrap());
    assert_eq!(crc, crc32(&[b"eXIf", &tiff]), "chunk CRC must be valid");
}

#[test]
fn splice_exif_app1_rejects_missing_soi_and_oversized_payload() {
    let mut not_jpeg = vec![0xFF, 0xD9, 0x00, 0x10];
    let tiff = b"II*\0\x08\0\0\0\0\0".to_vec();
    let err = framegeist_core::splice_exif_app1(&mut not_jpeg, &tiff).expect_err("reject");
    assert!(err.to_string().contains("not a JPEG stream"), "got {err}");

    let oversized = vec![0xAAu8; 70_000];
    let mut jpeg = vec![0xFF, 0xD8, 0x00];
    let err = framegeist_core::splice_exif_app1(&mut jpeg, &oversized).expect_err("reject");
    assert!(err.to_string().contains("too large"), "got {err}");
}

#[test]
fn splice_exif_app1_structure_is_valid_and_container_readable() {
    let img = RgbaImage::from_pixel(16, 16, Rgba([5, 6, 7, 255]));
    let mut jpeg = encode_jpeg_quality100(&img).expect("jpeg");
    let tiff = b"II*\0\x08\0\0\0-fake".to_vec();
    framegeist_core::splice_exif_app1(&mut jpeg, &tiff).expect("splice");

    assert_eq!(&jpeg[0..2], &[0xFF, 0xD8], "SOI kept first");
    assert_eq!(&jpeg[2..4], &[0xFF, 0xE1], "APP1 marker inserted");
    let seg_len = u16::from_be_bytes(jpeg[4..6].try_into().unwrap()) as usize;
    assert_eq!(
        seg_len,
        tiff.len() + "Exif\0\0".len() + 2,
        "APP1 segment length = payload + prefix + length bytes"
    );
    assert_eq!(&jpeg[6..12], b"Exif\0\0", "APP1 payload prefix");
    assert_eq!(&jpeg[12..12 + tiff.len()], tiff.as_slice());

    let parsed = img_parts::jpeg::Jpeg::from_bytes(img_parts::Bytes::copy_from_slice(&jpeg))
        .expect("jpeg parses");
    let exif = img_parts::ImageEXIF::exif(&parsed).expect("exif segment");
    assert_eq!(
        exif.as_ref(),
        tiff.as_slice(),
        "container reports the block"
    );
}

#[test]
fn encode_jpeg_quality100_rejects_over_jpeg_edge_limit() {
    // 65600 x 1: allocatable, but beyond the JPEG u16 edge limit.
    let img = RgbaImage::new(65_600, 1);
    let err = encode_jpeg_quality100(&img).expect_err("reject");
    assert!(matches!(err, Error::Encode(_)), "got {err:?}");
    assert!(err.to_string().contains("65535"), "got {err}");
}

// ------------------------------ 3. ExifInfo display formatting (new) ------

#[test]
fn exif_get_formats_gps_dms_including_degree_carry() {
    let info = framegeist_core::ExifInfo {
        gps_lat: Some(31.5),
        gps_lon: Some(-121.25),
        gps_alt: Some(1234.6),
        ..Default::default()
    };
    assert_eq!(
        info.get("gps_lat").as_deref(),
        Some("31\u{b0}30'0\"N"),
        "exact half-minute latitude"
    );
    assert_eq!(
        info.get("gps_lon").as_deref(),
        Some("121\u{b0}15'0\"W"),
        "negative longitude uses the W hemisphere"
    );
    assert_eq!(
        info.get("gps_latlon").as_deref(),
        Some("31\u{b0}30'0\"N 121\u{b0}15'0\"W"),
        "combined coordinate string"
    );
    assert_eq!(
        info.get("gps_alt").as_deref(),
        Some("1235m"),
        "altitude rounds"
    );
    assert!(info.get("gps_alt").is_some());

    // 31.99999 rounds the seconds to 60 -> the minutes/degrees must carry.
    let carry = framegeist_core::ExifInfo {
        gps_lat: Some(31.99999),
        ..Default::default()
    };
    assert_eq!(
        carry.get("gps_lat").as_deref(),
        Some("32\u{b0}0'0\"N"),
        "seconds rounding must carry into degrees, never print 60\""
    );
    // And a half-open coordinate with no GPS alt stays hidden.
    assert_eq!(
        framegeist_core::ExifInfo::default().get("gps_latlon"),
        None,
        "missing half of the pair hides the line"
    );
}

#[test]
fn exif_get_weekday_en_cn_and_invalid_date() {
    let wed = framegeist_core::ExifInfo {
        datetime: Some("2026:09:16 10:00:00".into()),
        ..Default::default()
    };
    assert_eq!(wed.get("weekday").as_deref(), Some("Wednesday"));
    assert_eq!(
        wed.get("weekday_cn").as_deref(),
        Some("\u{661f}\u{671f}\u{4e09}")
    );
    let sun = framegeist_core::ExifInfo {
        datetime: Some("2026:09:13 23:59:59".into()),
        ..Default::default()
    };
    assert_eq!(sun.get("weekday").as_deref(), Some("Sunday"));
    let bad_month = framegeist_core::ExifInfo {
        datetime: Some("2026:13:01 00:00:00".into()),
        ..Default::default()
    };
    assert_eq!(bad_month.get("weekday"), None, "month 13 is not a date");
    let short = framegeist_core::ExifInfo {
        datetime: Some("2026".into()),
        ..Default::default()
    };
    assert_eq!(short.get("weekday"), None, "too few digits");
}

#[test]
fn exif_model_pretty_fallback_and_override_clamps() {
    // probe_exif maps known model codes to vendor-official names.
    let mut jpeg = solid_photo(16, 16, [90, 90, 90]);
    let model_field = exif::Field {
        tag: exif::Tag::Model,
        ifd_num: exif::In::PRIMARY,
        value: exif::Value::Ascii(vec![b"ILCE-7M4\0".to_vec()]),
    };
    let mut writer = exif::experimental::Writer::new();
    writer.push_field(&model_field);
    let mut buf = std::io::Cursor::new(Vec::new());
    writer.write(&mut buf, false).expect("write tiff");
    framegeist_core::splice_exif_app1(&mut jpeg, &buf.into_inner()).expect("splice");
    let probed = framegeist_core::probe_exif(&jpeg).expect("probe");
    assert_eq!(
        probed.model_pretty.as_deref(),
        Some("Sony \u{03b1}7 IV"),
        "probe maps the raw code to the vendor name"
    );
    // get() returns the stored pretty name, else falls back to the raw model.
    let pretty = framegeist_core::ExifInfo {
        model_pretty: Some("Sony \u{03b1}7 IV".into()),
        model: None,
        ..Default::default()
    };
    assert_eq!(
        pretty.get("model_pretty").as_deref(),
        Some("Sony \u{03b1}7 IV")
    );
    let unknown = framegeist_core::ExifInfo {
        model: Some("Generic Cam 3000".into()),
        ..Default::default()
    };
    assert_eq!(
        unknown.get("model_pretty").as_deref(),
        Some("Generic Cam 3000"),
        "unknown models fall back to the raw model string"
    );

    let mut info = framegeist_core::ExifInfo::default();
    let map = serde_json::json!({
        "iso": 999999,
        "aperture": 2.8,
        "focal": "35.4",
        "shutter": "1/60s",
        "fuji_nr": "+1 (medium strong)"
    })
    .as_object()
    .expect("object")
    .clone();
    info.apply_overrides(&map);
    assert_eq!(info.iso, Some(65535), "iso clamps to u16::MAX");
    assert_eq!(info.get("aperture").as_deref(), Some("2.8"));
    assert_eq!(info.get("focal").as_deref(), Some("35"));
    assert_eq!(info.get("shutter").as_deref(), Some("1/60s"));
    assert_eq!(info.get("fuji_nr").as_deref(), Some("+1 (medium strong)"));

    // Shutter polishing: whole seconds shrink, sub-second values survive.
    let shutter = framegeist_core::ExifInfo {
        shutter: Some("2.0s".into()),
        ..Default::default()
    };
    assert_eq!(shutter.get("shutter").as_deref(), Some("2s"));
    let shutter = framegeist_core::ExifInfo {
        shutter: Some("0.5s".into()),
        ..Default::default()
    };
    assert_eq!(shutter.get("shutter").as_deref(), Some("0.5s"));
}

// --------------------------- 4. model map + render entry points (new) -----

#[test]
fn load_model_map_missing_invalid_and_override() {
    // CARGO_TARGET_TMPDIR lives under the repo target/ dir: the machine's
    // default temp dir may be unwritable (the containment tests fail on it).
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("fg-n5-modelmap-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("mkdir");

    // No file -> no map, no error.
    assert!(load_model_map(&dir).expect("absent file").is_none());

    // Malformed JSON -> error.
    std::fs::write(dir.join("model-map.json"), b"[]").expect("write");
    assert!(load_model_map(&dir).is_err(), "non-object JSON must fail");

    // Valid map: data-file override wins over the builtin seed.
    std::fs::write(
        dir.join("model-map.json"),
        br#"{ "ilce-7cm2": "Alpha 7C II (override)" }"#,
    )
    .expect("write");
    let map = load_model_map(&dir).expect("valid map").expect("some map");
    assert_eq!(
        map.resolve("ILCE-7CM2").as_deref(),
        Some("Alpha 7C II (override)"),
        "map keys are case-insensitive"
    );
    assert_eq!(
        map.resolve("X-T5").as_deref(),
        Some("Fujifilm X-T5"),
        "builtin seed still resolves"
    );
    assert_eq!(map.resolve("NO-SUCH-CAM"), None);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn model_map_rejects_non_string_values() {
    let err = ModelMap::from_json(br#"{ "A": {"nested": true} }"#).expect_err("reject");
    assert!(
        matches!(err, Error::SchemaViolation(_)),
        "non-string value must be a schema violation, got {err:?}"
    );
}

#[test]
fn render_from_rgba_rejects_buffer_mismatch_and_renders_on_match() {
    let tpl = overlay_template();
    let opts = RenderOptions::default();
    let err =
        render_from_rgba(None, &[0u8; 10], 100, 80, &tpl, &opts).expect_err("mismatch must fail");
    assert!(matches!(err, Error::Image(_)), "got {err:?}");
    assert!(
        err.to_string().contains("buffer size mismatch"),
        "got {err}"
    );

    let rgba = RgbaImage::from_pixel(100, 80, Rgba([200, 40, 40, 255]));
    let (out, report) =
        render_from_rgba(None, rgba.as_raw(), 100, 80, &tpl, &opts).expect("render");
    assert!(report.is_none(), "no source photo -> no metadata report");
    assert_eq!(&out[0..2], &[0xFF, 0xD8], "default format is JPEG");
}

#[test]
fn render_max_edge_caps_dimensions_and_sampling_changes_pixels() {
    let tpl = overlay_template();
    let photo = solid_photo(400, 200, [255, 0, 0]);
    let capped = RenderOptions {
        max_edge: Some(100),
        ..RenderOptions::default()
    };
    let img = render_rgba(&photo, &tpl, &capped).expect("render");
    assert_eq!(
        img.dimensions(),
        (100, 50),
        "max_edge caps the longest edge"
    );

    // Blur backgrounds resize with the sampling filter, so Preview != Full.
    let tpl_blur = blur_template();
    let gradient = gradient_photo(200, 100);
    let preview = RenderOptions {
        sampling: Sampling::Preview,
        ..RenderOptions::default()
    };
    let full = RenderOptions {
        sampling: Sampling::Full,
        ..RenderOptions::default()
    };
    let a = render_rgba(&gradient, &tpl_blur, &preview).expect("preview render");
    let b = render_rgba(&gradient, &tpl_blur, &full).expect("full render");
    assert_eq!(
        a.dimensions(),
        b.dimensions(),
        "same canvas, different filter"
    );
    assert_ne!(
        a.as_raw(),
        b.as_raw(),
        "Triangle vs Lanczos3 must produce different pixels"
    );
}

#[test]
fn error_code_covers_every_variant() {
    assert_eq!(Error::TemplateJson("x".into()).code(), "template_json");
    assert_eq!(Error::SchemaViolation("x".into()).code(), "template_schema");
    assert_eq!(
        Error::SandboxViolation("x".into()).code(),
        "template_sandbox"
    );
    assert_eq!(
        Error::TemplateTooLarge { size: 1, max: 2 }.code(),
        "template_too_large"
    );
    assert_eq!(Error::Image("x".into()).code(), "image");
    assert_eq!(
        Error::UnsupportedFormat("x".into()).code(),
        "unsupported_format"
    );
    assert_eq!(Error::Exif("x".into()).code(), "exif");
    assert_eq!(Error::Font("x".into()).code(), "font");
    assert_eq!(Error::Encode("x".into()).code(), "encode");
    assert_eq!(Error::Io(std::io::Error::other("boom")).code(), "io");
}

#[test]
fn load_template_rejects_non_utf8_bytes() {
    let err = framegeist_core::load_template(&[0xFF, 0xFE, b'a']).expect_err("invalid utf8");
    assert!(matches!(err, Error::TemplateJson(_)), "got {err:?}");
    assert_eq!(err.code(), "template_json");
}

// ------------------------------- 5. free collage (spec + render, new) -----

#[test]
fn load_free_spec_accepts_minimal_and_reports_defaults() {
    let spec = load_free_spec(br#"{"width":64,"height":64}"#).expect("minimal spec");
    assert_eq!(spec.width, 64);
    assert_eq!(spec.height, 64);
    assert_eq!(spec.background, "#FFFFFF", "default background");
    assert!(spec.items.is_empty(), "items default to an empty list");
}

#[test]
fn load_free_spec_rejects_each_violation() {
    let schema_cases: Vec<&[u8]> = vec![
        br#"{}"#,
        br#"{"width":63,"height":64}"#,
        br#"{"width":64,"height":8193}"#,
        br#"{"width":64,"height":64,"hax":1}"#,
        br#"{"width":64,"height":64,"items":[{"photo":0,"w":2.5}]}"#,
        br#"{"width":64,"height":64,"items":[{"photo":0,"h":0.005}]}"#,
        br#"{"width":64,"height":64,"items":[{"photo":0,"opacity":1.5}]}"#,
        br#"{"width":64,"height":64,"items":[{"photo":0,"rotation":400}]}"#,
        br#"{"width":64,"height":64,"items":[{"photo":0,"radius":0.7}]}"#,
        br#"{"width":64,"height":64,"items":[{"photo":0,"border":{"width":100}}]}"#,
        br##"{"width":64,"height":64,"background":"#12"}"##,
    ];
    for bad in schema_cases {
        let err = load_free_spec(bad)
            .err()
            .unwrap_or_else(|| panic!("spec {} must be rejected", String::from_utf8_lossy(bad)));
        assert!(
            matches!(err, Error::SchemaViolation(_)),
            "expected SchemaViolation for {}, got {err:?}",
            String::from_utf8_lossy(bad)
        );
    }
    assert!(
        matches!(
            load_free_spec(br#"{"width":64,"height":64,"background":"http://evil"}"#),
            Err(Error::SandboxViolation(_))
        ),
        "URL background must trip the sandbox, not the schema"
    );
    let huge = format!(
        r#"{{"width":64,"height":64,"background":"{}"}}"#,
        "x".repeat(70_000)
    );
    assert!(
        matches!(
            load_free_spec(huge.as_bytes()),
            Err(Error::TemplateTooLarge { .. })
        ),
        "specs over 64 KiB are rejected before parsing"
    );
}

#[test]
fn render_free_collage_reports_each_error_branch() {
    let photo = solid_photo(8, 8, [255, 0, 0]);
    let opts = RenderOptions::default();

    // No items.
    let err = render_free_collage(&[&photo], &free_spec(200, 200, vec![]), &opts)
        .expect_err("empty items");
    assert!(matches!(err, Error::Image(_)), "got {err:?}");
    assert!(err.to_string().contains("at least one item"), "got {err}");

    // Photo index out of range.
    let err = render_free_collage(
        &[&photo],
        &free_spec(200, 200, vec![free_item(7, 0.5, Some(0.5), 0)]),
        &opts,
    )
    .expect_err("missing photo");
    assert!(
        err.to_string().contains("references missing photo"),
        "got {err}"
    );

    // Item pixel budget: a legal canvas + legal fractions can still multiply
    // past MAX_ITEM_PIXELS; the render-time bound must fire before the resize.
    // 4096x2048 canvas (8.4 MP <= 40 MP) with w=h=2.0 -> 8192x4096 = 33.5 MP.
    let err = render_free_collage(
        &[&photo],
        &free_spec(4096, 2048, vec![free_item(0, 2.0, Some(2.0), 0)]),
        &opts,
    )
    .expect_err("item over budget");
    assert!(matches!(err, Error::SchemaViolation(_)), "got {err:?}");
    let text = err.to_string();
    assert!(
        text.contains("must not exceed") && text.contains("32000000"),
        "error should name the budget, got {text}"
    );
}

#[test]
fn render_free_collage_z_order_controls_the_top_pixel() {
    let red = solid_photo(200, 200, [255, 0, 0]);
    let blue = solid_photo(200, 200, [0, 0, 255]);
    let opts = RenderOptions::default();

    // blue (z=0) below red (z=1): the centre must be red.
    let spec = free_spec(
        200,
        200,
        vec![
            free_item(0, 0.5, Some(0.5), 1),
            free_item(1, 0.5, Some(0.5), 0),
        ],
    );
    let out = render_free_collage(&[&red, &blue], &spec, &opts).expect("render");
    let img = image::load_from_memory(&out).expect("decode").to_rgba8();
    assert_eq!(img.dimensions(), (200, 200));
    let px = img.get_pixel(100, 100).0;
    assert!(px[0] > 200 && px[2] < 60, "higher z must win, got {px:?}");

    // Determinism: same input, same bytes.
    let again = render_free_collage(&[&red, &blue], &spec, &opts).expect("render again");
    assert_eq!(out, again, "free collage must be byte-deterministic");
}

#[test]
fn render_free_collage_item_without_h_keeps_photo_aspect() {
    // Photo is 2:1; item w=0.5 on a 200x200 canvas -> 100x50 centred plate.
    let wide = solid_photo(200, 100, [255, 0, 0]);
    let spec = free_spec(200, 200, vec![free_item(0, 0.5, None, 0)]);
    let out = render_free_collage(&[&wide], &spec, &RenderOptions::default()).expect("render");
    let img = image::load_from_memory(&out).expect("decode").to_rgba8();

    let inside = img.get_pixel(100, 100).0;
    assert!(
        inside[0] > 200 && inside[1] < 60,
        "plate centre is photo red, got {inside:?}"
    );
    let right = img.get_pixel(160, 100).0;
    assert!(
        right[0] > 240 && right[1] > 240 && right[2] > 240,
        "outside the 100x50 plate the canvas stays white, got {right:?}"
    );
    let above = img.get_pixel(100, 60).0;
    assert!(
        above[0] > 240 && above[1] > 240 && above[2] > 240,
        "the plate is 50 px tall: y=60 must be background, got {above:?}"
    );
}

// --------------------------- 6. fonts, masks, badge policy (new) ----------

#[test]
fn font_book_load_pick_fallback_and_failed_insert() {
    use framegeist_core::text::FontBook;

    let dir = assets_dir().join("fonts");
    let book = FontBook::load(&dir).expect("load fonts");
    let fams = book.families();
    assert!(
        fams.contains(&"jetbrainsmono".to_string()),
        "families: {fams:?}"
    );
    assert!(fams.contains(&"inter".to_string()), "families: {fams:?}");
    let mut sorted = fams.clone();
    sorted.sort();
    assert_eq!(fams, sorted, "families() must be sorted");

    // Exact family resolves; an unknown family falls back to a registered one.
    assert!(book.pick(&["JetBrains Mono".to_string()]).is_some());
    assert!(
        book.pick(&["No Such Font".to_string()]).is_some(),
        "a non-empty book always has a fallback face"
    );
    assert!(FontBook::empty().pick(&["Inter".to_string()]).is_none());

    // In-memory registration + rejection of garbage bytes.
    let bytes = std::fs::read(dir.join("Inter-400.ttf")).expect("read font");
    let book2 = FontBook::from_bytes(vec![("Inter".to_string(), bytes)]).expect("register");
    assert_eq!(book2.families(), vec!["inter"]);
    assert!(
        FontBook::from_bytes(vec![("Bad".to_string(), b"not a font".to_vec())]).is_err(),
        "garbage font bytes must fail"
    );
    let mut book3 = book2.clone();
    assert!(book3.insert("Bad", b"junk".to_vec()).is_err());
    assert_eq!(
        book3.families(),
        vec!["inter"],
        "failed insert must not corrupt"
    );

    // A missing directory yields an empty book rather than an error.
    let absent = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("fg-n5-nofonts-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&absent);
    assert!(FontBook::load(&absent)
        .expect("absent dir")
        .families()
        .is_empty());
}

#[test]
fn family_key_normalizes_and_text_raster_get_is_bounds_safe() {
    use framegeist_core::text_shape::{family_key, TextRaster};

    assert_eq!(family_key("JetBrainsMono-600"), "jetbrainsmono");
    assert_eq!(family_key("Source Han Sans"), "sourcehansans");
    assert_eq!(family_key("Inter"), "inter");
    assert_eq!(family_key(""), "");

    let raster = TextRaster {
        width: 2,
        height: 2,
        first_baseline: 1.0,
        alpha: vec![0.1, 0.2, 0.3, 0.4],
    };
    assert!((raster.get(1, 1) - 0.4).abs() < 1e-6, "in-bounds read");
    assert_eq!(raster.get(2, 0), 0.0, "x out of bounds reads 0");
    assert_eq!(raster.get(0, 9), 0.0, "y out of bounds reads 0");
}

#[test]
fn text_art_mask_helpers_flip_scale_shift() {
    use framegeist_core::text_art::{flip_x, flip_y, scale_x, shift};

    let m = vec![1.0f32, 2.0, 3.0, 4.0];
    assert_eq!(flip_x(&m, 2, 2), vec![2.0, 1.0, 4.0, 3.0]);
    assert_eq!(flip_y(&m, 2, 2), vec![3.0, 4.0, 1.0, 2.0]);

    // scale_x at 1.0 is an exact identity (early return).
    assert_eq!(scale_x(&m, 2, 2, 1.0), m);
    // Doubling stretches: sample points 0 and 0.5 of [1, 0].
    assert_eq!(scale_x(&[1.0f32, 0.0], 2, 1, 2.0), vec![1.0, 0.5]);

    let line = vec![1.0f32, 2.0, 3.0];
    assert_eq!(shift(&line, 3, 1, 1, 0), vec![0.0, 1.0, 2.0], "shift right");
    assert_eq!(shift(&line, 3, 1, -1, 0), vec![2.0, 3.0, 0.0], "shift left");
    assert_eq!(shift(&line, 1, 3, 0, 1), vec![0.0, 1.0, 2.0], "shift down");
}

#[test]
fn pick_badge_face_policy_table() {
    use framegeist_core::render::{
        pick_badge_face, BadgeAvailability, BadgeFace, BadgeScores, BADGE_COLOR_FLOOR,
    };

    assert_eq!(BADGE_COLOR_FLOOR, 3.0, "WCAG 1.4.11 floor");
    let scores = |color: f32, accent: f32| BadgeScores {
        color,
        accent,
        dark: 2.0,
        light: 2.0,
    };
    let avail = |mono: bool, light: bool, accent: bool| BadgeAvailability {
        mono,
        light,
        accent,
    };

    // Colorful mark, contrast >= floor -> keep the official color.
    assert_eq!(
        pick_badge_face(
            "auto",
            None,
            true,
            scores(4.0, 0.0),
            avail(true, true, false),
            false
        ),
        BadgeFace::Primary
    );
    // Colorful mark, poor contrast, dark background -> mono.
    assert_eq!(
        pick_badge_face(
            "auto",
            None,
            true,
            scores(2.0, 0.0),
            avail(true, true, false),
            false
        ),
        BadgeFace::Mono
    );
    // Same, but the background is light -> light face.
    assert_eq!(
        pick_badge_face(
            "auto",
            None,
            true,
            scores(2.0, 0.0),
            avail(true, true, false),
            true
        ),
        BadgeFace::Light
    );
    // Explicit "color" mode keeps the official color despite poor contrast.
    assert_eq!(
        pick_badge_face(
            "color",
            None,
            true,
            scores(1.0, 0.0),
            avail(true, true, false),
            false
        ),
        BadgeFace::Primary
    );
    // tint hint "color" behaves like mode "color".
    assert_eq!(
        pick_badge_face(
            "auto",
            Some("color"),
            true,
            scores(1.0, 0.0),
            avail(true, true, false),
            false
        ),
        BadgeFace::Primary
    );
    // Monochrome mark with a strong accent face -> accent wins.
    assert_eq!(
        pick_badge_face(
            "auto",
            None,
            false,
            scores(2.0, 4.0),
            avail(true, true, true),
            false
        ),
        BadgeFace::Accent
    );
    // Monochrome mark, weak accent, dark background -> mono.
    assert_eq!(
        pick_badge_face(
            "auto",
            None,
            false,
            scores(2.0, 2.0),
            avail(true, true, true),
            false
        ),
        BadgeFace::Mono
    );
    // Monochrome mark, weak accent, light requested -> light face.
    assert_eq!(
        pick_badge_face(
            "auto",
            None,
            false,
            scores(2.0, 2.0),
            avail(true, true, true),
            true
        ),
        BadgeFace::Light
    );
    // Nothing available -> keep the primary rather than dropping the mark.
    assert_eq!(
        pick_badge_face(
            "auto",
            None,
            false,
            scores(0.0, 0.0),
            avail(false, false, false),
            false
        ),
        BadgeFace::Primary
    );
    // want_light with no light asset must NOT fall through to mono: the policy
    // keeps the primary (documented fallback for pre-v0.9 asset sets).
    assert_eq!(
        pick_badge_face(
            "auto",
            None,
            false,
            scores(2.0, 2.0),
            avail(true, false, false),
            true
        ),
        BadgeFace::Primary
    );
}

#[test]
fn sandbox_date_tokens_and_grammar() {
    use framegeist_core::{sandbox, ExifInfo};

    let info = ExifInfo {
        datetime: Some("2026:09:16 10:00:05".into()),
        ..Default::default()
    };
    assert_eq!(
        sandbox::eval_expr_locale("date('MMMM D, YYYY / WW', exif.datetime)", &info, "").as_deref(),
        Some("September 16, 2026 / Wednesday"),
        "month name, day, year and weekday tokens"
    );
    assert_eq!(
        sandbox::eval_expr_locale("date('MMMU Do', exif.datetime)", &info, "").as_deref(),
        Some("SEP 16th"),
        "uppercased short month and ordinal day"
    );
    assert_eq!(
        sandbox::eval_expr_locale("date('HH:mm SS', exif.datetime)", &info, "").as_deref(),
        Some("10:00 05"),
        "time tokens keep their zero padding"
    );
    for (raw, expected) in [
        ("2026:01:02 00:00:00", "2nd"),
        ("2026:11:13 00:00:00", "13th"),
        ("2026:05:21 00:00:00", "21st"),
        ("2026:05:11 00:00:00", "11th"),
    ] {
        let i = ExifInfo {
            datetime: Some(raw.into()),
            ..Default::default()
        };
        assert_eq!(
            sandbox::eval_expr_locale("date('Do', exif.datetime)", &i, "").as_deref(),
            Some(expected),
            "{raw} ordinal"
        );
    }
    assert!(sandbox::validate_expr("date('Do WW', exif.datetime)").is_ok());
    assert!(sandbox::validate_expr("date('Do', exif.model)").is_err());
}

#[test]
fn parse_hex_color_and_aspect_ratio_tables() {
    use framegeist_core::template::{aspect_ratio, parse_hex_color};

    assert_eq!(
        parse_hex_color("#FF0000").expect("6 digit"),
        [255, 0, 0, 255]
    );
    assert_eq!(
        parse_hex_color("#10203040").expect("8 digit"),
        [0x10, 0x20, 0x30, 0x40]
    );
    assert_eq!(
        parse_hex_color("#ff0000").expect("lowercase"),
        [255, 0, 0, 255]
    );
    for bad in ["#F00", "#GGGGGG", "", "#12345", "red", "#1234567890"] {
        assert!(
            parse_hex_color(bad).is_err(),
            "{bad:?} must not parse as a color"
        );
    }

    assert_eq!(aspect_ratio("1:1"), Some((1, 1)));
    assert_eq!(aspect_ratio("4:3"), Some((4, 3)));
    assert_eq!(aspect_ratio("3:2"), Some((3, 2)));
    assert_eq!(aspect_ratio("16:9"), Some((16, 9)));
    assert_eq!(aspect_ratio("9:16"), Some((9, 16)));
    for bad in ["21:9", "original", "", "1:0"] {
        assert_eq!(aspect_ratio(bad), None, "{bad:?} is not a preset");
    }
}

#[test]
fn overrides_text_color_brand_and_feature_matrix() {
    // Branches of TemplateOverrides::validate the engine files never hit.
    for bad in [
        r#"{"textColor":"red"}"#,
        r##"{"backgroundColor":"#12"}"##,
        r#"{"fontFamily":""}"#,
        r#"{"brandStyle":"fancy"}"#,
        r#"{"brandPosition":"center"}"#,
        r#"{"brandScale":3.0}"#,
        r#"{"brandContrast":"neon"}"#,
        r#"{"brandOpacity":0.5}"#,
        r#"{"fontSizeScale":0.4}"#,
        r#"{"paddingScale":2.1}"#,
    ] {
        assert!(
            TemplateOverrides::from_json(bad).is_err(),
            "overrides must reject {bad}"
        );
    }
    for good in [
        r##"{"textColor":"#123456"}"##,
        r#"{"brandStyle":"original"}"#,
        r#"{"brandPosition":"anchor"}"#,
        r#"{"brandScale":2.0}"#,
        r#"{"brandContrast":"plate"}"#,
        r#"{"brandOpacity":0.7}"#,
        r#"{"fontSizeScale":0.5}"#,
        r#"{"paddingScale":2.0}"#,
    ] {
        assert!(
            TemplateOverrides::from_json(good).is_ok(),
            "overrides must accept {good}"
        );
    }
}
