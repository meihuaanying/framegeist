use image::{ExtendedColorType, ImageEncoder, RgbaImage};
use std::io::Cursor;

use crate::{Error, Result};

/// Encode RGBA pixels as JPEG with quality 100 and 4:4:4 chroma (PRD B1).
///
/// P2 encode-mem (FG-④): the pixels are borrowed as `&[u8]` and the alpha
/// channel is dropped into a single `Vec<u8>` RGB buffer. The previous
/// implementation cloned the whole frame twice
/// (`DynamicImage::ImageRgba8(img.clone()).to_rgb8()` = one RGBA clone plus
/// one RGB image); now the only large allocation is the RGB buffer. The
/// drop matches image 0.25's `subpixel_cast_rgba_to_rgb` (identity on
/// R/G/B), so the encoded bytes are unchanged.
pub fn encode_jpeg_quality100(img: &RgbaImage) -> Result<Vec<u8>> {
    let (w, h) = img.dimensions();
    if w > u16::MAX as u32 || h > u16::MAX as u32 {
        return Err(Error::Encode(format!(
            "image dimension {w}x{h} exceeds JPEG 65535px edge limit"
        )));
    }
    let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
    for px in img.as_raw().as_chunks::<4>().0 {
        rgb.extend_from_slice(&px[..3]);
    }
    encode_rgb_quality100(rgb, w, h)
}

/// Encode RGBA pixels as JPEG with quality 100 after flattening
/// semi-transparent pixels over white — fused into the same single pass
/// that builds the RGB buffer.
///
/// Equivalent to `encode_jpeg_quality100(&flatten_over_white(img))` but
/// without the intermediate full-frame RGBA copy: peak extra memory drops
/// from ~11 bytes/px (flat RGBA clone + DynamicImage clone + RGB) to
/// ~3 bytes/px + JPEG output. The per-channel math mirrors
/// `flatten_over_white` exactly (f64, `as u8` truncation), so the JPEG
/// bytes are identical (asserted by the encode-mem tests in render.rs).
pub fn encode_jpeg_quality100_flat_over_white(img: &RgbaImage) -> Result<Vec<u8>> {
    let (w, h) = img.dimensions();
    if w > u16::MAX as u32 || h > u16::MAX as u32 {
        return Err(Error::Encode(format!(
            "image dimension {w}x{h} exceeds JPEG 65535px edge limit"
        )));
    }
    let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
    for px in img.as_raw().as_chunks::<4>().0 {
        let a = px[3];
        if a < 255 {
            let af = a as f64 / 255.0;
            let inv = 1.0 - af;
            rgb.push((px[0] as f64 * af + 255.0 * inv) as u8);
            rgb.push((px[1] as f64 * af + 255.0 * inv) as u8);
            rgb.push((px[2] as f64 * af + 255.0 * inv) as u8);
        } else {
            rgb.extend_from_slice(&px[..3]);
        }
    }
    encode_rgb_quality100(rgb, w, h)
}

/// JPEG-encode an owned RGB buffer (quality 100, 4:4:4), shared by both
/// RGBA entry points above (dimension checks happen before the RGB buffer
/// is built).
fn encode_rgb_quality100(rgb: Vec<u8>, w: u32, h: u32) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut encoder = jpeg_encoder::Encoder::new(&mut out, 100);
    encoder.set_sampling_factor(jpeg_encoder::SamplingFactor::R_4_4_4);
    encoder
        .encode(&rgb, w as u16, h as u16, jpeg_encoder::ColorType::Rgb)
        .map_err(|e| Error::Encode(e.to_string()))?;
    Ok(out)
}

/// Encode RGBA pixels as lossless PNG (PRD B1).
///
/// P2 encode-mem (FG-④): encodes the borrowed `&[u8]` pixels directly via
/// `PngEncoder::write_image` instead of cloning the frame into a
/// `DynamicImage` first. `DynamicImage::write_to(.., Png)` reaches the same
/// `PngEncoder::new` with the same bytes and
/// `ExtendedColorType::Rgba8` (image 0.25 applies no conversion for
/// ImageRgba8), so the PNG bytes are identical and the clone is gone.
pub fn encode_png(img: &RgbaImage) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    image::codecs::png::PngEncoder::new(&mut out)
        .write_image(
            img.as_raw(),
            img.width(),
            img.height(),
            ExtendedColorType::Rgba8,
        )
        .map_err(Error::from)?;
    Ok(out)
}

/// v0.6.0 Q10: encode RGBA pixels as lossy AVIF (ravif, pure Rust).
///
/// `exif_tiff` is a raw EXIF TIFF block (no `Exif\0\0` wrapper); ravif's
/// serializer prepends the AVIF `Exif` item offset header that the HEIF/AVIF
/// spec requires for TIFF payloads. `None` skips metadata entirely.
pub fn encode_avif(img: &RgbaImage, exif_tiff: Option<&[u8]>) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut encoder = image::codecs::avif::AvifEncoder::new_with_speed_quality(&mut out, 6, 85);
    if let Some(tiff) = exif_tiff {
        ImageEncoder::set_exif_metadata(&mut encoder, tiff.to_vec())
            .map_err(|e| Error::Encode(e.to_string()))?;
    }
    encoder
        .write_image(
            img.as_raw(),
            img.width(),
            img.height(),
            ExtendedColorType::Rgba8,
        )
        .map_err(Error::from)?;
    Ok(out)
}

/// v0.6.0 Q10: encode RGBA pixels as lossless WebP (image-webp VP8L).
///
/// The EXIF chunk payload is the raw TIFF block: libwebp's imageio stores
/// APP1 payloads without the `Exif\0\0` signature and the RIFF container
/// spec treats the chunk as the Exif block itself.
pub fn encode_webp_lossless(img: &RgbaImage, exif_tiff: Option<&[u8]>) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut encoder = image::codecs::webp::WebPEncoder::new_lossless(Cursor::new(&mut out));
    if let Some(tiff) = exif_tiff {
        ImageEncoder::set_exif_metadata(&mut encoder, tiff.to_vec())
            .map_err(|e| Error::Encode(e.to_string()))?;
    }
    ImageEncoder::write_image(
        encoder,
        img.as_raw(),
        img.width(),
        img.height(),
        ExtendedColorType::Rgba8,
    )
    .map_err(Error::from)?;
    Ok(out)
}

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

/// Insert an EXIF TIFF blob as a `eXIf` chunk right after IHDR (PRD B2).
pub fn splice_png_exif(png: &mut Vec<u8>, exif_tiff: &[u8]) -> Result<()> {
    const PNG_SIG: [u8; 8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    if png.len() < 8 + 25 || png[0..8] != PNG_SIG {
        return Err(Error::Encode("not a PNG stream".into()));
    }
    // eXIf is allowed anywhere after IHDR; place it right after the first chunk.
    // v1.5.0 audit: the declared chunk length was trusted and the chunk type was
    // never checked, so a stream whose first chunk is not IHDR -- or whose length
    // field is bogus -- yielded an arbitrary splice offset. Silent corruption in
    // the best case, an out-of-bounds insert once the offset wrapped.
    if png[12..16] != *b"IHDR" {
        return Err(Error::Encode("PNG does not start with IHDR".into()));
    }
    let ihdr_len = u32::from_be_bytes([png[8], png[9], png[10], png[11]]) as usize;
    if ihdr_len != 13 {
        return Err(Error::Encode(format!(
            "PNG IHDR must carry exactly 13 bytes, got {ihdr_len}"
        )));
    }
    let insert_at = 8 + 12 + ihdr_len;
    if insert_at > png.len() {
        return Err(Error::Encode("PNG stream truncated (bad IHDR)".into()));
    }
    // v1.5.0 audit: `exif_tiff.len() as u32` truncated above 4 GiB, so the chunk
    // header could claim a shorter length than the bytes actually written. Bound
    // it first, the same way the JPEG branch below bounds its segment.
    if exif_tiff.len() > u32::MAX as usize - 12 {
        return Err(Error::Encode(
            "EXIF payload too large for a PNG chunk".into(),
        ));
    }
    let mut chunk = Vec::with_capacity(12 + exif_tiff.len());
    chunk.extend_from_slice(&(exif_tiff.len() as u32).to_be_bytes());
    chunk.extend_from_slice(b"eXIf");
    chunk.extend_from_slice(exif_tiff);
    chunk.extend_from_slice(&crc32(&[b"eXIf", exif_tiff]).to_be_bytes());
    png.splice(insert_at..insert_at, chunk);
    Ok(())
}

/// Insert an EXIF TIFF blob as an APP1 segment right after SOI (PRD B2).
pub fn splice_exif_app1(jpeg: &mut Vec<u8>, exif_tiff: &[u8]) -> Result<()> {
    if jpeg.len() < 2 || jpeg[0] != 0xFF || jpeg[1] != 0xD8 {
        return Err(Error::Encode("not a JPEG stream (missing SOI)".into()));
    }
    let mut payload = Vec::with_capacity(6 + exif_tiff.len());
    payload.extend_from_slice(b"Exif\0\0");
    payload.extend_from_slice(exif_tiff);
    let segment_len = payload.len() + 2;
    if segment_len > u16::MAX as usize || segment_len > 65533 {
        return Err(Error::Encode(format!(
            "EXIF APP1 too large: {segment_len} bytes"
        )));
    }
    let mut out = Vec::with_capacity(jpeg.len() + payload.len() + 4);
    out.extend_from_slice(&jpeg[0..2]);
    out.push(0xFF);
    out.push(0xE1);
    out.extend_from_slice(&(segment_len as u16).to_be_bytes());
    out.extend_from_slice(&payload);
    out.extend_from_slice(&jpeg[2..]);
    *jpeg = out;
    Ok(())
}
