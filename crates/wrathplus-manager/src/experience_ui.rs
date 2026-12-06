//! Launcher controls for the client's `[experience]` profile, Plus graphics toggles, and loose
//! mod/asset packs under `<state_root>/mods/`. Reads and writes `<state_root>/config.toml` while
//! preserving `[cvars]` and every other table verbatim.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use iced::widget::{button, checkbox, column, row, text, Column};
use iced::{Element, Fill};

use crate::setup::{self, Config};
use crate::style;

const CONFIG_HEADER: &str = "\
# WrathPlus local config — CVar values that moved off their defaults.
# Managed by the client; hand edits are read on next launch and preserved on save.
";

#[derive(Debug, Clone)]
pub(crate) enum Input {
    SetProfile(bool),
    ToggleFeature(usize, bool),
    ToggleClassicOverrides(bool),
    TogglePack(String, bool),
    MovePack(String, i8),
    RefreshPacks,
    ResetDefaults,
}

#[derive(Clone, Copy, Debug)]
struct FeatureSpec {
    key: &'static str,
    label: &'static str,
    plus_default: bool,
    boot_only: bool,
}

const FEATURES: [FeatureSpec; 8] = [
    FeatureSpec {
        key: "shadows",
        label: "Dynamic Shadows",
        plus_default: true,
        boot_only: false,
    },
    FeatureSpec {
        key: "fog",
        label: "Atmospheric Fog",
        plus_default: true,
        boot_only: false,
    },
    FeatureSpec {
        key: "bloom",
        label: "Highlight Bloom",
        plus_default: true,
        boot_only: false,
    },
    FeatureSpec {
        key: "tone_mapping",
        label: "Filmic Tone Mapping",
        plus_default: true,
        boot_only: false,
    },
    FeatureSpec {
        key: "colour_grading",
        label: "Colour Grading",
        plus_default: true,
        boot_only: false,
    },
    FeatureSpec {
        key: "ambient_occlusion",
        label: "Ambient Occlusion (SSAO)",
        plus_default: false,
        boot_only: true,
    },
    FeatureSpec {
        key: "readable_text",
        label: "Readable Chat Text",
        plus_default: false,
        boot_only: false,
    },
    FeatureSpec {
        key: "asset_overrides",
        label: "Mod / Asset Packs",
        plus_default: true,
        boot_only: true,
    },
];

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct State {
    pub(crate) plus: bool,
    pub(crate) features: BTreeMap<String, bool>,
    pub(crate) packs: Vec<String>,
    pub(crate) allow_classic_overrides: bool,
    pub(crate) available_packs: Vec<String>,
    pub(crate) status: String,
}

impl State {
    pub(crate) fn refresh(&mut self, config: &Config) {
        self.load_from_config(config);
        self.available_packs = discover_packs(&mods_dir(config));
    }

    fn load_from_config(&mut self, config: &Config) {
        let path = config_path(config);
        let text = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                self.reset_fields();
                self.status.clear();
                return;
            }
            Err(e) => {
                self.status = format!("Could not read {}: {e}", path.display());
                return;
            }
        };
        match parse_experience(&text) {
            Ok(parsed) => {
                self.plus = parsed.plus;
                self.features = parsed.features;
                self.packs = parsed.packs;
                self.allow_classic_overrides = parsed.allow_classic_overrides;
                self.status.clear();
            }
            Err(err) => {
                self.status = format!("Could not parse [experience]: {err}");
            }
        }
    }

    fn reset_fields(&mut self) {
        self.plus = false;
        self.features.clear();
        self.packs.clear();
        self.allow_classic_overrides = false;
    }

    fn feature_value(&self, spec: FeatureSpec) -> bool {
        self.features
            .get(spec.key)
            .copied()
            .unwrap_or(spec.plus_default)
    }

    pub(crate) fn apply(&mut self, input: Input, config: &Config) -> Option<String> {
        match input {
            Input::RefreshPacks => {
                self.refresh(config);
                return Some(format!(
                    "Found {} mod pack(s) in {}.",
                    self.available_packs.len(),
                    mods_dir(config).display()
                ));
            }
            Input::SetProfile(plus) => self.plus = plus,
            Input::ToggleFeature(idx, enabled) => {
                if let Some(spec) = FEATURES.get(idx) {
                    self.features.insert(spec.key.to_string(), enabled);
                }
            }
            Input::ToggleClassicOverrides(allow) => self.allow_classic_overrides = allow,
            Input::TogglePack(name, enabled) => {
                if enabled {
                    if !self.packs.iter().any(|p| p == &name) {
                        self.packs.push(name);
                    }
                } else {
                    self.packs.retain(|p| p != &name);
                }
            }
            Input::MovePack(name, delta) => {
                if let Some(pos) = self.packs.iter().position(|p| p == &name) {
                    let target = pos as isize + delta as isize;
                    if target >= 0 && (target as usize) < self.packs.len() {
                        self.packs.swap(pos, target as usize);
                    }
                }
            }
            Input::ResetDefaults => self.reset_fields(),
        }
        match save_experience(config, self) {
            Ok(()) => {
                self.status = if self.plus {
                    "Saved Plus experience settings to config.toml.".into()
                } else {
                    "Saved Classic experience settings to config.toml.".into()
                };
                Some(self.status.clone())
            }
            Err(err) => {
                self.load_from_config(config);
                self.status = err.clone();
                Some(err)
            }
        }
    }

    pub(crate) fn view(&self, config: &Config, client_running: bool) -> Element<'_, Input> {
        let classic_btn = button("Classic (3.3.5a default)")
            .style(move |theme, status| {
                if !self.plus {
                    style::primary(theme, status)
                } else {
                    button::secondary(theme, status)
                }
            })
            .on_press_maybe((!client_running && self.plus).then_some(Input::SetProfile(false)));
        let plus_btn = button("Plus (modernized)")
            .style(move |theme, status| {
                if self.plus {
                    style::primary(theme, status)
                } else {
                    button::secondary(theme, status)
                }
            })
            .on_press_maybe((!client_running && !self.plus).then_some(Input::SetProfile(true)));

        let mut left_col = Column::new().spacing(8).width(Fill);
        let mut right_col = Column::new().spacing(8).width(Fill);
        for (i, spec) in FEATURES.iter().enumerate() {
            let checked = self.feature_value(*spec);
            let label = if spec.boot_only {
                format!("{} (launch)", spec.label)
            } else {
                spec.label.to_string()
            };
            let enabled = !client_running
                && (self.plus || (spec.key == "asset_overrides" && self.allow_classic_overrides));
            let box_w = checkbox(checked)
                .label(label)
                .on_toggle_maybe(enabled.then_some(move |val| Input::ToggleFeature(i, val)));
            if i % 2 == 0 {
                left_col = left_col.push(box_w);
            } else {
                right_col = right_col.push(box_w);
            }
        }

        let mut packs_col = Column::new().spacing(8);
        let mods_path = mods_dir(config);
        packs_col = packs_col.push(
            text(format!("Mod / Asset Packs ({})", mods_path.display()))
                .size(13)
                .color(style::GOLD),
        );
        packs_col = packs_col.push(
            checkbox(self.allow_classic_overrides)
                .label("Allow asset packs in Classic profile")
                .on_toggle_maybe((!client_running).then_some(Input::ToggleClassicOverrides)),
        );

        // Enabled packs in priority order (ascending: later packs override earlier ones),
        // followed by discovered inactive packs.
        let mut ordered = self.packs.clone();
        for name in &self.available_packs {
            if !ordered.iter().any(|p| p == name) {
                ordered.push(name.clone());
            }
        }
        if ordered.is_empty() {
            packs_col = packs_col.push(
                text("No loose packs found. Drop texture/model/UI override folders inside mods/ to enable them here.")
                    .size(12)
                    .color(style::MUTED),
            );
        } else {
            for name in ordered {
                let active_pos = self.packs.iter().position(|p| p == &name);
                let active = active_pos.is_some();
                let present = self.available_packs.iter().any(|p| p == &name);
                let label = if present {
                    name.clone()
                } else {
                    format!("{name} (missing folder)")
                };
                let n_toggle = name.clone();
                let mut pack_row = row![checkbox(active).label(label).on_toggle_maybe(
                    (!client_running)
                        .then_some(move |val| Input::TogglePack(n_toggle.clone(), val))
                )]
                .spacing(8)
                .align_y(iced::Center);
                if let Some(pos) = active_pos {
                    let up = name.clone();
                    let down = name.clone();
                    pack_row = pack_row
                        .push(button("Up").on_press_maybe(
                            (!client_running && pos > 0).then_some(Input::MovePack(up, -1)),
                        ))
                        .push(
                            button("Down").on_press_maybe(
                                (!client_running && pos + 1 < self.packs.len())
                                    .then_some(Input::MovePack(down, 1)),
                            ),
                        );
                }
                packs_col = packs_col.push(pack_row);
            }
        }

        let status_line = if client_running {
            "Stop the client to edit startup config here, or use ESC -> Video -> WrathPlus in-game for live graphics toggles."
        } else if !self.status.is_empty() {
            self.status.as_str()
        } else {
            "Classic is the default. Live graphics toggles are also available in-game under ESC -> Video -> WrathPlus."
        };

        column![
            text("Experience & Graphics").size(18),
            row![
                classic_btn,
                plus_btn,
                button("Refresh packs").on_press(Input::RefreshPacks),
                button("Reset defaults")
                    .on_press_maybe((!client_running).then_some(Input::ResetDefaults)),
            ]
            .spacing(10),
            row![left_col, right_col].spacing(18),
            packs_col,
            text(status_line).size(12).color(style::MUTED),
        ]
        .spacing(12)
        .into()
    }
}

fn config_path(config: &Config) -> PathBuf {
    config.state_root().join("config.toml")
}

fn mods_dir(config: &Config) -> PathBuf {
    config.state_root().join("mods")
}

fn valid_pack_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\', ':'])
}

pub(crate) fn discover_packs(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut packs: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let meta = fs::symlink_metadata(e.path()).ok()?;
            if !meta.file_type().is_dir() {
                return None;
            }
            let name = e.file_name().into_string().ok()?;
            valid_pack_name(&name).then_some(name)
        })
        .collect();
    packs.sort();
    packs
}

fn parse_experience(text: &str) -> Result<State, String> {
    let root: toml::Table = toml::from_str(text).map_err(|e| e.to_string())?;
    let Some(exp) = root.get("experience").and_then(toml::Value::as_table) else {
        return Ok(State::default());
    };
    let mut state = State::default();
    if let Some(profile) = exp.get("profile").and_then(toml::Value::as_str) {
        state.plus = profile.eq_ignore_ascii_case("plus");
    }
    if let Some(allow) = exp
        .get("allow_classic_overrides")
        .and_then(toml::Value::as_bool)
    {
        state.allow_classic_overrides = allow;
    }
    if let Some(packs) = exp.get("packs").and_then(toml::Value::as_array) {
        state.packs = packs
            .iter()
            .filter_map(toml::Value::as_str)
            .filter(|s| valid_pack_name(s))
            .map(String::from)
            .collect();
    }
    if let Some(feats) = exp.get("features").and_then(toml::Value::as_table) {
        for (k, v) in feats {
            if let Some(b) = v.as_bool() {
                state.features.insert(k.clone(), b);
            }
        }
    }
    Ok(state)
}

fn save_experience(config: &Config, state: &State) -> Result<(), String> {
    setup::with_stopped_state(config, |config| {
        let path = config_path(config);
        setup::check_output(config, &path)?;
        let mut root = match fs::read_to_string(&path) {
            Ok(text) => toml::from_str::<toml::Table>(&text)
                .map_err(|e| format!("parse {}: {e}", path.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => toml::Table::new(),
            Err(e) => return Err(format!("read {}: {e}", path.display())),
        };
        let is_default = !state.plus
            && state.features.is_empty()
            && state.packs.is_empty()
            && !state.allow_classic_overrides;
        if is_default {
            root.remove("experience");
        } else {
            let mut table = toml::Table::new();
            table.insert(
                "profile".into(),
                toml::Value::String(if state.plus { "plus" } else { "classic" }.into()),
            );
            if !state.packs.is_empty() {
                table.insert(
                    "packs".into(),
                    toml::Value::Array(
                        state
                            .packs
                            .iter()
                            .cloned()
                            .map(toml::Value::String)
                            .collect(),
                    ),
                );
            }
            if state.allow_classic_overrides {
                table.insert("allow_classic_overrides".into(), toml::Value::Boolean(true));
            }
            if !state.features.is_empty() {
                let mut ftable = toml::Table::new();
                for (k, v) in &state.features {
                    ftable.insert(k.clone(), toml::Value::Boolean(*v));
                }
                table.insert("features".into(), toml::Value::Table(ftable));
            }
            root.insert("experience".into(), toml::Value::Table(table));
        }
        let body = toml::to_string(&root).map_err(|e| format!("serialize config.toml: {e}"))?;
        let out = if body.is_empty() {
            CONFIG_HEADER.to_string()
        } else {
            format!("{CONFIG_HEADER}{body}")
        };
        setup::write_state(config, &path, out.as_bytes())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (PathBuf, Config) {
        let root = std::env::temp_dir().join(format!(
            "wrathplus-mgr-exp-{}-{}",
            std::process::id(),
            rand::random::<u32>()
        ));
        let repo = root.join("repo");
        let data = root.join("wow/Data");
        let target = repo.join("target");
        fs::create_dir_all(repo.join("crates/wrathplus")).unwrap();
        fs::write(repo.join("Cargo.toml"), "[workspace]\n").unwrap();
        fs::write(repo.join("crates/wrathplus/Cargo.toml"), "[package]\n").unwrap();
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&target).unwrap();
        let config = Config {
            repo,
            data,
            locale: "enUS".into(),
            server: "127.0.0.1:3724".into(),
            target,
        };
        (root, config)
    }

    #[test]
    fn launcher_experience_preserves_cvars_and_manages_packs() {
        let (root, config) = fixture();
        let state_dir = config.state_root();
        fs::create_dir_all(state_dir.join("mods/hd-textures")).unwrap();
        fs::create_dir_all(state_dir.join("mods/ui-pack")).unwrap();
        fs::create_dir_all(state_dir.join("mods/.hidden")).unwrap();
        fs::write(
            state_dir.join("config.toml"),
            "[cvars]\nFarclip = \"600\"\n",
        )
        .unwrap();

        let mut state = State::default();
        state.refresh(&config);
        assert_eq!(state.available_packs, vec!["hd-textures", "ui-pack"]);
        assert!(!state.plus);

        state.apply(Input::SetProfile(true), &config);
        state.apply(Input::ToggleFeature(2, false), &config); // bloom off
        state.apply(Input::TogglePack("hd-textures".into(), true), &config);
        state.apply(Input::TogglePack("ui-pack".into(), true), &config);
        state.apply(Input::MovePack("ui-pack".into(), -1), &config);

        let text = fs::read_to_string(state_dir.join("config.toml")).unwrap();
        let parsed: toml::Table = toml::from_str(&text).unwrap();
        assert_eq!(parsed["cvars"]["Farclip"].as_str(), Some("600"));
        assert_eq!(parsed["experience"]["profile"].as_str(), Some("plus"));
        assert_eq!(
            parsed["experience"]["features"]["bloom"].as_bool(),
            Some(false)
        );
        let packs: Vec<&str> = parsed["experience"]["packs"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(toml::Value::as_str)
            .collect();
        assert_eq!(packs, vec!["ui-pack", "hd-textures"]);

        let mut reloaded = State::default();
        reloaded.refresh(&config);
        assert!(reloaded.plus);
        assert_eq!(reloaded.packs, vec!["ui-pack", "hd-textures"]);
        assert_eq!(reloaded.features.get("bloom"), Some(&false));

        let _ = fs::remove_dir_all(root);
    }
}
