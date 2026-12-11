//! FrameGeist rendering engine.
//!
//! Public API (PRD A2): `load_template`, `probe_exif`, `render`.
//! GUI clients must not implement any drawing logic themselves.

pub mod boxes;
pub mod brand;
pub mod calendar;
pub mod collage;
pub mod color;
pub mod config;
pub mod encode;
pub mod exif;
pub mod exif_surgery;
pub mod free_collage;
pub mod layout;
pub mod model_map;
pub mod photo_meta;
pub mod render;
pub mod sandbox;
pub mod template;
pub mod text;
pub mod text_art;
pub mod text_fit;
pub mod text_shape;

pub use config::{Config, ConfigLayer};
pub use encode::{encode_jpeg_quality100, encode_png, splice_exif_app1, splice_png_exif};
pub use exif::{
    cleaned_exif_tiff, metadata_report, passthrough_exif_tiff, probe_exif, raw_exif_block,
    ExifInfo, MetadataReport,
};
pub use exif_surgery::{sanitize_exif_block, SanitizedExif};
pub use layout::{load_layout, Layout};
pub use model_map::ModelMap;
pub use photo_meta::{inject_exif, jpeg_exif, jpeg_icc, shrink_jpeg};
pub use render::{
    load_model_map, render, render_from_rgba, render_rgba, render_rgba_with_image,
    render_with_report, OutputFormat, RenderOptions, Sampling,
};
pub use template::{
    eval_asset_path, is_asset_path, load_template, load_template_from_str, Category, License,
    Template, TemplateOverrides,
};
// FG-② test/observability hooks: cold-start counters for the font pipeline.
pub use text::{font_build_count, reset_font_build_count};
pub use text_shape::{reset_shaper_build_count, shaper_build_count};

pub fn render_collage(photos: &[&[u8]], layout: &Layout, opts: &RenderOptions) -> Result<Vec<u8>> {
    collage::render_collage(photos, layout, opts)
}

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("invalid template JSON: {0}")]
    TemplateJson(String),
    #[error("template schema violation: {0}")]
    SchemaViolation(String),
    #[error("template sandbox violation: {0}")]
    SandboxViolation(String),
    #[error("template JSON too large: {size} bytes (max {max})")]
    TemplateTooLarge { size: usize, max: usize },
    #[error("image error: {0}")]
    Image(String),
    #[error("unsupported image format: {0}")]
    UnsupportedFormat(String),
    #[error("exif error: {0}")]
    Exif(String),
    #[error("font error: {0}")]
    Font(String),
    #[error("encode error: {0}")]
    Encode(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl Error {
    /// Stable machine-readable code for client-side localization (v0.2.0).
    pub fn code(&self) -> &'static str {
        match self {
            Error::TemplateJson(_) => "template_json",
            Error::SchemaViolation(_) => "template_schema",
            Error::SandboxViolation(_) => "template_sandbox",
            Error::TemplateTooLarge { .. } => "template_too_large",
            Error::Image(_) => "image",
            Error::UnsupportedFormat(_) => "unsupported_format",
            Error::Exif(_) => "exif",
            Error::Font(_) => "font",
            Error::Encode(_) => "encode",
            Error::Io(_) => "io",
        }
    }
}

impl From<image::ImageError> for Error {
    fn from(e: image::ImageError) -> Self {
        match e {
            image::ImageError::Unsupported(_) => Error::UnsupportedFormat(e.to_string()),
            other => Error::Image(other.to_string()),
        }
    }
}

impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Error::TemplateJson(e.to_string())
    }
}
