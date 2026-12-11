//! Four-layer configuration resolution (night8b P2).
//!
//! Precedence, highest wins: **CLI args > environment variables > config
//! file > builtin defaults**. Every global setting must be read through
//! [`Config::resolve`] (or the IO wrapper [`Config::load_with`]) so the
//! order lives in exactly one place.
//!
//! Fallback policy for invalid values:
//! - an existing config file with broken JSON is a **hard error** (the user
//!   wrote that file explicitly — failing loudly beats silently ignoring it);
//! - a syntactically valid file with an unusable field value, or an unusable
//!   `FRAMEGEIST_*` env var, records a warning and treats the field as unset
//!   at that layer, so the next layer down still applies;
//! - unknown keys in the config file warn too (catches "wrote a setting that
//!   is never read" drift).

use std::collections::BTreeSet;
use std::path::PathBuf;

/// Env var namespace: `FRAMEGEIST_<NAME>` (e.g. `FRAMEGEIST_KEEP_GPS`).
pub const ENV_PREFIX: &str = "FRAMEGEIST_";
/// Config file searched relative to the process working directory unless
/// `FRAMEGEIST_CONFIG` points somewhere else.
pub const DEFAULT_CONFIG_FILE: &str = "framegeist.json";

/// One settings layer; `None` = "not set at this layer".
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ConfigLayer {
    pub assets_dir: Option<PathBuf>,
    pub keep_gps: Option<bool>,
    pub legacy_text_renderer: Option<bool>,
}

/// Fully resolved configuration (the merged top of the four layers).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub assets_dir: PathBuf,
    pub keep_gps: bool,
    pub legacy_text_renderer: bool,
    /// Non-fatal diagnostics: invalid values that fell through to a lower
    /// layer, unknown config-file keys, etc. Callers should surface these.
    pub warnings: Vec<String>,
}

impl Config {
    /// Layer 4: builtin defaults. `assets_dir` matches the historical CLI
    /// `--assets-dir` default so behaviour with nothing set is unchanged.
    pub fn builtin() -> Config {
        Config {
            assets_dir: PathBuf::from("templates/assets"),
            keep_gps: false,
            legacy_text_renderer: false,
            warnings: Vec::new(),
        }
    }

    /// The single merge point. `layers` is ordered highest-priority first:
    /// `(cli, env, file)` per the crate-wide precedence contract. Defaults
    /// are the implicit last layer.
    pub fn resolve(layers: &[&ConfigLayer]) -> Config {
        let mut cfg = Config::builtin();
        // First (highest-priority) layer that set a field wins; the builtin
        // defaults are the implicit last layer.
        let mut assets_dir: Option<PathBuf> = None;
        let mut keep_gps: Option<bool> = None;
        let mut legacy: Option<bool> = None;
        for layer in layers {
            if assets_dir.is_none() {
                assets_dir = layer.assets_dir.clone();
            }
            if keep_gps.is_none() {
                keep_gps = layer.keep_gps;
            }
            if legacy.is_none() {
                legacy = layer.legacy_text_renderer;
            }
        }
        if let Some(d) = assets_dir {
            cfg.assets_dir = d;
        }
        if let Some(v) = keep_gps {
            cfg.keep_gps = v;
        }
        if let Some(v) = legacy {
            cfg.legacy_text_renderer = v;
        }
        cfg
    }

    /// Parse `FRAMEGEIST_*` variables via the injected `read` (pure/testable;
    /// `env_layer()` below is the std::env adapter). Unparseable values warn
    /// and are treated as unset so the next layer applies.
    pub fn env_layer(read: &dyn Fn(&str) -> Option<String>) -> (ConfigLayer, Vec<String>) {
        let mut layer = ConfigLayer::default();
        let mut warnings = Vec::new();
        let (v, w) = env_bool(read, "KEEP_GPS");
        layer.keep_gps = v;
        warnings.extend(w);
        let (v, w) = env_bool(read, "LEGACY_TEXT_RENDERER");
        layer.legacy_text_renderer = v;
        warnings.extend(w);
        if let Some(raw) = read("ASSETS_DIR") {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                warnings.push("env FRAMEGEIST_ASSETS_DIR is empty; ignored".into());
            } else {
                layer.assets_dir = Some(PathBuf::from(trimmed));
            }
        }
        (layer, warnings)
    }

    /// The real environment adapter used by clients.
    pub fn env_layer_from_env() -> (ConfigLayer, Vec<String>) {
        Self::env_layer(&|name| std::env::var(format!("{ENV_PREFIX}{name}")).ok())
    }

    /// Parse the body of `framegeist.json` into a layer. Unknown keys and
    /// unusable field values produce warnings (field treated as unset);
    /// broken JSON is a hard error so a hand-edited file cannot be ignored.
    pub fn file_layer_from_json(bytes: &[u8]) -> Result<(ConfigLayer, Vec<String>), String> {
        let value: serde_json::Value = serde_json::from_slice(bytes)
            .map_err(|e| format!("config file is not valid JSON: {e}"))?;
        let obj = match value.as_object() {
            Some(o) => o,
            None => {
                return Err("config file must be a JSON object".into());
            }
        };
        let mut layer = ConfigLayer::default();
        let mut warnings = Vec::new();
        let mut seen: BTreeSet<&str> = BTreeSet::new();
        if let Some(v) = obj.get("assets_dir") {
            seen.insert("assets_dir");
            match v.as_str() {
                Some(s) if !s.trim().is_empty() => layer.assets_dir = Some(PathBuf::from(s)),
                Some(_) => warnings.push("config assets_dir is empty; ignored".into()),
                None => warnings.push("config assets_dir must be a string; ignored".into()),
            }
        }
        if let Some(v) = obj.get("keep_gps") {
            seen.insert("keep_gps");
            let (b, w) = json_bool(v, "keep_gps");
            layer.keep_gps = b;
            warnings.extend(w);
        }
        if let Some(v) = obj.get("legacy_text_renderer") {
            seen.insert("legacy_text_renderer");
            let (b, w) = json_bool(v, "legacy_text_renderer");
            layer.legacy_text_renderer = b;
            warnings.extend(w);
        }
        for key in obj.keys() {
            if !seen.contains(key.as_str()) {
                warnings.push(format!("config file: unknown key {key:?} (never read)"));
            }
        }
        Ok((layer, warnings))
    }

    /// Full pipeline with injected env + file IO (unit-testable end to end).
    /// `cli` is the highest layer; env then file then builtin follow.
    ///
    /// `read_file` returns `Ok(None)` when the file is absent, and `Err` for
    /// real IO failures (permissions, I/O errors). Those become a normal
    /// `Err` result instead of a panic on the production path.
    pub fn load_with(
        cli: ConfigLayer,
        read_env: &dyn Fn(&str) -> Option<String>,
        read_file: &dyn Fn(&str) -> std::io::Result<Option<Vec<u8>>>,
    ) -> Result<Config, String> {
        let (env, mut warnings) = Self::env_layer(read_env);
        // `FRAMEGEIST_CONFIG` may redirect the file path; an empty value means
        // "no config file" without touching disk semantics.
        let path = match read_env("CONFIG") {
            Some(p) if !p.trim().is_empty() => p.trim().to_string(),
            _ => DEFAULT_CONFIG_FILE.to_string(),
        };
        let mut file_layer = ConfigLayer::default();
        match read_file(&path) {
            Ok(None) => {} // no config file present: fine
            Ok(Some(bytes)) => {
                let (layer, mut w) = Self::file_layer_from_json(&bytes)?;
                warnings.append(&mut w);
                file_layer = layer;
            }
            Err(e) => return Err(format!("cannot read config file {path:?}: {e}")),
        }
        let mut cfg = Self::resolve(&[&cli, &env, &file_layer]);
        cfg.warnings.extend(warnings);
        Ok(cfg)
    }

    /// The wrapper clients call: real env, real file system.
    pub fn load(cli: ConfigLayer) -> Result<Config, String> {
        Self::load_with(
            cli,
            &|name| std::env::var(format!("{ENV_PREFIX}{name}")).ok(),
            &|path| match std::fs::read(path) {
                Ok(b) => Ok(Some(b)),
                // Missing file = no layer; any other IO error is surfaced to
                // the caller as a normal error (never a panic).
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(e),
            },
        )
    }
}

/// Accepts the usual bool spellings; anything else is invalid (None + warn).
fn parse_bool(raw: &str) -> Option<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

fn env_bool(read: &dyn Fn(&str) -> Option<String>, name: &str) -> (Option<bool>, Vec<String>) {
    match read(name) {
        None => (None, Vec::new()),
        Some(raw) => match parse_bool(&raw) {
            Some(v) => (Some(v), Vec::new()),
            None => (
                None,
                vec![format!(
                    "env {ENV_PREFIX}{name}={raw:?} is not a boolean (1/true/yes/on, 0/false/no/off); ignored"
                )],
            ),
        },
    }
}

fn json_bool(v: &serde_json::Value, key: &str) -> (Option<bool>, Vec<String>) {
    match v {
        serde_json::Value::Bool(b) => (Some(*b), Vec::new()),
        serde_json::Value::String(s) => match parse_bool(s) {
            Some(b) => (Some(b), Vec::new()),
            None => (
                None,
                vec![format!("config {key}={s:?} is not a boolean; ignored")],
            ),
        },
        _ => (
            None,
            vec![format!("config {key} must be a boolean; ignored")],
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_env(_: &str) -> Option<String> {
        None
    }
    fn no_file(_: &str) -> std::io::Result<Option<Vec<u8>>> {
        Ok(None)
    }
    fn envmap(vars: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: std::collections::HashMap<String, String> = vars
            .iter()
            .map(|(k, v)| (format!("{ENV_PREFIX}{k}"), v.to_string()))
            .collect();
        move |name| map.get(&format!("{ENV_PREFIX}{name}")).cloned()
    }

    // ---- table-driven: each layer alone must win over the builtin default ----
    #[test]
    fn table_each_layer_alone_takes_effect() {
        let cases: [(&str, ConfigLayer, Config); 4] = [
            (
                "cli",
                ConfigLayer {
                    assets_dir: Some(PathBuf::from("cli-assets")),
                    keep_gps: Some(true),
                    legacy_text_renderer: Some(true),
                },
                Config {
                    assets_dir: PathBuf::from("cli-assets"),
                    keep_gps: true,
                    legacy_text_renderer: true,
                    warnings: vec![],
                },
            ),
            (
                "env",
                ConfigLayer {
                    keep_gps: Some(true),
                    ..Default::default()
                },
                Config {
                    assets_dir: PathBuf::from("templates/assets"),
                    keep_gps: true,
                    legacy_text_renderer: false,
                    warnings: vec![],
                },
            ),
            (
                "file",
                ConfigLayer {
                    legacy_text_renderer: Some(true),
                    ..Default::default()
                },
                Config {
                    assets_dir: PathBuf::from("templates/assets"),
                    keep_gps: false,
                    legacy_text_renderer: true,
                    warnings: vec![],
                },
            ),
            ("default", ConfigLayer::default(), Config::builtin()),
        ];
        for (name, layer, want) in cases {
            let got = Config::resolve(&[&layer, &ConfigLayer::default(), &ConfigLayer::default()]);
            assert_eq!(got, want, "layer {name} alone must take effect");
        }
    }

    // ---- table-driven: adjacent layers override each other ----
    #[test]
    fn table_adjacent_layer_overrides() {
        // (higher layer, lower layer, field, expected winner)
        let keep = ConfigLayer {
            keep_gps: Some(true),
            ..Default::default()
        };
        let drop = ConfigLayer {
            keep_gps: Some(false),
            ..Default::default()
        };
        let cases = [
            ("cli over env", &keep, &drop, true),
            ("env over file", &keep, &drop, true),
            ("file over default", &drop, &ConfigLayer::default(), false),
        ];
        for (name, hi, lo, want) in cases {
            let got = Config::resolve(&[hi, lo, &ConfigLayer::default()]);
            assert_eq!(got.keep_gps, want, "{name}");
        }
        // Transitive: cli > env > file > default all set -> cli wins everywhere.
        let cli = ConfigLayer {
            assets_dir: Some(PathBuf::from("cli")),
            keep_gps: Some(true),
            legacy_text_renderer: Some(true),
        };
        let env = ConfigLayer {
            assets_dir: Some(PathBuf::from("env")),
            keep_gps: Some(false),
            legacy_text_renderer: Some(false),
        };
        let file = ConfigLayer {
            assets_dir: Some(PathBuf::from("file")),
            keep_gps: Some(true),
            legacy_text_renderer: Some(true),
        };
        let got = Config::resolve(&[&cli, &env, &file]);
        assert_eq!(got.assets_dir, PathBuf::from("cli"));
        assert!(got.keep_gps);
        assert!(got.legacy_text_renderer);
    }

    // ---- invalid env value falls back to the lower layer ----
    #[test]
    fn invalid_env_value_falls_back_with_warning() {
        let read = envmap(&[("KEEP_GPS", "banana"), ("ASSETS_DIR", "  ")]);
        let (env, warnings) = Config::env_layer(&read);
        assert_eq!(env.keep_gps, None, "unparseable bool must be unset");
        assert_eq!(env.assets_dir, None, "blank path must be unset");
        assert_eq!(warnings.len(), 2, "both invalid values warn: {warnings:?}");
        // The lower (file) layer still applies for the fallen-through field.
        let file = ConfigLayer {
            keep_gps: Some(true),
            ..Default::default()
        };
        let got = Config::resolve(&[&ConfigLayer::default(), &env, &file]);
        assert!(got.keep_gps, "invalid env falls through to file layer");
        assert_eq!(got.warnings.len(), 0, "resolve itself stays clean");
        // Round trip through load_with keeps the warnings on the result.
        let cfg = Config::load_with(ConfigLayer::default(), &read, &no_file).unwrap();
        assert!(!cfg.keep_gps, "no file present -> builtin default");
        assert_eq!(cfg.warnings.len(), 2);
    }

    // ---- invalid config-file field falls back; unknown keys warn ----
    #[test]
    fn invalid_file_field_and_unknown_key_warn() {
        let body = br#"{"keep_gps": "not-a-bool", "typo_key": 1}"#;
        let (file, warnings) = Config::file_layer_from_json(body).unwrap();
        assert_eq!(file.keep_gps, None, "unparseable file bool must be unset");
        assert!(
            warnings.iter().any(|w| w.contains("keep_gps")),
            "bad value warns: {warnings:?}"
        );
        assert!(
            warnings.iter().any(|w| w.contains("typo_key")),
            "unknown key warns (never-read settings must be visible): {warnings:?}"
        );
        let env = ConfigLayer {
            keep_gps: Some(true),
            ..Default::default()
        };
        let got = Config::resolve(&[&ConfigLayer::default(), &env, &file]);
        assert!(
            got.keep_gps,
            "invalid file value falls through to env layer"
        );
    }

    // ---- bool aliases accepted; broken JSON is a hard error ----
    #[test]
    fn bool_aliases_and_broken_json_policy() {
        for (raw, want) in [
            ("1", true),
            ("true", true),
            ("YES", true),
            ("on", true),
            ("0", false),
            ("False", false),
            ("no", false),
            ("OFF", false),
        ] {
            let read = envmap(&[("KEEP_GPS", raw)]);
            let (env, w) = Config::env_layer(&read);
            assert_eq!(env.keep_gps, Some(want), "alias {raw:?}");
            assert!(w.is_empty());
        }
        // Existing-but-broken config file: hard error, never silently ignored.
        let read_file = |_path: &str| Ok(Some(b"{ not json".to_vec()));
        let err = Config::load_with(ConfigLayer::default(), &no_env, &read_file).unwrap_err();
        assert!(err.contains("not valid JSON"), "{err}");
        // Missing file: fine.
        let cfg = Config::load_with(ConfigLayer::default(), &no_env, &no_file).unwrap();
        assert_eq!(cfg, Config::builtin());
        // Real IO failure (e.g. permissions): a normal error, never a panic.
        let denied = |_path: &str| -> std::io::Result<Option<Vec<u8>>> {
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "denied by test",
            ))
        };
        let err = Config::load_with(ConfigLayer::default(), &no_env, &denied).unwrap_err();
        assert!(
            err.contains("cannot read config file") && err.contains("denied by test"),
            "{err}"
        );
    }

    // ---- end-to-end through load_with: cli > env > file in one shot ----
    #[test]
    fn load_with_full_precedence_and_config_path_override() {
        let read = envmap(&[("CONFIG", "custom.json"), ("KEEP_GPS", "1")]);
        let files = |path: &str| -> std::io::Result<Option<Vec<u8>>> {
            if path == "custom.json" {
                Ok(Some(
                    br#"{"keep_gps": false, "legacy_text_renderer": true}"#.to_vec(),
                ))
            } else {
                Ok(None) // default framegeist.json deliberately absent
            }
        };
        let cfg = Config::load_with(ConfigLayer::default(), &read, &files).unwrap();
        assert!(cfg.keep_gps, "env beat the file");
        assert!(cfg.legacy_text_renderer, "file layer reached");
        assert_eq!(cfg.assets_dir, PathBuf::from("templates/assets"));
        assert!(cfg.warnings.is_empty());
        // CLI on top of everything.
        let cli = ConfigLayer {
            keep_gps: Some(false),
            assets_dir: Some(PathBuf::from("cli-assets")),
            ..Default::default()
        };
        let cfg = Config::load_with(cli, &read, &files).unwrap();
        assert!(!cfg.keep_gps);
        assert_eq!(cfg.assets_dir, PathBuf::from("cli-assets"));
    }
}
