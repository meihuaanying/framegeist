use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use clap::Parser;
use framegeist_cli::batch::run_batch;
use framegeist_core::{
    load_template, probe_exif, render_with_report, Error, OutputFormat, RenderOptions, Sampling,
    Template,
};
use sha2::{Digest, Sha256};

#[derive(Parser, Debug)]
#[command(name = "framegeist", version, about = "FrameGeist photo frame engine")]
struct Args {
    #[command(subcommand)]
    cmd: Cmd,
    /// Assets directory. Highest layer of the four-layer config resolution
    /// (CLI > env FRAMEGEIST_ASSETS_DIR > framegeist.json > builtin default
    /// "templates/assets"); see docs/CONFIG-PRECEDENCE.md.
    #[arg(long, global = true)]
    assets_dir: Option<PathBuf>,
    /// Keep GPS coordinates in exported EXIF (PRD B3: off by default).
    /// Also settable via env FRAMEGEIST_KEEP_GPS or framegeist.json.
    #[arg(long = "keep-gps", global = true)]
    keep_gps: bool,
    /// v0.5.0: use the legacy ab_glyph text renderer (regression/parity).
    /// Also settable via env FRAMEGEIST_LEGACY_TEXT_RENDERER or framegeist.json.
    #[arg(long = "legacy-text-renderer", global = true)]
    legacy_text_renderer: bool,
}

#[derive(clap::Subcommand, Debug)]
enum Cmd {
    /// Render a single photo with a template.
    Render {
        photo: PathBuf,
        #[arg(long = "template")]
        template: String,
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long = "format", default_value = "jpeg")]
        format: String,
        #[arg(long)]
        preview: bool,
        #[arg(long = "max-edge")]
        max_edge: Option<u32>,
        #[arg(long)]
        aspect: Option<String>,
        #[arg(long)]
        background: Option<String>,
        #[arg(long = "bg-color")]
        bg_color: Option<String>,
        #[arg(long = "flip-h")]
        flip_h: bool,
        #[arg(long = "flip-v")]
        flip_v: bool,
        #[arg(long = "no-logo")]
        no_logo: bool,
        #[arg(long)]
        font: Option<String>,
    },
    /// Print editor layer bounding boxes as JSON (v0.8 typography QA).
    Boxes {
        photo: PathBuf,
        #[arg(long = "template")]
        template: String,
    },
    /// Render a directory of photos; existing outputs are never overwritten.
    Batch {
        dir: PathBuf,
        #[arg(long = "template")]
        template: String,
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long = "format", default_value = "jpeg")]
        format: String,
    },
    /// Batch export across templates × sizes with naming tokens and an
    /// explicit conflict policy (v1.0.0 web-parity batch naming: tokens
    /// {name} {tpl} {tplName} {date} {seq} {size} {fmt}; default policy
    /// `skip` never touches existing outputs and is never silent).
    BatchExport {
        dir: PathBuf,
        /// Comma-separated template ids, or `all` for every template under
        /// the assets/template directory.
        #[arg(long = "templates", value_delimiter = ',', required = true)]
        templates: Vec<String>,
        #[arg(short, long)]
        output: PathBuf,
        /// Comma-separated sizes: orig | 2k | 4k | 6k | <px> (long edge).
        #[arg(long = "sizes", default_value = "orig")]
        sizes: String,
        /// Output name pattern; tokens {name} {tpl} {tplName} {date} {seq}
        /// {size} {fmt}. The container extension is appended unless the
        /// pattern already ends in `.{fmt}`.
        #[arg(long = "naming", default_value = "{name}_{tpl}_{size}")]
        naming: String,
        /// Policy when the expanded name exists: skip (default; keeps the
        /// existing file, reports every skip) | sequence (stem-2.ext, …) |
        /// overwrite (explicitly replace).
        #[arg(long = "conflict", default_value = "skip")]
        conflict: String,
        #[arg(long = "format", default_value = "jpeg")]
        format: String,
        /// Write a CSV manifest (one row per decision) to this path.
        #[arg(long = "report")]
        report: Option<PathBuf>,
    },
    /// Render a collage from multiple photos using a grid layout (PRD C5).
    Collage {
        photos: Vec<PathBuf>,
        #[arg(long = "layout")]
        layout: String,
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long = "format", default_value = "jpeg")]
        format: String,
    },
    /// Export a template as a portable .fgt package (PRD E1).
    TemplateExport {
        #[arg(long = "template")]
        template: String,
        #[arg(short, long)]
        output: PathBuf,
    },
    /// Import a .fgt package; rejects anything failing sandbox validation (PRD E2).
    TemplateImport {
        file: PathBuf,
        #[arg(long = "dir", default_value = "templates")]
        dir: PathBuf,
        #[arg(long)]
        force: bool,
    },
    /// Print EXIF metadata of a photo as JSON.
    Probe { photo: PathBuf },
    /// v0.6.0: copy the EXIF block from `from` onto `target` without re-encoding.
    ExifInject {
        target: PathBuf,
        #[arg(long = "from")]
        from: PathBuf,
        #[arg(short, long)]
        output: PathBuf,
    },
    /// v0.6.0: resize a photo to a long-edge bound, carrying EXIF/ICC over.
    PhotoShrink {
        photo: PathBuf,
        #[arg(long = "max-edge", default_value_t = 2560)]
        max_edge: u32,
        #[arg(long, default_value_t = 92)]
        quality: u8,
        #[arg(short, long)]
        output: PathBuf,
    },
    /// Print average luminance/saturation of a photo as JSON (showcase matcher).
    PhotoStats { photo: PathBuf },
    /// List built-in templates.
    Templates,
    /// Compute sha256 of an output file (golden regression helper).
    Hash { file: PathBuf },
    /// Decode an image and hash its RGBA pixels (cross-end pixel gate, PRD N2).
    PixelHash { file: PathBuf },
    /// Decode two images and report the ratio of differing RGBA pixels
    /// (PRD N2 gate: ratio <= 0.1% passes).
    PixelDiff { a: PathBuf, b: PathBuf },
    /// v0.6.0: perceptual fingerprint (dHash 64-bit + mean RGB) as JSON,
    /// used by tools/visual-regression.mjs.
    VisualHash { file: PathBuf },
}

fn find_template_dir() -> PathBuf {
    PathBuf::from("templates")
}

fn resolve_template(spec: &str) -> Result<(Template, String), Error> {
    let path = Path::new(spec);
    if path.exists() {
        let bytes = std::fs::read(path)?;
        return Ok((load_template(&bytes)?, spec.to_string()));
    }
    let dir = find_template_dir();
    let mut matches = Vec::new();
    for entry in walkdir::WalkDir::new(&dir) {
        let entry = entry.map_err(|e| Error::Io(std::io::Error::other(e.to_string())))?;
        if !entry.file_type().is_file() {
            continue;
        }
        if entry.path().extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let bytes = std::fs::read(entry.path())?;
        if let Ok(t) = load_template(&bytes) {
            if t.meta.id == spec {
                matches.push((t, entry.path().display().to_string()));
            }
        }
    }
    match matches.len() {
        0 => Err(Error::TemplateJson(format!(
            "template id {spec:?} not found under {}",
            dir.display()
        ))),
        1 => Ok(matches.remove(0)),
        _ => Err(Error::TemplateJson(format!(
            "template id {spec:?} is ambiguous: {} matches",
            matches.len()
        ))),
    }
}

/// Resolve the `--templates` list: `all` expands to every loadable template
/// under the template directory (sorted by id for stable runs); anything
/// else goes through the usual id-or-path resolution.
fn resolve_template_list(specs: &[String]) -> Result<Vec<Template>, Error> {
    if specs.len() == 1 && specs[0] == "all" {
        let mut tpls = Vec::new();
        for entry in walkdir::WalkDir::new(find_template_dir()) {
            let entry = entry.map_err(|e| Error::Io(std::io::Error::other(e.to_string())))?;
            if entry.path().extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let bytes = std::fs::read(entry.path())?;
            if let Ok(t) = load_template(&bytes) {
                tpls.push(t);
            }
        }
        tpls.sort_by(|a, b| a.meta.id.cmp(&b.meta.id));
        return Ok(tpls);
    }
    specs
        .iter()
        .map(|s| resolve_template(s).map(|(t, _)| t))
        .collect()
}

fn parse_format(s: &str) -> Result<OutputFormat, Error> {
    match s {
        "jpeg" | "jpg" => Ok(OutputFormat::Jpeg),
        "png" => Ok(OutputFormat::Png),
        // v0.6.0 Q10: image 0.25 encoders (AVIF lossy pure Rust, WebP lossless).
        "avif" => Ok(OutputFormat::Avif),
        "webp" => Ok(OutputFormat::Webp),
        other => Err(Error::Encode(format!(
            "unsupported output format {other:?}"
        ))),
    }
}

// FG-②: `format_extension` / `photo_files` / the batch loop moved to
// `batch.rs` (shared by the binary and the integration tests).

fn resolve_layout(spec: &str) -> Result<framegeist_core::Layout, Error> {
    let path = Path::new(spec);
    if path.exists() {
        let bytes = std::fs::read(path)?;
        return framegeist_core::load_layout(&bytes);
    }
    let dir = PathBuf::from("templates/layouts");
    let mut found = None;
    for entry in walkdir::WalkDir::new(&dir) {
        let entry = entry.map_err(|e| Error::Io(std::io::Error::other(e.to_string())))?;
        if entry.path().extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let bytes = std::fs::read(entry.path())?;
        if let Ok(l) = framegeist_core::load_layout(&bytes) {
            if l.meta.id == spec {
                found = Some(l);
                break;
            }
        }
    }
    found.ok_or_else(|| {
        Error::TemplateJson(format!(
            "layout id {spec:?} not found under {}",
            dir.display()
        ))
    })
}

fn build_opts(args: &Args, format: OutputFormat, preview: bool) -> Result<RenderOptions, Error> {
    // night8b P2: the three global settings flow through the single four-layer
    // resolver (CLI > env > framegeist.json > builtin). A flag that was not
    // passed on the command line is `None` here, so env/file layers still
    // apply; an absent flag never masks them.
    let cli_layer = framegeist_core::config::ConfigLayer {
        assets_dir: args.assets_dir.clone(),
        keep_gps: args.keep_gps.then_some(true),
        legacy_text_renderer: args.legacy_text_renderer.then_some(true),
    };
    let cfg = framegeist_core::config::Config::load(cli_layer).map_err(|e| {
        Error::Io(std::io::Error::other(format!(
            "config resolution failed: {e}"
        )))
    })?;
    for w in &cfg.warnings {
        eprintln!("config warning: {w}");
    }
    let assets_dir = cfg.assets_dir.clone();
    Ok(RenderOptions {
        format,
        sampling: if preview {
            Sampling::Preview
        } else {
            Sampling::Full
        },
        max_edge: if preview { Some(1600) } else { None },
        keep_gps: cfg.keep_gps,
        assets_dir: Some(assets_dir.clone()),
        model_map: framegeist_core::load_model_map(&assets_dir)?,
        legacy_text_renderer: cfg.legacy_text_renderer,
        ..RenderOptions::default()
    })
}

/// Outcome of one CLI invocation; `main` maps it to the process exit code.
/// FG-②: a batch that finished with any failed photo reports `BatchPartial`
/// instead of pretending success.
enum RunOutcome {
    Done,
    /// Batch summary already printed by the command; exit non-zero.
    BatchPartial,
}

fn run(args: &Args) -> Result<RunOutcome, Error> {
    match &args.cmd {
        Cmd::Render {
            photo,
            template,
            output,
            format,
            preview,
            max_edge,
            aspect,
            background,
            bg_color,
            flip_h,
            flip_v,
            no_logo,
            font,
        } => {
            let (tpl, _src) = resolve_template(template)?;
            let bytes = std::fs::read(photo)?;
            let mut opts = build_opts(args, parse_format(format)?, *preview)?;
            if let Some(edge) = max_edge {
                opts.max_edge = Some(*edge);
            }
            let mut over = framegeist_core::TemplateOverrides {
                aspect: aspect.clone(),
                background: background.clone(),
                background_color: bg_color.clone(),
                flip_horizontal: flip_h.then_some(true),
                flip_vertical: flip_v.then_some(true),
                font_family: font.clone(),
                ..framegeist_core::TemplateOverrides::default()
            };
            if *no_logo {
                over.show_logo = Some(false);
            }
            let has_over = over.aspect.is_some()
                || over.background.is_some()
                || over.background_color.is_some()
                || over.flip_horizontal.is_some()
                || over.flip_vertical.is_some()
                || over.font_family.is_some()
                || over.show_logo.is_some();
            if has_over {
                over.validate()?;
                opts.overrides = Some(over);
            }
            // FG-③: render_with_report returns the write-back metadata report,
            // so the CLI no longer re-parses the source photo just to print it.
            let (out, report) = render_with_report(&bytes, &tpl, &opts)?;
            if output.exists() {
                return Err(Error::Io(std::io::Error::other(format!(
                    "refusing to overwrite existing file: {}",
                    output.display()
                ))));
            }
            if let Some(parent) = output.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(output, out)?;
            if let Some(r) = report {
                eprintln!(
                    "metadata report: kept {} field(s); GPS {} (keep_gps={}); serials removed: {}",
                    r.kept,
                    if r.gps_stripped > 0 {
                        format!("stripped {} entr(ies)", r.gps_stripped)
                    } else {
                        "none".into()
                    },
                    r.keep_gps,
                    r.serial_stripped
                );
            }
            Ok(RunOutcome::Done)
        }
        Cmd::Boxes { photo, template } => {
            let (tpl, _src) = resolve_template(template)?;
            let bytes = std::fs::read(photo)?;
            let opts = build_opts(args, OutputFormat::Jpeg, false)?;
            // v0.9.4: one decode returns the frame the boxes were computed in.
            let raw = framegeist_core::boxes::layer_boxes_frame_json(&bytes, &tpl, &opts)?;
            let v = serde_json::from_str::<serde_json::Value>(&raw)
                .map_err(|e| Error::TemplateJson(e.to_string()))?;
            let frame = v["frame"].as_array().cloned().unwrap_or_default();
            let w = frame.first().and_then(|x| x.as_u64()).unwrap_or(0);
            let h = frame.get(1).and_then(|x| x.as_u64()).unwrap_or(0);
            let out = serde_json::json!({
                "canvas": { "w": w, "h": h },
                "boxes": v["boxes"].clone(),
            });
            println!(
                "{}",
                serde_json::to_string_pretty(&out)
                    .map_err(|e| Error::TemplateJson(e.to_string()))?
            );
            Ok(RunOutcome::Done)
        }
        Cmd::Batch {
            dir,
            template,
            output,
            format,
        } => {
            let (tpl, _src) = resolve_template(template)?;
            let opts = build_opts(args, parse_format(format)?, false)?;
            // FG-②: fonts/shaper cold-start once for the whole batch and a
            // broken photo no longer aborts the run — see batch::run_batch.
            let outcome = run_batch(dir, output, &tpl, &opts)?;
            println!("rendered {} photo(s)", outcome.rendered);
            if outcome.gps_stripped > 0 || outcome.serials_stripped > 0 {
                println!(
                    "metadata report: GPS stripped {} entr(ies), serials stripped {} (keep_gps={})",
                    outcome.gps_stripped, outcome.serials_stripped, opts.keep_gps
                );
            }
            println!(
                "batch summary: total={} rendered={} skipped={} failed={}",
                outcome.total, outcome.rendered, outcome.skipped, outcome.failed
            );
            if outcome.failed > 0 {
                eprintln!("failed {}/{} photo(s):", outcome.failed, outcome.total);
                for f in &outcome.failures {
                    eprintln!("  FAILED [{}] {}: {}", f.stage, f.file, f.reason);
                }
                return Ok(RunOutcome::BatchPartial);
            }
            Ok(RunOutcome::Done)
        }
        Cmd::BatchExport {
            dir,
            templates,
            output,
            sizes,
            naming,
            conflict,
            format,
            report,
        } => {
            let tpls = resolve_template_list(templates)?;
            let size_specs = framegeist_cli::batch::parse_sizes(sizes)?;
            let policy = framegeist_cli::batch::ConflictPolicy::parse(conflict)?;
            let opts = build_opts(args, parse_format(format)?, false)?;
            let outcome = framegeist_cli::batch::run_batch_export(
                dir,
                output,
                &tpls,
                &size_specs,
                naming,
                policy,
                &opts,
            )?;
            // One user-visible line per decision row: nothing about the run
            // is silent (rendered / renamed / skipped / failed all print).
            for row in &outcome.rows {
                if row.status == "failed" {
                    println!(
                        "[{}] {} {} {} -> {} : {}",
                        row.status, row.template, row.size, row.photo, row.output, row.reason
                    );
                } else {
                    println!(
                        "[{}] {} {} {} -> {} ({}x{}, {} B)",
                        row.status,
                        row.template,
                        row.size,
                        row.photo,
                        row.output,
                        row.width,
                        row.height,
                        row.bytes
                    );
                }
            }
            println!(
                "export summary: total={} rendered={} renamed={} skipped={} failed={} (conflict={}, sizes={})",
                outcome.rows.len(),
                outcome.rendered,
                outcome.renamed,
                outcome.skipped,
                outcome.failed,
                policy.as_str(),
                size_specs
                    .iter()
                    .map(|s| s.label.as_str())
                    .collect::<Vec<_>>()
                    .join("+")
            );
            if outcome.gps_stripped > 0 || outcome.serials_stripped > 0 {
                println!(
                    "metadata report: GPS stripped {} entr(ies), serials stripped {} (keep_gps={})",
                    outcome.gps_stripped, outcome.serials_stripped, opts.keep_gps
                );
            }
            if let Some(path) = report {
                framegeist_cli::batch::write_csv_report(path, &outcome)?;
                println!("report: {}", path.display());
            }
            // FG-② exit-code policy: only failed rows make the run exit
            // non-zero. Skips and renames are not failures — callers audit
            // them via the summary line and the --report CSV.
            if outcome.failed > 0 {
                eprintln!(
                    "failed {}/{} export row(s)",
                    outcome.failed,
                    outcome.rows.len()
                );
                return Ok(RunOutcome::BatchPartial);
            }
            Ok(RunOutcome::Done)
        }
        Cmd::Collage {
            photos,
            layout,
            output,
            format,
        } => {
            if photos.is_empty() {
                return Err(Error::Image("collage needs photo arguments".into()));
            }
            let lay = resolve_layout(layout)?;
            let opts = build_opts(args, parse_format(format)?, false)?;
            let mut loaded = Vec::new();
            for p in photos {
                loaded.push(std::fs::read(p)?);
            }
            let refs: Vec<&[u8]> = loaded.iter().map(|v| v.as_slice()).collect();
            let out = framegeist_core::render_collage(&refs, &lay, &opts)?;
            if output.exists() {
                return Err(Error::Io(std::io::Error::other(format!(
                    "refusing to overwrite existing file: {}",
                    output.display()
                ))));
            }
            if let Some(parent) = output.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(output, out)?;
            if let Some(r) = framegeist_core::metadata_report(
                loaded.first().map(|v| v.as_slice()).unwrap_or(&[]),
                opts.keep_gps,
            )? {
                eprintln!(
                    "metadata report (first photo): kept {} field(s); GPS stripped {}; serials stripped {}",
                    r.kept, r.gps_stripped, r.serial_stripped
                );
            }
            Ok(RunOutcome::Done)
        }
        Cmd::TemplateExport { template, output } => {
            let (tpl, src) = resolve_template(template)?;
            if output.exists() {
                return Err(Error::Io(std::io::Error::other(format!(
                    "refusing to overwrite existing file: {}",
                    output.display()
                ))));
            }
            if let Some(parent) = output.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let file = std::fs::File::create(output)?;
            let mut zip = zip::ZipWriter::new(file);
            let opts: zip::write::FileOptions<'_, ()> = zip::write::FileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zip.start_file("manifest.json", opts)
                .map_err(|e| Error::Encode(e.to_string()))?;
            zip.write_all(
                serde_json::to_string_pretty(&serde_json::json!({
                    "formatVersion": 1,
                    "kind": "framegeist-template",
                    "templateId": tpl.meta.id,
                }))
                .map_err(|e| Error::TemplateJson(e.to_string()))?
                .as_bytes(),
            )?;
            zip.start_file("template.json", opts)
                .map_err(|e| Error::Encode(e.to_string()))?;
            let raw = std::fs::read(&src)?;
            zip.write_all(&raw)?;
            zip.finish().map_err(|e| Error::Encode(e.to_string()))?;
            Ok(RunOutcome::Done)
        }
        Cmd::TemplateImport { file, dir, force } => {
            let f = std::fs::File::open(file)?;
            let mut zip = zip::ZipArchive::new(f)
                .map_err(|e| Error::TemplateJson(format!("not a valid .fgt zip: {e}")))?;
            let raw = {
                let mut entry = zip
                    .by_name("template.json")
                    .map_err(|e| Error::TemplateJson(format!(".fgt missing template.json: {e}")))?;
                let mut buf = Vec::new();
                std::io::Read::read_to_end(&mut entry, &mut buf)?;
                buf
            };
            // Mandatory C2 sandbox + schema validation BEFORE anything is
            // written to disk (PRD E2); errors are field-level.
            let tpl = load_template(&raw)?;
            let target = dir.join(format!("{}.json", tpl.meta.id));
            if target.exists() && !force {
                return Err(Error::TemplateJson(format!(
                    "template id {:?} already exists at {} (use --force to replace)",
                    tpl.meta.id,
                    target.display()
                )));
            }
            std::fs::create_dir_all(dir)?;
            std::fs::write(&target, &raw)?;
            println!("imported {} -> {}", tpl.meta.id, target.display());
            Ok(RunOutcome::Done)
        }
        Cmd::Probe { photo } => {
            let bytes = std::fs::read(photo)?;
            let info = probe_exif(&bytes)?;
            println!(
                "{}",
                serde_json::to_string_pretty(&info).map_err(|e| Error::Exif(e.to_string()))?
            );
            Ok(RunOutcome::Done)
        }
        Cmd::ExifInject {
            target,
            from,
            output,
        } => {
            let target_bytes = std::fs::read(target)?;
            let source_bytes = std::fs::read(from)?;
            let out = framegeist_core::inject_exif(&target_bytes, &source_bytes)?;
            std::fs::write(output, &out)?;
            let info = probe_exif(&out)?;
            println!(
                "exif-inject: {} <- {} ({} bytes); model={:?} lens={:?} focal={:?}",
                output.display(),
                from.display(),
                out.len(),
                info.model,
                info.lens,
                info.focal_mm
            );
            Ok(RunOutcome::Done)
        }
        Cmd::PhotoShrink {
            photo,
            max_edge,
            quality,
            output,
        } => {
            let bytes = std::fs::read(photo)?;
            let out = framegeist_core::shrink_jpeg(&bytes, *max_edge, *quality)?;
            std::fs::write(output, &out)?;
            let dims = image::image_dimensions(output).map_err(|e| Error::Image(e.to_string()))?;
            let info = probe_exif(&out)?;
            println!(
                "photo-shrink: {} -> {} ({}x{}, {} bytes, q{}); model={:?}",
                photo.display(),
                output.display(),
                dims.0,
                dims.1,
                out.len(),
                quality,
                info.model
            );
            Ok(RunOutcome::Done)
        }
        Cmd::PhotoStats { photo } => {
            let bytes = std::fs::read(photo)?;
            let img = image::load_from_memory(&bytes)
                .map_err(|e| Error::Image(e.to_string()))?
                .to_rgb8();
            let (w, h) = img.dimensions();
            let step = (w.max(h) / 256).max(1);
            let (mut sum_l, mut sum_s, mut n) = (0f64, 0f64, 0f64);
            let mut y = 0;
            while y < h {
                let mut x = 0;
                while x < w {
                    let p = img.get_pixel(x, y).0;
                    let (r, g, b) = (
                        p[0] as f64 / 255.0,
                        p[1] as f64 / 255.0,
                        p[2] as f64 / 255.0,
                    );
                    let max = r.max(g).max(b);
                    let min = r.min(g).min(b);
                    sum_l += 0.2126 * r + 0.7152 * g + 0.0722 * b;
                    sum_s += if max <= 0.0 { 0.0 } else { (max - min) / max };
                    n += 1.0;
                    x += step;
                }
                y += step;
            }
            println!(
                "{}",
                serde_json::json!({
                    "width": w,
                    "height": h,
                    "luminance": sum_l / n.max(1.0),
                    "saturation": sum_s / n.max(1.0),
                })
            );
            Ok(RunOutcome::Done)
        }
        Cmd::Templates => {
            for entry in walkdir::WalkDir::new(find_template_dir()) {
                let entry = entry.map_err(|e| Error::Io(std::io::Error::other(e.to_string())))?;
                if entry.path().extension().and_then(|e| e.to_str()) != Some("json") {
                    continue;
                }
                let bytes = std::fs::read(entry.path())?;
                if let Ok(t) = load_template(&bytes) {
                    println!("{}\t{}\t{}", t.meta.id, t.meta.category, t.meta.name);
                }
            }
            Ok(RunOutcome::Done)
        }
        Cmd::Hash { file } => {
            let bytes = std::fs::read(file)?;
            let digest = Sha256::digest(&bytes);
            println!("{}", hex::encode(digest));
            Ok(RunOutcome::Done)
        }
        Cmd::PixelHash { file } => {
            let bytes = std::fs::read(file)?;
            let img = image::load_from_memory(&bytes)
                .map_err(|e| Error::Image(e.to_string()))?
                .to_rgba8();
            let digest = Sha256::digest(img.as_raw());
            println!("{}", hex::encode(digest));
            Ok(RunOutcome::Done)
        }
        Cmd::VisualHash { file } => {
            let img = image::load_from_memory(&std::fs::read(file)?)
                .map_err(|e| Error::Image(e.to_string()))?
                .to_rgba8();
            // dHash: 9x8 grayscale grid, bit set when the left pixel is darker.
            let small = image::imageops::resize(&img, 9, 8, image::imageops::FilterType::Triangle);
            let mut bits: u64 = 0;
            for y in 0..8u32 {
                for x in 0..8u32 {
                    let l = small.get_pixel(x, y).0;
                    let r = small.get_pixel(x + 1, y).0;
                    let gl = 299 * l[0] as u32 + 587 * l[1] as u32 + 114 * l[2] as u32;
                    let gr = 299 * r[0] as u32 + 587 * r[1] as u32 + 114 * r[2] as u32;
                    if gl > gr {
                        bits |= 1 << (y * 8 + x);
                    }
                }
            }
            let n = (img.width() as u64) * (img.height() as u64);
            let mut sums = [0u64; 3];
            for px in img.pixels() {
                sums[0] += px.0[0] as u64;
                sums[1] += px.0[1] as u64;
                sums[2] += px.0[2] as u64;
            }
            let mean = [
                sums[0] as f64 / n as f64,
                sums[1] as f64 / n as f64,
                sums[2] as f64 / n as f64,
            ];
            println!(
                "{{\"dhash\":\"{:016x}\",\"mean\":[{:.3},{:.3},{:.3}],\"width\":{},\"height\":{}}}",
                bits,
                mean[0],
                mean[1],
                mean[2],
                img.width(),
                img.height()
            );
            Ok(RunOutcome::Done)
        }
        Cmd::PixelDiff { a, b } => {
            let ia = image::load_from_memory(&std::fs::read(a)?)
                .map_err(|e| Error::Image(e.to_string()))?
                .to_rgba8();
            let ib = image::load_from_memory(&std::fs::read(b)?)
                .map_err(|e| Error::Image(e.to_string()))?
                .to_rgba8();
            if ia.dimensions() != ib.dimensions() {
                let (aw, ah) = ia.dimensions();
                let (bw, bh) = ib.dimensions();
                println!("mismatched-dimensions {aw}x{ah} vs {bw}x{bh}");
                return Ok(RunOutcome::Done);
            }
            let total = ia.as_raw().len() / 4;
            let mut diff = 0usize;
            for (pa, pb) in ia
                .as_raw()
                .as_chunks::<4>()
                .0
                .iter()
                .zip(ib.as_raw().as_chunks::<4>().0.iter())
            {
                if pa[..3] != pb[..3] {
                    diff += 1;
                }
            }
            println!(
                "diff={diff} total={total} ratio={:.6}",
                diff as f64 / total.max(1) as f64
            );
            Ok(RunOutcome::Done)
        }
    }
}

fn main() -> ExitCode {
    let args = Args::parse();
    match run(&args) {
        Ok(RunOutcome::Done) => ExitCode::SUCCESS,
        // FG-② exit-code policy: a batch with ANY failed photo exits
        // non-zero (the per-file failure list goes to stderr) so callers
        // cannot mistake a partial run for a clean one.
        Ok(RunOutcome::BatchPartial) => ExitCode::FAILURE,
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}
