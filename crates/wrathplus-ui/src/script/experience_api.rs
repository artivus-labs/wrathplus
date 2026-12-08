//! In-game Lua bridge for WrathPlus Experience & Plus graphics settings.
//!
//! Backed by standalone `mlua` app_data so it stays completely separate from stock 3.3.5a model
//! state and emits zero custom host events. Classic remains the default; the host drains queued
//! [`ExperienceAction`]s each frame, mutates `Experience`, and persists `[experience]` on save.

use mlua::{Lua, MultiValue, Value};

/// One Experience feature row exposed to the in-game WrathPlus video options panel.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExperienceFeatureView {
    pub name: String,
    pub label: String,
    /// Configured toggle (independent of the Classic profile mask).
    pub configured: bool,
    /// Effective runtime state after the Classic mask.
    pub effective: bool,
    /// Requires a client restart to take effect (SSAO, Mod Packs).
    pub boot_only: bool,
}

/// Host-published snapshot of `Experience` read synchronously by Lua options controls.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ExperienceSnapshot {
    pub profile_plus: bool,
    pub allow_classic_overrides: bool,
    pub packs: Vec<String>,
    pub features: Vec<ExperienceFeatureView>,
    /// True while the host holds uncommitted or failed-to-save edits.
    pub dirty: bool,
    /// Last persistence error from `Save`, cleared on next edit, successful save, or revert.
    pub save_error: Option<String>,
}

/// Mutations queued by the in-game WrathPlus options panel for the host to apply.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExperienceAction {
    SetProfile(bool),
    SetFeature(String, bool),
    ResetDefaults,
    Save,
    Revert,
    EndTransaction,
}

#[derive(Default)]
struct Bridge {
    snapshot: ExperienceSnapshot,
    baseline: Option<ExperienceSnapshot>,
    actions: Vec<ExperienceAction>,
}

impl Bridge {
    fn ensure_baseline(&mut self) {
        if self.baseline.is_none() {
            self.baseline = Some(self.snapshot.clone());
        }
    }

    fn recompute_effective(&mut self) {
        for f in &mut self.snapshot.features {
            f.effective = if self.snapshot.profile_plus {
                f.configured
            } else {
                f.name == "asset_overrides" && self.snapshot.allow_classic_overrides && f.configured
            };
        }
    }
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Nil) => false,
        Some(Value::Boolean(b)) => *b,
        Some(Value::Integer(n)) => *n != 0,
        Some(Value::Number(n)) => *n != 0.0,
        Some(Value::String(s)) => {
            let s = s.to_string_lossy();
            !s.is_empty() && s != "0" && !s.eq_ignore_ascii_case("false")
        }
        Some(_) => true,
    }
}

fn parse_profile(v: Option<&Value>) -> Option<bool> {
    match v {
        Some(Value::Boolean(b)) => Some(*b),
        Some(Value::Integer(n)) => Some(*n != 0),
        Some(Value::Number(n)) => Some(*n != 0.0),
        Some(Value::String(s)) => match s.to_string_lossy().to_ascii_lowercase().as_str() {
            "plus" | "1" | "true" => Some(true),
            "classic" | "0" | "false" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

pub(super) fn install(lua: &Lua) -> mlua::Result<()> {
    lua.set_app_data(Bridge::default());
    let g = lua.globals();

    g.set(
        "WrathPlusGetExperience",
        lua.create_function(|lua, ()| {
            let b = lua.app_data_ref::<Bridge>().expect("experience bridge");
            let name = if b.snapshot.profile_plus {
                "plus"
            } else {
                "classic"
            };
            Ok(MultiValue::from_vec(vec![
                Value::Boolean(b.snapshot.profile_plus),
                Value::String(lua.create_string(name)?),
                Value::Integer(b.snapshot.packs.len() as i64),
            ]))
        })?,
    )?;

    g.set(
        "WrathPlusGetExperienceFeatureCount",
        lua.create_function(|lua, ()| {
            let b = lua.app_data_ref::<Bridge>().expect("experience bridge");
            Ok(b.snapshot.features.len() as i64)
        })?,
    )?;

    g.set(
        "WrathPlusGetExperienceFeatureInfo",
        lua.create_function(|lua, key: Value| {
            let b = lua.app_data_ref::<Bridge>().expect("experience bridge");
            let found = match key {
                Value::Integer(i) if i >= 1 => b.snapshot.features.get((i - 1) as usize),
                Value::Number(n) if n >= 1.0 => b.snapshot.features.get((n as usize) - 1),
                Value::String(s) => {
                    let s = s.to_string_lossy();
                    b.snapshot
                        .features
                        .iter()
                        .find(|f| f.name.eq_ignore_ascii_case(&s))
                }
                _ => None,
            };
            let Some(f) = found else {
                return Ok(MultiValue::new());
            };
            Ok(MultiValue::from_vec(vec![
                Value::String(lua.create_string(&f.name)?),
                Value::String(lua.create_string(&f.label)?),
                Value::Boolean(f.configured),
                Value::Boolean(f.effective),
                Value::Boolean(f.boot_only),
            ]))
        })?,
    )?;

    g.set(
        "WrathPlusGetExperienceTransaction",
        lua.create_function(|lua, ()| {
            let b = lua.app_data_ref::<Bridge>().expect("experience bridge");
            let err = match &b.snapshot.save_error {
                Some(msg) => Value::String(lua.create_string(msg)?),
                None => Value::Nil,
            };
            Ok(MultiValue::from_vec(vec![
                Value::Boolean(b.snapshot.dirty),
                err,
            ]))
        })?,
    )?;

    g.set(
        "WrathPlusSetExperienceProfile",
        lua.create_function(|lua, arg: Value| {
            let Some(plus) = parse_profile(Some(&arg)) else {
                return Ok(());
            };
            let mut b = lua.app_data_mut::<Bridge>().expect("experience bridge");
            b.ensure_baseline();
            b.snapshot.profile_plus = plus;
            b.snapshot.dirty = true;
            b.snapshot.save_error = None;
            b.recompute_effective();
            b.actions.push(ExperienceAction::SetProfile(plus));
            Ok(())
        })?,
    )?;

    g.set(
        "WrathPlusSetExperienceFeature",
        lua.create_function(|lua, (name, enabled): (String, Value)| {
            let enabled = truthy(Some(&enabled));
            let mut b = lua.app_data_mut::<Bridge>().expect("experience bridge");
            if b.snapshot
                .features
                .iter()
                .any(|f| f.name.eq_ignore_ascii_case(&name))
            {
                b.ensure_baseline();
                if let Some(f) = b
                    .snapshot
                    .features
                    .iter_mut()
                    .find(|f| f.name.eq_ignore_ascii_case(&name))
                {
                    let key = f.name.clone();
                    f.configured = enabled;
                    b.snapshot.dirty = true;
                    b.snapshot.save_error = None;
                    b.recompute_effective();
                    b.actions.push(ExperienceAction::SetFeature(key, enabled));
                }
            }
            Ok(())
        })?,
    )?;

    g.set(
        "WrathPlusSaveExperience",
        lua.create_function(|lua, ()| {
            let mut b = lua.app_data_mut::<Bridge>().expect("experience bridge");
            // Do NOT advance baseline optimistically: the host confirms commit via sync_experience.
            b.actions.push(ExperienceAction::Save);
            Ok(())
        })?,
    )?;

    g.set(
        "WrathPlusResetExperience",
        lua.create_function(|lua, ()| {
            let mut b = lua.app_data_mut::<Bridge>().expect("experience bridge");
            b.ensure_baseline();
            b.snapshot.profile_plus = false;
            b.snapshot.allow_classic_overrides = false;
            b.snapshot.packs.clear();
            b.snapshot.dirty = true;
            b.snapshot.save_error = None;
            for f in &mut b.snapshot.features {
                f.configured = !matches!(f.name.as_str(), "readable_text" | "ambient_occlusion");
            }
            b.recompute_effective();
            b.actions.push(ExperienceAction::ResetDefaults);
            Ok(())
        })?,
    )?;

    g.set(
        "WrathPlusRevertExperience",
        lua.create_function(|lua, ()| {
            let mut b = lua.app_data_mut::<Bridge>().expect("experience bridge");
            if let Some(prev) = b.baseline.take() {
                b.snapshot = prev;
            }
            b.snapshot.dirty = false;
            b.snapshot.save_error = None;
            b.actions.push(ExperienceAction::Revert);
            Ok(())
        })?,
    )?;

    g.set(
        "WrathPlusEndExperienceTransaction",
        lua.create_function(|lua, ()| {
            let mut b = lua.app_data_mut::<Bridge>().expect("experience bridge");
            if !b.snapshot.dirty {
                b.baseline = None;
            }
            b.actions.push(ExperienceAction::EndTransaction);
            Ok(())
        })?,
    )?;

    Ok(())
}

impl super::UiScript {
    /// Publish the host's live `Experience` snapshot into the VM.
    pub fn sync_experience(&self, snapshot: ExperienceSnapshot) {
        if let Some(mut b) = self.lua.app_data_mut::<Bridge>() {
            if !snapshot.dirty {
                b.baseline = None;
            }
            b.snapshot = snapshot;
        }
    }

    /// Drain queued Experience UI actions written by Lua since the last frame.
    pub fn drain_experience_actions(&self) -> Vec<ExperienceAction> {
        self.lua
            .app_data_mut::<Bridge>()
            .map(|mut b| std::mem::take(&mut b.actions))
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::script::UiScript;

    #[test]
    fn experience_lua_bridge_syncs_and_queues_actions() {
        let s = UiScript::new().unwrap();
        s.sync_experience(ExperienceSnapshot {
            profile_plus: false,
            allow_classic_overrides: false,
            packs: vec!["hd".into()],
            features: vec![
                ExperienceFeatureView {
                    name: "shadows".into(),
                    label: "Dynamic Shadows".into(),
                    configured: true,
                    effective: false,
                    boot_only: false,
                },
                ExperienceFeatureView {
                    name: "ambient_occlusion".into(),
                    label: "Ambient Occlusion (SSAO)".into(),
                    configured: false,
                    effective: false,
                    boot_only: true,
                },
            ],
            dirty: false,
            save_error: None,
        });

        let (is_plus, name, packs): (bool, String, i64) =
            s.eval("return WrathPlusGetExperience()").unwrap();
        assert_eq!((is_plus, name.as_str(), packs), (false, "classic", 1));
        assert_eq!(
            s.eval::<i64>("return WrathPlusGetExperienceFeatureCount()")
                .unwrap(),
            2
        );

        s.run(
            "WrathPlusSetExperienceProfile('plus') \
             WrathPlusSetExperienceFeature('shadows', false) \
             WrathPlusSaveExperience()",
        )
        .unwrap();

        let (fname, _, cfg, eff, boot): (String, String, bool, bool, bool) = s
            .eval("return WrathPlusGetExperienceFeatureInfo('shadows')")
            .unwrap();
        assert_eq!(
            (fname.as_str(), cfg, eff, boot),
            ("shadows", false, false, false)
        );

        assert_eq!(
            s.drain_experience_actions(),
            vec![
                ExperienceAction::SetProfile(true),
                ExperienceAction::SetFeature("shadows".into(), false),
                ExperienceAction::Save,
            ]
        );
        assert!(s.drain_experience_actions().is_empty());

        // Save does NOT advance baseline optimistically; simulate host ack before Reset->Revert.
        s.sync_experience(ExperienceSnapshot {
            profile_plus: true,
            allow_classic_overrides: false,
            packs: vec!["hd".into()],
            features: vec![
                ExperienceFeatureView {
                    name: "shadows".into(),
                    label: "Dynamic Shadows".into(),
                    configured: false,
                    effective: false,
                    boot_only: false,
                },
                ExperienceFeatureView {
                    name: "ambient_occlusion".into(),
                    label: "Ambient Occlusion (SSAO)".into(),
                    configured: false,
                    effective: false,
                    boot_only: true,
                },
            ],
            dirty: false,
            save_error: None,
        });

        // Reset must be preview-only (no Save) and Revert must restore packs immediately.
        s.run("WrathPlusResetExperience()").unwrap();
        let (is_plus, _, packs): (bool, String, i64) =
            s.eval("return WrathPlusGetExperience()").unwrap();
        assert_eq!((is_plus, packs), (false, 0));
        assert_eq!(
            s.drain_experience_actions(),
            vec![ExperienceAction::ResetDefaults]
        );

        s.run("WrathPlusRevertExperience()").unwrap();
        let (is_plus, _, packs): (bool, String, i64) =
            s.eval("return WrathPlusGetExperience()").unwrap();
        assert_eq!((is_plus, packs), (true, 1));
        assert_eq!(s.drain_experience_actions(), vec![ExperienceAction::Revert]);
    }
}
