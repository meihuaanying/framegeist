//! FG-② batch rendering.
//!
//! Two fixes over the old inline loop in `main.rs`:
//! * fonts (`FontBook`) and the cosmic-text `Shaper` are cold-started once
//!   per batch, not once per photo — a 200-photo run no longer re-parses the
//!   font directory 200 times;
//! * a single broken photo no longer aborts the whole run: every fallible
//!   step is recorded per photo into [`BatchOutcome::failures`] and the loop
//!   keeps going. The caller (`main.rs`) prints the summary and decides the
//!   exit code.

use std::path::Path;

use sha2::{Digest, Sha256};

use framegeist_core::text::FontBook;
use framegeist_core::text_shape::Shaper;
use framegeist_core::{render_with_report, Error, OutputFormat, RenderOptions, Template};

/// One per-photo failure: which file, which stage, and why.
#[derive(Debug, Clone)]
pub struct BatchFailure {
    pub file: String,
    pub stage: &'static str,
    pub reason: String,
}

/// Summary of one batch run (FG-②): the caller decides the exit code.
#[derive(Debug, Clone, Default)]
pub struct BatchOutcome {
    /// Photos discovered in the input directory.
    pub total: usize,
    /// Successfully rendered and written.
    pub rendered: usize,
    /// Skipped because the output file already exists.
    pub skipped: usize,
    /// Failed (details in `failures`).
    pub failed: usize,
    pub failures: Vec<BatchFailure>,
    pub gps_stripped: usize,
    pub serials_stripped: usize,
}

/// Walk `dir` (non-recursive) and render every photo with `template` into
/// `output`. Setup failures (unreadable input directory, font errors) still
/// return `Err`; per-photo failures are collected instead of aborting.
pub fn run_batch(
    dir: &Path,
    output: &Path,
    template: &Template,
    opts: &RenderOptions,
) -> Result<BatchOutcome, Error> {
    std::fs::create_dir_all(output)?;
    let photos = photo_files(dir)?;

    // FG-②: cold-start fonts once per batch, not once per photo. A caller
    // that already supplies `opts.fonts` (WASM/desktop shells) is respected.
    let batch_opts = cold_start(opts)?;

    let mut outcome = BatchOutcome {
        total: photos.len(),
        ..BatchOutcome::default()
    };
    for photo in photos {
        let name = match photo.file_name().and_then(|n| n.to_str()) {
            Some(n) => n.to_string(),
            None => {
                outcome.failed += 1;
                outcome.failures.push(BatchFailure {
                    file: photo.display().to_string(),
                    stage: "name",
                    reason: "bad file name".into(),
                });
                continue;
            }
        };
        let mut out_name = name.clone();
        if let Some(ext) = format_extension(batch_opts.format) {
            let stem = out_name
                .split_once('.')
                .map(|(s, _)| s.to_string())
                .unwrap_or(out_name.clone());
            out_name = format!("{stem}.{ext}");
        }
        let out_path = output.join(&out_name);
        if out_path.exists() {
            eprintln!("skip existing {}", out_path.display());
            outcome.skipped += 1;
            continue;
        }
        match render_one(&name, &photo, &out_path, template, &batch_opts) {
            Ok((gps, serials)) => {
                outcome.gps_stripped += gps;
                outcome.serials_stripped += serials;
                outcome.rendered += 1;
            }
            Err(failure) => {
                outcome.failed += 1;
                outcome.failures.push(failure);
            }
        }
    }
    Ok(outcome)
}

/// Render one photo end-to-end: read → render (with the FG-③ single-parse
/// metadata report) → write. Returns the metadata counters on success, or
/// the failing stage + reason. Nothing is written when any earlier step
/// fails (FG-② isolation).
fn render_one(
    name: &str,
    photo: &Path,
    out_path: &Path,
    template: &Template,
    opts: &RenderOptions,
) -> Result<(usize, usize), BatchFailure> {
    let fail = |stage: &'static str, reason: String| BatchFailure {
        file: name.to_string(),
        stage,
        reason,
    };
    let bytes = std::fs::read(photo).map_err(|e| fail("read", e.to_string()))?;
    let (out, report) =
        render_with_report(&bytes, template, opts).map_err(|e| fail("render", e.to_string()))?;
    let (gps, serials) = report.map_or((0, 0), |r| (r.gps_stripped, r.serial_stripped));
    std::fs::write(out_path, out).map_err(|e| fail("write", e.to_string()))?;
    Ok((gps, serials))
}

/// Output extension for batch naming. PNG keeps the legacy behaviour of
/// preserving the source file name (pre-v0.6.0 compat); the new formats get
/// their real container extension.
fn format_extension(format: OutputFormat) -> Option<&'static str> {
    match format {
        OutputFormat::Jpeg => Some("jpg"),
        OutputFormat::Avif => Some("avif"),
        OutputFormat::Webp => Some("webp"),
        OutputFormat::Png => None,
    }
}

fn photo_files(dir: &Path) -> Result<Vec<std::path::PathBuf>, Error> {
    let mut files = Vec::new();
    for entry in walkdir::WalkDir::new(dir).max_depth(1) {
        let entry = entry.map_err(|e| Error::Io(std::io::Error::other(e.to_string())))?;
        if !entry.file_type().is_file() {
            continue;
        }
        let ext = entry
            .path()
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase());
        if matches!(
            ext.as_deref(),
            Some("jpg") | Some("jpeg") | Some("png") | Some("webp") | Some("tif") | Some("tiff")
        ) {
            files.push(entry.path().to_path_buf());
        }
    }
    files.sort();
    Ok(files)
}

// ---------------------------------------------------------------- v1.0.0 P2
// Batch export: templates × sizes × photos with naming tokens and an
// explicit conflict policy. Semantics are the CLI counterpart of the web
// batch naming dialog (`web/app.js` `buildExportName` / `conflictName`,
// v1.0.0 P2): same token set, same illegal-character folding, same
// `stem-2.ext` sequence naming.

/// Cold-start fonts + shaper once per run. A caller that already supplies
/// `opts.fonts` (WASM/desktop shells) is respected. Shared by the legacy
/// `run_batch` loop and [`run_batch_export`].
fn cold_start(opts: &RenderOptions) -> Result<RenderOptions, Error> {
    let mut batch_opts = opts.clone();
    if batch_opts.fonts.is_none() {
        if let Some(assets) = batch_opts.assets_dir.clone() {
            batch_opts.fonts = Some(FontBook::load(&assets.join("fonts"))?);
        }
    }
    if !batch_opts.legacy_text_renderer && batch_opts.shaper.is_none() {
        if let Some(book) = batch_opts.fonts.as_ref() {
            batch_opts.shaper = Some(std::sync::Arc::new(std::sync::Mutex::new(Shaper::new(
                book,
            ))));
        }
    }
    Ok(batch_opts)
}

/// Container extension for every format. Unlike [`format_extension`] (the
/// legacy PNG behaviour of keeping the source file name), token naming
/// always appends a real extension — web parity (`EXPORT_FORMATS`).
fn container_extension(format: OutputFormat) -> &'static str {
    match format {
        OutputFormat::Jpeg => "jpg",
        OutputFormat::Png => "png",
        OutputFormat::Avif => "avif",
        OutputFormat::Webp => "webp",
    }
}

/// What to do when the expanded output name already exists on disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictPolicy {
    /// Never touch existing bytes: the row is counted `skipped` (stderr
    /// line + summary + report row). Default. Skips are NOT failures —
    /// the exit code stays 0 when nothing else failed.
    Skip,
    /// Pick the next free `stem-2.ext`, `stem-3.ext`, … (web "sequence").
    /// The pre-existing file is never modified.
    Sequence,
    /// Replace the existing file (only ever happens when explicitly asked).
    Overwrite,
}

impl ConflictPolicy {
    pub fn parse(s: &str) -> Result<Self, Error> {
        match s {
            "skip" => Ok(ConflictPolicy::Skip),
            "sequence" => Ok(ConflictPolicy::Sequence),
            "overwrite" => Ok(ConflictPolicy::Overwrite),
            other => Err(Error::Encode(format!(
                "unknown conflict policy {other:?} (expected skip|sequence|overwrite)"
            ))),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            ConflictPolicy::Skip => "skip",
            ConflictPolicy::Sequence => "sequence",
            ConflictPolicy::Overwrite => "overwrite",
        }
    }
}

/// One size leg of a batch export: a stable `{size}` label + an optional
/// long-edge bound (`None` = full resolution).
#[derive(Debug, Clone)]
pub struct SizeSpec {
    pub label: String,
    pub max_edge: Option<u32>,
}

impl SizeSpec {
    /// `orig` | `2k` | `4k` | `6k` | `<px>` (case-insensitive). The preset
    /// thresholds mirror the web export presets (`sizeLabel`: 6144/3840/2048).
    pub fn parse(s: &str) -> Result<Self, Error> {
        let t = s.trim().to_ascii_lowercase();
        let (label, max_edge) = match t.as_str() {
            "orig" | "original" => ("orig".to_string(), None),
            "2k" => ("2K".to_string(), Some(2048)),
            "4k" => ("4K".to_string(), Some(3840)),
            "6k" => ("6K".to_string(), Some(6144)),
            _ => {
                let n: u32 = t.parse().map_err(|_| {
                    Error::Encode(format!("unknown size {s:?} (expected orig|2k|4k|6k|<px>)"))
                })?;
                if n == 0 {
                    return Err(Error::Encode(
                        "size 0 is invalid (use \"orig\")".to_string(),
                    ));
                }
                (format!("{n}px"), Some(n))
            }
        };
        Ok(SizeSpec { label, max_edge })
    }
}

/// Parse a comma-separated size list (`orig,2k`).
pub fn parse_sizes(s: &str) -> Result<Vec<SizeSpec>, Error> {
    s.split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(SizeSpec::parse)
        .collect()
}

/// Token values for one export row (`{name}`-style expansion, web parity).
#[derive(Debug, Clone)]
pub struct NamingTokens {
    /// Photo file stem (name without extension).
    pub name: String,
    /// Template id.
    pub tpl: String,
    /// Template display name.
    pub tpl_name: String,
    /// UTC date, `YYYYMMDD` (the web token uses the local date; the CLI is
    /// deterministic UTC so scripted runs stay reproducible).
    pub date: String,
    /// 1-based ordinal of the photo within the current template pass, 2-digit
    /// zero-padded (`01`, `02`, …).
    pub seq: String,
    /// Size label (`orig` / `2K` / `4K` / `6K` / `<n>px`).
    pub size: String,
    /// Container extension (`jpg` / `png` / `avif` / `webp`).
    pub fmt: String,
}

/// Expand `{name}`-style tokens and sanitize the stem (web parity:
/// `\/:*?"<>|` → `-`, truncated to 180 chars; the container extension is
/// appended by the caller). Windows-reserved device names get a `_` prefix
/// and control characters fold to `-`. Unknown tokens stay literal, like
/// the web regex replace.
pub fn expand_naming(pattern: &str, t: &NamingTokens) -> String {
    let mut out = String::with_capacity(pattern.len() + 16);
    let mut rest = pattern;
    loop {
        let open = match rest.find('{') {
            None => {
                out.push_str(rest);
                break;
            }
            Some(o) => o,
        };
        out.push_str(&rest[..open]);
        let tail = &rest[open + 1..];
        let rel = match tail.find('}') {
            None => {
                // No closing brace: keep the rest literal (web parity).
                out.push('{');
                rest = tail;
                continue;
            }
            Some(r) => r,
        };
        let key = &tail[..rel];
        let mapped = match key {
            "name" => Some(t.name.as_str()),
            "tpl" => Some(t.tpl.as_str()),
            "tplName" => Some(t.tpl_name.as_str()),
            "date" => Some(t.date.as_str()),
            "seq" => Some(t.seq.as_str()),
            "size" => Some(t.size.as_str()),
            "fmt" => Some(t.fmt.as_str()),
            _ => None,
        };
        match mapped {
            Some(v) => out.push_str(v),
            None => out.push_str(&rest[open..=open + rel + 1]),
        }
        rest = &tail[rel + 1..];
    }
    sanitize_stem(&out)
}

/// Fold characters Windows filenames cannot carry, then apply the same
/// guards the web applies (180-char cap) plus two Windows-only hazards the
/// web never hits (reserved device names, trailing dots/spaces).
fn sanitize_stem(raw: &str) -> String {
    let mut s: String = raw
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            c if (c as u32) < 0x20 || c as u32 == 0x7f => '-',
            c => c,
        })
        .collect();
    // Windows silently drops trailing dots/spaces, which would desync the
    // name we report from the name on disk.
    while s.ends_with('.') || s.ends_with(' ') {
        s.pop();
    }
    // Legacy DOS device names are reserved with ANY extension (CON.jpg is
    // the console, not a file).
    let head = s.split('.').next().unwrap_or("").to_ascii_uppercase();
    if matches!(
        head.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) {
        s.insert(0, '_');
    }
    s.chars().take(180).collect()
}

/// UTC civil date (YYYYMMDD) for the `{date}` token. No chrono dependency:
/// Howard Hinnant's `civil_from_days` over the Unix epoch.
fn utc_date_token(now: std::time::SystemTime) -> String {
    let secs = now
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let days = secs.div_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}{m:02}{d:02}")
}

/// One (photo × template × size) export decision, as written to the CSV
/// report. `status` ∈ `rendered | renamed | skipped | failed`.
#[derive(Debug, Clone)]
pub struct ExportRow {
    pub photo: String,
    pub template: String,
    pub template_name: String,
    pub size: String,
    /// Absolute-ish path as reported to the user (empty name never happens:
    /// `photo_files` filters unreadable names out).
    pub output: String,
    pub status: &'static str,
    pub width: u32,
    pub height: u32,
    pub bytes: u64,
    pub sha256: String,
    /// Human reason, only for `failed` rows.
    pub reason: String,
}

/// Summary of one batch-export run: every decision row + counters. The
/// caller (`main.rs`) prints the summary, writes the CSV report and decides
/// the exit code: `failed > 0` → non-zero; skips/renames are not failures.
#[derive(Debug, Clone, Default)]
pub struct BatchExportOutcome {
    pub rows: Vec<ExportRow>,
    pub rendered: usize,
    pub renamed: usize,
    pub skipped: usize,
    pub failed: usize,
    pub failures: Vec<BatchFailure>,
    pub gps_stripped: usize,
    pub serials_stripped: usize,
}

/// Batch export across `templates × photos × sizes`. Iteration order is
/// template-major, then photo, then size, so `{seq}` is stable per template
/// pass. Setup failures (unreadable input directory, font errors) still
/// return `Err`; per-row failures are collected instead of aborting.
///
/// Conflict policy is explicit — the default CLI policy is
/// [`ConflictPolicy::Skip`]: existing outputs are never touched, every skip
/// is user-visible (stderr line, summary counter, report row), and a run
/// with only skips exits 0. Nothing is ever silently overwritten.
pub fn run_batch_export(
    dir: &Path,
    output: &Path,
    templates: &[Template],
    sizes: &[SizeSpec],
    naming: &str,
    policy: ConflictPolicy,
    opts: &RenderOptions,
) -> Result<BatchExportOutcome, Error> {
    if sizes.is_empty() {
        return Err(Error::Encode(
            "batch export needs at least one size (orig|2k|4k|6k|<px>)".into(),
        ));
    }
    std::fs::create_dir_all(output)?;
    let photos = photo_files(dir)?;
    let mut batch_opts = cold_start(opts)?;
    let ext = container_extension(batch_opts.format);
    let date = utc_date_token(std::time::SystemTime::now());

    let mut outcome = BatchExportOutcome::default();
    for tpl in templates {
        for (idx, photo) in photos.iter().enumerate() {
            let source_name = photo
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default()
                .to_string();
            let stem = std::path::Path::new(&source_name)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&source_name)
                .to_string();
            for size in sizes {
                batch_opts.max_edge = size.max_edge;
                let tokens = NamingTokens {
                    name: stem.clone(),
                    tpl: tpl.meta.id.clone(),
                    tpl_name: tpl.meta.name.clone(),
                    date: date.clone(),
                    seq: format!("{:02}", idx + 1),
                    size: size.label.clone(),
                    fmt: ext.to_string(),
                };
                let stem_expanded = expand_naming(naming, &tokens);
                // Token naming always ends in a container extension (web
                // parity: `.{fmt}` is appended). If the pattern already ended
                // in `.{fmt}` (e.g. `{name}_{size}.{fmt}`), don't append a
                // second one — the extension token IS the extension.
                let low = stem_expanded.to_ascii_lowercase();
                let dot_ext = format!(".{ext}");
                let (base, name) = if low.ends_with(&dot_ext) {
                    let cut = stem_expanded.len() - dot_ext.len();
                    let base = stem_expanded[..cut].to_string();
                    let name = stem_expanded.clone();
                    (base, name)
                } else {
                    let name = format!("{stem_expanded}.{ext}");
                    (stem_expanded.clone(), name)
                };
                let mut out_path = output.join(&name);
                let mut status = "rendered";

                if out_path.exists() {
                    match policy {
                        ConflictPolicy::Skip => {
                            eprintln!("skip existing {}", out_path.display());
                            outcome.skipped += 1;
                            outcome.rows.push(ExportRow {
                                photo: source_name.clone(),
                                template: tpl.meta.id.clone(),
                                template_name: tpl.meta.name.clone(),
                                size: size.label.clone(),
                                output: out_path.display().to_string(),
                                status: "skipped",
                                width: 0,
                                height: 0,
                                bytes: 0,
                                sha256: String::new(),
                                reason: String::new(),
                            });
                            continue;
                        }
                        ConflictPolicy::Sequence => {
                            // Web parity: the first suffix is `-2`.
                            let mut i = 2;
                            loop {
                                let cand = output.join(format!("{base}-{i}.{ext}"));
                                if !cand.exists() {
                                    out_path = cand;
                                    status = "renamed";
                                    break;
                                }
                                i += 1;
                            }
                        }
                        ConflictPolicy::Overwrite => {}
                    }
                }

                let label = format!("{source_name} [{} {}]", tpl.meta.id, size.label);
                match render_one(&label, photo, &out_path, tpl, &batch_opts) {
                    Ok((gps, serials)) => {
                        outcome.gps_stripped += gps;
                        outcome.serials_stripped += serials;
                        if status == "renamed" {
                            outcome.renamed += 1;
                        } else {
                            outcome.rendered += 1;
                        }
                        let (w, h, bytes, sha) = describe_output(&out_path);
                        outcome.rows.push(ExportRow {
                            photo: source_name.clone(),
                            template: tpl.meta.id.clone(),
                            template_name: tpl.meta.name.clone(),
                            size: size.label.clone(),
                            output: out_path.display().to_string(),
                            status,
                            width: w,
                            height: h,
                            bytes,
                            sha256: sha,
                            reason: String::new(),
                        });
                    }
                    Err(failure) => {
                        outcome.failed += 1;
                        let reason = failure.reason.clone();
                        outcome.failures.push(failure);
                        outcome.rows.push(ExportRow {
                            photo: source_name.clone(),
                            template: tpl.meta.id.clone(),
                            template_name: tpl.meta.name.clone(),
                            size: size.label.clone(),
                            output: out_path.display().to_string(),
                            status: "failed",
                            width: 0,
                            height: 0,
                            bytes: 0,
                            sha256: String::new(),
                            reason,
                        });
                    }
                }
            }
        }
    }
    Ok(outcome)
}

/// Post-write facts for the report: decoded dimensions + byte count +
/// content hash. A file we just wrote should always decode; zeros mark a
/// post-write anomaly without hiding the successful render.
fn describe_output(path: &Path) -> (u32, u32, u64, String) {
    let bytes = std::fs::read(path).unwrap_or_default();
    let sha = hex::encode(Sha256::digest(&bytes));
    let dims = image::image_dimensions(path).unwrap_or((0, 0));
    (dims.0, dims.1, bytes.len() as u64, sha)
}

/// Minimal RFC-4180 CSV writer for the batch-export manifest (no new
/// dependency: only quotes when the field actually needs it).
pub fn write_csv_report(path: &Path, outcome: &BatchExportOutcome) -> Result<(), Error> {
    let mut buf = String::from(
        "photo,template,template_name,size,output,status,width,height,bytes,sha256,reason\n",
    );
    for r in &outcome.rows {
        let line = [
            r.photo.as_str(),
            r.template.as_str(),
            r.template_name.as_str(),
            r.size.as_str(),
            r.output.as_str(),
            r.status,
            &r.width.to_string(),
            &r.height.to_string(),
            &r.bytes.to_string(),
            r.sha256.as_str(),
            r.reason.as_str(),
        ]
        .map(csv_field)
        .join(",");
        buf.push_str(&line);
        buf.push('\n');
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, buf)?;
    Ok(())
}

fn csv_field(s: &str) -> String {
    if s.contains(',') || s.contains('"') || s.contains('\n') || s.contains('\r') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}
