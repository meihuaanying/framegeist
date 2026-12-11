//! Camera/lens brand slug resolution (PRD B5-adjacent, v0.2.0 T-B).
//! Maps EXIF Make/Model and LensModel strings to Simple Icons slugs so
//! templates can reference `@builtin/brand/{exif.brand_slug}`.

/// Ordered (needle, slug) pairs; needle is matched case-insensitively as a
/// substring of Make first, then of Model.
const MAKE_MAP: &[(&str, &str)] = &[
    ("sony", "sony"),
    ("nikon", "nikon"),
    ("canon", "canon"),
    ("fuji", "fujifilm"),
    ("leica", "leica"),
    ("hasselblad", "hasselblad"),
    ("lumix", "panasonic"),
    ("panasonic", "panasonic"),
    ("ricoh", "ricoh"),
    ("sigma", "sigma"),
    ("zeiss", "zeiss"),
    ("dji", "dji"),
    ("xiaomi", "xiaomi"),
    ("apple", "apple"),
    ("olympus", "olympus"),
    ("om digital", "olympus"),
    ("om system", "olympus"),
    ("pentax", "pentax"),
    ("epson", "epson"),
    ("insta360", "insta360"),
    ("tamron", "tamron"),
    ("phase one", "phaseone"),
    ("phaseone", "phaseone"),
    ("blackmagic", "blackmagicdesign"),
    ("gopro", "gopro"),
    ("samsung", "samsung"),
    ("vivo", "vivo"),
    ("oppo", "oppo"),
    ("oneplus", "oneplus"),
    ("one plus", "oneplus"),
    ("huawei", "huawei"),
    ("honor", "honor"),
    ("google", "google"),
    ("pixel", "google"),
    ("motorola", "motorola"),
    ("nokia", "nokia"),
    ("nothing", "nothing"),
    ("sandisk", "sandisk"),
];

/// Ordered (needle, slug) pairs matched case-insensitively as a prefix or
/// substring of the lens model.
const LENS_MAP: &[(&str, &str)] = &[
    ("fe ", "sony"),
    ("e pz", "sony"),
    (" gm", "sony"),
    ("g master", "sony"),
    ("nikkor", "nikon"),
    ("nikon", "nikon"),
    ("rf", "canon"),
    ("ef", "canon"),
    ("xf", "fujifilm"),
    ("xc", "fujifilm"),
    ("fujinon", "fujifilm"),
    ("dg dn", "sigma"),
    ("summilux", "leica"),
    ("summicron", "leica"),
    ("noctilux", "leica"),
    ("elmar", "leica"),
    ("lumix", "panasonic"),
    ("batis", "zeiss"),
    ("touit", "zeiss"),
    ("zeiss", "zeiss"),
    ("zuiko", "olympus"),
    ("tamron", "tamron"),
    ("hasselblad", "hasselblad"),
    ("viltrox", "viltrox"),
    ("laowa", "laowa"),
    ("ttartisan", "ttartisan"),
    ("tt artisans", "ttartisan"),
    ("tokina", "tokina"),
    ("samyang", "samyang"),
    ("rokinon", "samyang"),
    ("meike", "meike"),
    ("7artisans", "7artisans"),
    ("7 artisans", "7artisans"),
    ("sirui", "sirui"),
    ("yongnuo", "yongnuo"),
    ("voigtlander", "voigtlander"),
    ("nokton", "voigtlander"),
    ("heliar", "voigtlander"),
];

fn lookup(haystack: &str, table: &[(&str, &str)]) -> Option<String> {
    let lower = haystack.to_ascii_lowercase();
    table
        .iter()
        .find(|(needle, _)| lower.contains(needle))
        .map(|(_, slug)| (*slug).to_string())
}

/// Resolve the camera brand slug from Make (preferred) then Model.
pub fn brand_slug(make: Option<&str>, model: Option<&str>) -> Option<String> {
    make.and_then(|m| lookup(m, MAKE_MAP))
        .or_else(|| model.and_then(|m| lookup(m, MAKE_MAP)))
}

/// Resolve the lens brand slug from the lens model string.
pub fn lens_slug(lens: Option<&str>) -> Option<String> {
    lens.and_then(|l| lookup(l, LENS_MAP))
}

/// Resolve a lens SERIES badge slug (GM/L/S/Art/DG DN/XCD/XF) from LensModel.
pub fn lens_series(lens: Option<&str>) -> Option<String> {
    let l = lens?.to_ascii_lowercase();
    let has = |needle: &str| l.contains(needle);
    if has(" gm") || has("g master") {
        return Some("sony-gm".into());
    }
    if has("dg dn") {
        return Some("sigma-dgdn".into());
    }
    if has("batis") {
        return Some("zeiss-batis".into());
    }
    if has("apo") && has("summi") {
        return Some("leica-apo".into());
    }
    if has("apo") && has("sigma") {
        return Some("sigma-apo".into());
    }
    if has(" art") || l.contains("art ") {
        return Some("sigma-art".into());
    }
    if has("xcd") {
        return Some("hasselblad-xcd".into());
    }
    if has("xf") || has("xc") {
        return Some("fujifilm-xf".into());
    }
    if has("l is") || has("l usm") || has(" l ") {
        return Some("canon-l".into());
    }
    if l.ends_with(" s") || has(" s line") {
        return Some("nikon-s".into());
    }
    if l.ends_with(" g") || has(" g oss") {
        return Some("sony-g".into());
    }
    if l.starts_with("sp ") || has(" sp ") {
        return Some("tamron-sp".into());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn brands_resolve() {
        assert_eq!(
            brand_slug(Some("SONY"), Some("ILCE-7CM2")).as_deref(),
            Some("sony")
        );
        assert_eq!(
            brand_slug(Some("NIKON CORPORATION"), None).as_deref(),
            Some("nikon")
        );
        assert_eq!(
            brand_slug(None, Some("Canon EOS R6")).as_deref(),
            Some("canon")
        );
        assert_eq!(
            brand_slug(Some("FUJIFILM"), None).as_deref(),
            Some("fujifilm")
        );
        assert_eq!(
            brand_slug(Some("LEICA CAMERA AG"), None).as_deref(),
            Some("leica")
        );
        assert_eq!(brand_slug(Some("Unknown"), Some("X100")).as_deref(), None);
    }

    #[test]
    fn lenses_resolve() {
        assert_eq!(lens_slug(Some("FE 35mm F1.4 GM")).as_deref(), Some("sony"));
        assert_eq!(
            lens_slug(Some("XF23mmF1.4 R LM WR")).as_deref(),
            Some("fujifilm")
        );
        assert_eq!(
            lens_slug(Some("RF24-70mm F2.8 L IS USM")).as_deref(),
            Some("canon")
        );
        assert_eq!(
            lens_slug(Some("NIKKOR Z 24-70mm f/2.8 S")).as_deref(),
            Some("nikon")
        );
        assert_eq!(lens_slug(Some("DG DN 35mm F1.4")).as_deref(), Some("sigma"));
        assert_eq!(lens_slug(Some("Noctilux-M 50mm")).as_deref(), Some("leica"));
    }

    #[test]
    fn lens_series_resolves() {
        for (lens, slug) in [
            ("FE 35mm F1.4 GM", "sony-gm"),
            ("FE 70-200mm F2.8 GM OSS II", "sony-gm"),
            ("FE 70-200mm F4 G OSS", "sony-g"),
            ("FE 24-105mm F4 G OSS", "sony-g"),
            // v1.1.0 removed the `canon-rf-l` badge (ruling 6: keep only L),
            // so RF L lenses must fall through to the plain L series instead
            // of emitting a slug that no longer ships an asset.
            ("RF24-70mm F2.8 L IS USM", "canon-l"),
            ("EF 70-200mm f/2.8L IS II USM", "canon-l"),
            ("RF 50mm F1.2 L USM", "canon-l"),
            ("NIKKOR Z 24-70mm f/2.8 S", "nikon-s"),
            ("NIKKOR Z MC 105mm f/2.8 VR S", "nikon-s"),
            ("SIGMA 35mm F1.4 DG HSM | Art", "sigma-art"),
            ("35mm F1.4 DG DN", "sigma-dgdn"),
            ("XF23mmF1.4 R LM WR", "fujifilm-xf"),
            ("XCD 45mm F3.5", "hasselblad-xcd"),
            ("APO-Summicron-SL 35mm F2 ASPH", "leica-apo"),
            ("Batis 40mm F2 CF", "zeiss-batis"),
            ("SP 35mm F1.4 Di USD", "tamron-sp"),
            ("Tamron SP 24-70mm F2.8 Di VC USD G2", "tamron-sp"),
        ] {
            assert_eq!(lens_series(Some(lens)).as_deref(), Some(slug), "{lens}");
        }
        // Lenses that have a brand/lens badge but no series badge.
        for lens in [
            "Plain 50mm",
            "Summilux-SL 50mm F1.4",
            "Voigtländer Nokton 50mm F1.2",
        ] {
            assert_eq!(lens_series(Some(lens)).as_deref(), None, "{lens}");
        }
    }
}
