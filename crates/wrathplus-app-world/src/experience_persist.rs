//! Persist `[experience]` to `config.toml` while preserving `[cvars]` and all other tables.

use std::path::Path;

use anyhow::Context;

use super::{ExperienceConfig, Profile};

/// Header written only when creating a fresh `config.toml`.
const HEADER: &str = "\
# WrathPlus local config — CVar values that moved off their defaults.
# Managed by the client; hand edits are read on next launch and preserved on save.
";

/// Rewrite the `[experience]` section of `path` atomically, preserving every other table.
/// When `config` matches the Classic default, the `[experience]` table is removed so a clean
/// Classic config stays untouched.
pub(super) fn save_to_path(config: &ExperienceConfig, path: &Path) -> anyhow::Result<()> {
    let mut root = match std::fs::read_to_string(path) {
        Ok(text) => toml::from_str::<toml::Table>(&text)
            .with_context(|| format!("parse existing {}", path.display()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => toml::Table::new(),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    if *config == ExperienceConfig::default() {
        root.remove("experience");
    } else {
        root.insert("experience".to_string(), encode_table(config));
    }
    let body = toml::to_string(&root).context("serialize config.toml")?;
    let content = if body.is_empty() {
        HEADER.to_string()
    } else {
        format!("{HEADER}{body}")
    };
    crate::local_state::write_atomic(path, &content)
        .with_context(|| format!("write {}", path.display()))
}

/// Encode only non-default fields so the generated `[experience]` table stays minimal and readable.
fn encode_table(config: &ExperienceConfig) -> toml::Value {
    let mut table = toml::Table::new();
    let profile = match config.profile {
        Profile::Classic => "classic",
        Profile::Plus => "plus",
    };
    table.insert("profile".to_string(), toml::Value::String(profile.into()));
    if !config.packs.is_empty() {
        table.insert(
            "packs".to_string(),
            toml::Value::Array(
                config
                    .packs
                    .iter()
                    .cloned()
                    .map(toml::Value::String)
                    .collect(),
            ),
        );
    }
    if config.allow_classic_overrides {
        table.insert(
            "allow_classic_overrides".to_string(),
            toml::Value::Boolean(true),
        );
    }
    if !config.features.is_empty() {
        let mut features = toml::Table::new();
        for (&feature, &enabled) in &config.features {
            features.insert(feature.name().to_string(), toml::Value::Boolean(enabled));
        }
        table.insert("features".to_string(), toml::Value::Table(features));
    }
    toml::Value::Table(table)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::experience::{config_from_text, Experience, Feature};

    fn temp_config(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "wrathplus-exp-persist-{tag}-{}.toml",
            std::process::id()
        ))
    }

    #[test]
    fn save_preserves_cvars_and_round_trips_experience() {
        let path = temp_config("roundtrip");
        let _ = std::fs::remove_file(&path);
        std::fs::write(
            &path,
            "[cvars]\nFarclip = \"500\"\n\n[data]\nnonstock_patches = true\n",
        )
        .unwrap();

        let mut exp = Experience::default();
        exp.set_profile(Profile::Plus);
        exp.set_feature(Feature::Bloom, false);
        exp.set_feature(Feature::AmbientOcclusion, true);
        exp.set_packs(vec!["hd-textures".into(), "ui-modern".into()]);
        exp.save_to_path(&path).unwrap();

        let text = std::fs::read_to_string(&path).unwrap();
        let parsed: toml::Table = toml::from_str(&text).unwrap();
        assert_eq!(parsed["cvars"]["Farclip"].as_str(), Some("500"));
        assert_eq!(parsed["data"]["nonstock_patches"].as_bool(), Some(true));

        let loaded = config_from_text(&text).unwrap();
        assert_eq!(loaded.profile, Profile::Plus);
        assert_eq!(loaded.features.get(&Feature::Bloom), Some(&false));
        assert_eq!(loaded.features.get(&Feature::AmbientOcclusion), Some(&true));
        assert_eq!(loaded.packs, vec!["hd-textures", "ui-modern"]);

        // Resetting back to default removes the [experience] table while keeping [cvars].
        exp.reset_defaults();
        exp.save_to_path(&path).unwrap();
        let reset_text = std::fs::read_to_string(&path).unwrap();
        let reset_parsed: toml::Table = toml::from_str(&reset_text).unwrap();
        assert!(!reset_parsed.contains_key("experience"));
        assert_eq!(reset_parsed["cvars"]["Farclip"].as_str(), Some("500"));

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn save_refuses_to_clobber_unparseable_config() {
        let path = temp_config("corrupt");
        std::fs::write(&path, "not valid toml [[[").unwrap();
        let mut exp = Experience::default();
        exp.set_profile(Profile::Plus);
        assert!(exp.save_to_path(&path).is_err());
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "not valid toml [[["
        );
        let _ = std::fs::remove_file(&path);
    }
}
