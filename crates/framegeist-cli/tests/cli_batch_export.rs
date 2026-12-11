//! Batch-export naming/conflict tests (v1.0.0 web-parity batch naming).
//!
//! Covers the pieces the golden/suite tests do not:
//! ① token expansion + filename sanitization (illegal chars, Windows
//!    reserved device names, 180-char cap);
//! ② the three conflict policies against a pre-existing output file —
//!    `skip` must never touch existing bytes, `sequence` must rename to
//!    `stem-2.ext`, `overwrite` must replace;
//! ③ two size legs (`orig` vs `2k`) render different long edges;
//! ④ a failed row is retried on rerun while everything else is skipped
//!    (resume semantics);
//! ⑤ the CSV report: header, one row per decision, quoting, sha256.

use std::io::Cursor;
use std::path::{Path, PathBuf};

use framegeist_cli::batch::{
    expand_naming, parse_sizes, run_batch_export, write_csv_report, ConflictPolicy, NamingTokens,
    SizeSpec,
};
use framegeist_core::{
    load_model_map, load_template, render, OutputFormat, RenderOptions, Sampling,
};
use image::GenericImageView;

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
    let dir = std::env::temp_dir().join(format!("fgx-{tag}-{}-{millis}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("mkdir temp");
    dir
}

fn load_fixture_template(id: &str) -> framegeist_core::Template {
    let path = fixture_dir().join(format!("{id}.json"));
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("missing template {id}: {e}"));
    load_template(&bytes).unwrap_or_else(|e| panic!("template {id} invalid: {e}"))
}

/// Options mirroring `build_opts` for the CLI batch commands (jpeg, full
/// sampling, repo assets dir) — same as `cli_batch_fg2.rs`.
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

fn build_photo(shape: (u32, u32)) -> Vec<u8> {
    let img = gradient(shape.0, shape.1);
    let mut out = Vec::new();
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
        .expect("png encode");
    out
}

fn tokens(name: &str) -> NamingTokens {
    NamingTokens {
        name: name.to_string(),
        tpl: "classic-white-bottom-param".to_string(),
        tpl_name: "Classic White".to_string(),
        date: "20261121".to_string(),
        seq: "01".to_string(),
        size: "orig".to_string(),
        fmt: "jpg".to_string(),
    }
}

/// Minimal RFC-4180 field splitter for asserting on the report we wrote.
fn split_csv_line(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' if in_quotes => {
                if chars.peek() == Some(&'"') {
                    cur.push('"');
                    chars.next();
                } else {
                    in_quotes = false;
                }
            }
            '"' => in_quotes = true,
            ',' if !in_quotes => out.push(std::mem::take(&mut cur)),
            c => cur.push(c),
        }
    }
    out.push(cur);
    out
}

fn one_size(label: &str, edge: Option<u32>) -> Vec<SizeSpec> {
    vec![SizeSpec {
        label: label.to_string(),
        max_edge: edge,
    }]
}

// ------------------------------------------------- ① tokens + sanitization

#[test]
fn naming_tokens_expand_and_sanitize() {
    let t = tokens("sunset");
    assert_eq!(
        expand_naming("{name}_{tpl}_{size}", &t),
        "sunset_classic-white-bottom-param_orig"
    );
    assert_eq!(expand_naming("{tplName}", &t), "Classic White");
    assert_eq!(expand_naming("{date}/{seq}/{fmt}", &t), "20261121-01-jpg");
    // Unknown tokens stay literal (web parity), unmatched braces survive.
    assert_eq!(expand_naming("{nope}-{name}", &t), "{nope}-sunset");
    assert_eq!(expand_naming("{name", &t), "{name");

    // Windows-forbidden characters fold to `-`, including through tokens.
    let bad = NamingTokens {
        tpl_name: "a/b:c*d?e\"f<g>h|i".to_string(),
        ..tokens("x")
    };
    assert_eq!(expand_naming("{tplName}", &bad), "a-b-c-d-e-f-g-h-i");

    // Control characters fold too.
    let ctrl = NamingTokens {
        name: "a\u{7}b\u{1f}c".to_string(),
        ..tokens("x")
    };
    assert_eq!(expand_naming("{name}", &ctrl), "a-b-c");

    // Trailing dots/spaces are stripped (Windows silently drops them).
    assert_eq!(expand_naming("{name}.", &tokens("p")), "p");
    assert_eq!(expand_naming("{name}  ", &tokens("p")), "p");

    // Reserved DOS device names get a `_` prefix — CON.jpg is the console,
    // not a file.
    assert_eq!(expand_naming("{name}", &tokens("con")), "_con");
    assert_eq!(expand_naming("{name}", &tokens("NUL")), "_NUL");
    assert_eq!(expand_naming("{name}", &tokens("com4")), "_com4");
    // ...but anything with a different head is fine.
    assert_eq!(expand_naming("{name}", &tokens("console")), "console");

    // The stem is capped at 180 chars on char boundaries (web parity).
    let long = "字".repeat(200);
    assert_eq!(expand_naming("{name}", &tokens(&long)).chars().count(), 180);
}

#[test]
fn explicit_fmt_token_does_not_double_extend() {
    // `{name}.{fmt}` already ends with the container extension: the runner
    // must NOT append a second one.
    let input = temp_dir("fmt-in");
    let output = temp_dir("fmt-out");
    std::fs::write(input.join("p.png"), build_photo((300, 200))).expect("photo");

    let tpl = load_fixture_template("classic-white-bottom-param");
    let outcome = run_batch_export(
        &input,
        &output,
        std::slice::from_ref(&tpl),
        &one_size("orig", None),
        "{name}_{size}.{fmt}",
        ConflictPolicy::Skip,
        &cli_opts(),
    )
    .expect("export runs");
    assert_eq!(outcome.rendered, 1);
    let p = output.join("p_orig.jpg");
    assert!(p.exists(), "explicit .{{fmt}} pattern yields p_orig.jpg");
    assert!(
        !output.join("p_orig.jpg.jpg").exists(),
        "no double extension"
    );

    let _ = std::fs::remove_dir_all(&input);
    let _ = std::fs::remove_dir_all(&output);
}

#[test]
fn size_spec_parse_table() {
    let s = SizeSpec::parse("orig").unwrap();
    assert_eq!(s.label, "orig");
    assert_eq!(s.max_edge, None);
    let s = SizeSpec::parse("2K").unwrap();
    assert_eq!((s.label.as_str(), s.max_edge), ("2K", Some(2048)));
    let s = SizeSpec::parse("4k").unwrap();
    assert_eq!((s.label.as_str(), s.max_edge), ("4K", Some(3840)));
    let s = SizeSpec::parse("6k").unwrap();
    assert_eq!((s.label.as_str(), s.max_edge), ("6K", Some(6144)));
    let s = SizeSpec::parse("1600").unwrap();
    assert_eq!((s.label.as_str(), s.max_edge), ("1600px", Some(1600)));
    assert!(SizeSpec::parse("0").is_err(), "size 0 is a foot-gun");
    assert!(SizeSpec::parse("bogus").is_err());
    let list = parse_sizes("orig, 2k").unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[1].label, "2K");
    assert!(parse_sizes(",").unwrap().is_empty());
}

// ------------------------------------------- ② conflict policies on disk

/// Expected default name for photo `p.png` with the fixture template at
/// `orig`: `{name}_{tpl}_{size}` + `.{ext}`.
fn default_out_name(tag: &str) -> String {
    format!("{tag}_classic-white-bottom-param_orig.jpg")
}

fn write_sentinel(path: &Path) -> Vec<u8> {
    let sentinel = b"DO NOT TOUCH - pre-existing export".to_vec();
    std::fs::write(path, &sentinel).expect("write sentinel");
    sentinel
}

#[test]
fn conflict_skip_never_touches_existing_file() {
    let input = temp_dir("skip-in");
    let output = temp_dir("skip-out");
    std::fs::write(input.join("p.png"), build_photo((300, 200))).expect("photo");
    let target = output.join(default_out_name("p"));
    let sentinel = write_sentinel(&target);

    let tpl = load_fixture_template("classic-white-bottom-param");
    let outcome = run_batch_export(
        &input,
        &output,
        std::slice::from_ref(&tpl),
        &one_size("orig", None),
        "{name}_{tpl}_{size}",
        ConflictPolicy::Skip,
        &cli_opts(),
    )
    .expect("export runs");

    assert_eq!(outcome.rows.len(), 1);
    assert_eq!(outcome.skipped, 1, "the existing file is skipped");
    assert_eq!(outcome.rendered, 0);
    assert_eq!(outcome.failed, 0, "skip is not a failure");
    assert_eq!(outcome.rows[0].status, "skipped");
    assert_eq!(
        std::fs::read(&target).unwrap(),
        sentinel,
        "skip must not touch existing bytes"
    );

    let _ = std::fs::remove_dir_all(&input);
    let _ = std::fs::remove_dir_all(&output);
}

#[test]
fn conflict_sequence_renames_first_conflict_to_dash2() {
    let input = temp_dir("seq-in");
    let output = temp_dir("seq-out");
    std::fs::write(input.join("p.png"), build_photo((300, 200))).expect("photo");
    let target = output.join(default_out_name("p"));
    let sentinel = write_sentinel(&target);

    let tpl = load_fixture_template("classic-white-bottom-param");
    let outcome = run_batch_export(
        &input,
        &output,
        std::slice::from_ref(&tpl),
        &one_size("orig", None),
        "{name}_{tpl}_{size}",
        ConflictPolicy::Sequence,
        &cli_opts(),
    )
    .expect("export runs");

    assert_eq!(outcome.renamed, 1);
    assert_eq!(outcome.rows[0].status, "renamed");
    let renamed = output.join("p_classic-white-bottom-param_orig-2.jpg");
    assert!(renamed.exists(), "first suffix must be -2 (web parity)");
    assert!(
        !output
            .join("p_classic-white-bottom-param_orig-3.jpg")
            .exists(),
        "no extra suffixes"
    );
    assert_eq!(
        std::fs::read(&target).unwrap(),
        sentinel,
        "sequence must not touch the pre-existing file"
    );
    // The renamed output is a real render (decodable jpeg).
    let bytes = std::fs::read(&renamed).unwrap();
    let img = image::load_from_memory(&bytes).expect("renamed output decodes");
    assert!(img.width() > 0 && img.height() > 0);

    let _ = std::fs::remove_dir_all(&input);
    let _ = std::fs::remove_dir_all(&output);
}

#[test]
fn conflict_overwrite_replaces_bytes() {
    let input = temp_dir("over-in");
    let output = temp_dir("over-out");
    std::fs::write(input.join("p.png"), build_photo((300, 200))).expect("photo");
    let target = output.join(default_out_name("p"));
    write_sentinel(&target);

    let tpl = load_fixture_template("classic-white-bottom-param");
    let outcome = run_batch_export(
        &input,
        &output,
        std::slice::from_ref(&tpl),
        &one_size("orig", None),
        "{name}_{tpl}_{size}",
        ConflictPolicy::Overwrite,
        &cli_opts(),
    )
    .expect("export runs");

    assert_eq!(outcome.rendered, 1);
    assert_eq!(outcome.rows[0].status, "rendered");
    let bytes = std::fs::read(&target).unwrap();
    assert_ne!(
        bytes,
        b"DO NOT TOUCH - pre-existing export".to_vec(),
        "overwrite must replace the sentinel"
    );
    image::load_from_memory(&bytes).expect("overwritten output decodes as jpeg");

    let _ = std::fs::remove_dir_all(&input);
    let _ = std::fs::remove_dir_all(&output);
}

// ------------------------------------------------------ ③ two size legs

#[test]
fn size_legs_orig_and_2k_render_different_long_edges() {
    let input = temp_dir("legs-in");
    let output = temp_dir("legs-out");
    // Long edge 3000 > 2048 so the 2K leg must actually downscale.
    std::fs::write(input.join("big.png"), build_photo((3000, 2000))).expect("photo");

    let tpl = load_fixture_template("classic-white-bottom-param");
    let opts = cli_opts();
    let sizes = vec![
        SizeSpec {
            label: "orig".to_string(),
            max_edge: None,
        },
        SizeSpec {
            label: "2K".to_string(),
            max_edge: Some(2048),
        },
    ];
    let outcome = run_batch_export(
        &input,
        &output,
        std::slice::from_ref(&tpl),
        &sizes,
        "{name}_{size}",
        ConflictPolicy::Skip,
        &opts,
    )
    .expect("export runs");

    assert_eq!(outcome.rendered, 2, "both legs render");
    let orig_path = output.join("big_orig.jpg");
    let k2_path = output.join("big_2K.jpg");
    assert!(orig_path.exists() && k2_path.exists());

    let orig = image::load_from_memory(&std::fs::read(&orig_path).unwrap()).unwrap();
    let k2 = image::load_from_memory(&std::fs::read(&k2_path).unwrap()).unwrap();
    let long = |im: &image::DynamicImage| im.width().max(im.height());
    // Engine contract: `max_edge` bounds the DECODED PHOTO long edge; the
    // template canvas (whitespace/border) is composed around it afterwards,
    // so a "2K" leg can legitimately exceed 2048 on the canvas — exactly
    // like the web export preset (same render path). The authoritative
    // check is equality with the direct single-render path below.
    assert!(
        long(&k2) < long(&orig),
        "the 2K leg must downscale ({} < {})",
        long(&k2),
        long(&orig)
    );
    assert!(long(&orig) > 2048, "the orig leg keeps full resolution");

    // Cross-check against the direct single-render path: same options,
    // same dimensions — the batch legs apply max_edge identically.
    let direct_orig =
        render(&std::fs::read(input.join("big.png")).unwrap(), &tpl, &opts).expect("direct render");
    let direct_2k = render(
        &std::fs::read(input.join("big.png")).unwrap(),
        &tpl,
        &RenderOptions {
            max_edge: Some(2048),
            ..opts.clone()
        },
    )
    .expect("direct render 2k");
    let dims = |b: &[u8]| image::load_from_memory(b).unwrap().dimensions();
    assert_eq!(dims(&direct_orig), orig.dimensions());
    assert_eq!(dims(&direct_2k), k2.dimensions());

    let _ = std::fs::remove_dir_all(&input);
    let _ = std::fs::remove_dir_all(&output);
}

// --------------------------------------------------- ④ failure + resume

#[test]
fn failed_row_is_retried_on_resume_rerun() {
    let input = temp_dir("resume-in");
    let output = temp_dir("resume-out");
    std::fs::write(input.join("a_ok.png"), build_photo((300, 200))).expect("a");
    std::fs::write(input.join("b_broken.png"), b"not an image at all").expect("b");
    std::fs::write(input.join("c_ok.png"), build_photo((320, 200))).expect("c");

    let tpl = load_fixture_template("classic-white-bottom-param");
    let common = (
        &input,
        &output,
        std::slice::from_ref(&tpl),
        one_size("orig", None),
        "{name}_{tpl}_{size}",
        ConflictPolicy::Skip,
        cli_opts(),
    );
    let first = run_batch_export(
        common.0, common.1, common.2, &common.3, common.4, common.5, &common.6,
    )
    .expect("export runs");
    assert_eq!(first.rows.len(), 3);
    assert_eq!(first.failed, 1);
    assert_eq!(first.rendered, 2, "the two good photos still render");
    assert_eq!(
        first.rows[1].status, "failed",
        "sorted order puts b in the middle"
    );
    assert!(
        first.rows[1].reason.contains("image"),
        "failure carries a reason"
    );
    assert!(
        !output.join(default_out_name("b_broken")).exists(),
        "a failed row must not leave an output"
    );

    // Repair the broken file (content rewrite, not a delete) and rerun the
    // SAME command: the two previous outputs are skipped, the previously
    // failed row is retried and now succeeds — that is the resume story.
    std::fs::write(input.join("b_broken.png"), build_photo((310, 200))).expect("repair");
    let second = run_batch_export(
        common.0, common.1, common.2, &common.3, common.4, common.5, &common.6,
    )
    .expect("rerun");
    assert_eq!(
        second.skipped, 2,
        "existing outputs are skipped, not re-rendered"
    );
    assert_eq!(second.rendered, 1, "only the previously failed row renders");
    assert_eq!(second.failed, 0);
    for name in ["a_ok", "b_broken", "c_ok"] {
        assert!(
            output.join(default_out_name(name)).exists(),
            "{name} output present after resume"
        );
    }

    let _ = std::fs::remove_dir_all(&input);
    let _ = std::fs::remove_dir_all(&output);
}

// ------------------------------------------------------- ⑤ CSV report

#[test]
fn csv_report_rows_quoting_and_hash() {
    let input = temp_dir("csv-in");
    let output = temp_dir("csv-out");
    std::fs::write(input.join("a.png"), build_photo((300, 200))).expect("a");
    // A comma in the name exercises RFC-4180 quoting.
    std::fs::write(input.join("b,2.png"), build_photo((300, 200))).expect("b");

    let tpl = load_fixture_template("classic-white-bottom-param");
    let sizes = vec![SizeSpec {
        label: "orig".to_string(),
        max_edge: None,
    }];
    let outcome = run_batch_export(
        &input,
        &output,
        std::slice::from_ref(&tpl),
        &sizes,
        "{name}_{size}",
        ConflictPolicy::Skip,
        &cli_opts(),
    )
    .expect("export runs");
    assert_eq!(outcome.rows.len(), 2);

    let report = temp_dir("csv-report");
    let path = report.join("matrix.csv");
    write_csv_report(&path, &outcome).expect("csv write");
    let raw = std::fs::read_to_string(&path).unwrap();
    let mut lines = raw.lines();
    assert_eq!(
        lines.next().unwrap(),
        "photo,template,template_name,size,output,status,width,height,bytes,sha256,reason"
    );
    let rows: Vec<&str> = lines.collect();
    assert_eq!(rows.len(), 2, "one CSV row per decision");
    assert!(
        rows.iter().any(|r| r.contains("\"b,2.png\"")),
        "comma-bearing photo name must be quoted: {rows:?}"
    );
    for row in &rows {
        let cols = split_csv_line(row);
        assert_eq!(cols.len(), 11, "11 columns per row: {row}");
        assert_eq!(cols[5], "rendered");
        let w: u32 = cols[6].parse().unwrap();
        let h: u32 = cols[7].parse().unwrap();
        assert!(w > 0 && h > 0, "dimensions recorded");
        assert_eq!(cols[9].len(), 64, "sha256 column is a full hex digest");
    }

    let _ = std::fs::remove_dir_all(&input);
    let _ = std::fs::remove_dir_all(&output);
    let _ = std::fs::remove_dir_all(&report);
}
