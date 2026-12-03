//! The service-state filter behind `GetTrainerServiceTypeFilter`/`SetTrainerServiceTypeFilter`.
//!
//! 12340 keeps it in the CVar `serviceTypeFilter` (registered at `0x51ed64`, default `"3"`, record
//! `ds:0xbd09e4`), so it outlives the VM and is saved with the config file. The rebuild (`0x594ba0`)
//! keeps a service when `mask & 1 << state` is set, with the state as [`TrainerServiceCategory`]'s
//! filter slot. The setter (`0x595ec0`) is the CVar's only writer, and no list packet resets it.

use mlua::{Lua, MultiValue, Value};

use super::super::cvars::{set_from_engine, sstr_to_int, CvarSlot};
use super::super::{binding_abi, Model};
use super::{queue_trainer_update, TrainerServiceCategory};

const CVAR: &str = "serviceTypeFilter";
const DEFAULT_MASK: &str = "3";
/// `SetTrainerServiceTypeFilter("all", …)` stores every bit (`0x595f06`).
const ALL_MASK: u32 = 7;

/// The live mask, read through the CVar's integer value like `*(rec + 0x30)`.
fn mask(model: &Model) -> u32 {
    let value = model
        .cvars
        .get(&CVAR.to_ascii_lowercase())
        .map_or(DEFAULT_MASK, |s| s.value.as_str());
    sstr_to_int(value) as u32
}

/// Whether the filter lets services of this state through.
pub(super) fn shows(model: &Model, category: TrainerServiceCategory) -> bool {
    mask(model) & 1 << category.filter_slot() != 0
}

/// `0x594fe0`: write the CVar, then the caller's rebuild and `TRAINER_UPDATE`. A VM the host never
/// seeded registers the row itself, as the client always has it.
fn store(model: &mut Model, mask: u32) {
    model
        .cvars
        .entry(CVAR.to_ascii_lowercase())
        .or_insert_with(|| CvarSlot {
            name: CVAR.to_string(),
            value: DEFAULT_MASK.to_string(),
            default: DEFAULT_MASK.to_string(),
            latched: false,
            pending: None,
        });
    set_from_engine(model, CVAR, mask.to_string());
    queue_trainer_update(model);
}

/// The type string's slot (`0x593db0`), else the bindings' own error.
fn slot(kind: Option<&str>, bad: &'static str) -> mlua::Result<usize> {
    TrainerServiceCategory::from_filter_str(kind.unwrap_or_default())
        .map(TrainerServiceCategory::filter_slot)
        .ok_or_else(|| mlua::Error::runtime(bad))
}

pub(super) fn register(lua: &Lua, g: &mlua::Table) -> mlua::Result<()> {
    // `0x593e10`: 1 or nil; a missing or unknown type raises.
    g.set(
        "GetTrainerServiceTypeFilter",
        lua.create_function(|lua, kind: Option<String>| {
            if kind.is_none() {
                return Err(mlua::Error::runtime(
                    "Usage: GetTrainerServiceTypeFilter(\"type\")",
                ));
            }
            let bit = slot(
                kind.as_deref(),
                "Bad service type in GetTrainerServiceTypeFilter",
            )?;
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            Ok(binding_abi::flag(mask(&model) & 1 << bit != 0))
        })?,
    )?;
    // `0x595ec0`: "all" stores every bit; otherwise the bit goes on or off, or on alone when the
    // third argument is set. Every accepted call rebuilds and fires, moved bit or not.
    g.set(
        "SetTrainerServiceTypeFilter",
        lua.create_function(
            |lua, (kind, on, exclusive): (Option<String>, Value, Value)| {
                let Some(kind) = kind else {
                    return Err(mlua::Error::runtime(
                        "Usage: SetTrainerServiceTypeFilter(\"type\", on/off [, exclusive])",
                    ));
                };
                let mut model = lua.app_data_mut::<Model>().expect("model app_data");
                if kind.eq_ignore_ascii_case("all") {
                    store(&mut model, ALL_MASK);
                    return Ok(());
                }
                let bit = 1
                    << slot(
                        Some(&kind),
                        "Bad service type in SetTrainerServiceTypeFilter",
                    )?;
                // on/off and exclusive pass `lua_isnumber`, truncated (`0x595f5d`, `0x595fba`).
                let Some(on) = binding_abi::optional_number(lua, Some(&on)) else {
                    return Err(mlua::Error::runtime(
                        "Missing on/off parameter in SetTrainerServiceTypeFilter",
                    ));
                };
                let exclusive = binding_abi::optional_number(lua, Some(&exclusive));
                let old = mask(&model);
                let new = if binding_abi::ftol(on) == 0 {
                    old & !bit
                } else if exclusive.is_some_and(|n| binding_abi::ftol(n) != 0) {
                    bit
                } else {
                    old | bit
                };
                store(&mut model, new);
                Ok(())
            },
        )?,
    )?;
    // The skill-line filter (`0xc0e4ac`), a plain mask by line index that each list resets.
    // GetTrainerSkillLineFilter(index) (`0x593eb0`): `<= 0` asks whether every line shows.
    g.set(
        "GetTrainerSkillLineFilter",
        lua.create_function(|lua, index: Value| {
            let usage = "Usage: GetTrainerSkillLineFilter(index)";
            let i = binding_abi::ftol_arg(lua, index, usage)?.wrapping_sub(1);
            let (mask, lines) = line_mask(&lua.app_data_ref::<Model>().expect("model app_data"));
            let on = |b: i32| mask & 1u32.wrapping_shl(b as u32) != 0;
            if i >= lines {
                return Err(mlua::Error::runtime(
                    "Bad skill line in GetTrainerSkillLineFilter",
                ));
            }
            Ok(binding_abi::flag(if i < 0 {
                (0..lines).all(on)
            } else {
                on(i)
            }))
        })?,
    )?;
    // SetTrainerSkillLineFilter(index [, on, exclusive]) (`0x596010`): `<= 0` shows every line;
    // else `on` must be a number, and a non-zero numeric `exclusive` shows the line alone.
    g.set(
        "SetTrainerSkillLineFilter",
        lua.create_function(|lua, args: MultiValue| {
            let arg = |n: usize| args.get(n).cloned().unwrap_or(Value::Nil);
            let usage = "Usage: SetTrainerSkillLineFilter(index [, on\\off, exclusive])";
            let i = binding_abi::ftol_arg(lua, arg(0), usage)?.wrapping_sub(1);
            let (mask, lines) = line_mask(&lua.app_data_ref::<Model>().expect("model app_data"));
            let new = if i < 0 {
                u32::MAX
            } else if i >= lines {
                return Err(mlua::Error::runtime(
                    "Bad skill line in SetTrainerSkillLineFilter",
                ));
            } else {
                let missing = "Missing on//off parameter in SetTrainerSkillLineFilter";
                let bit = 1u32.wrapping_shl(i as u32);
                if binding_abi::ftol_arg(lua, arg(1), missing)? == 0 {
                    mask & !bit
                } else if lua
                    .coerce_number(arg(2))?
                    .is_some_and(|n| binding_abi::ftol(n) != 0)
                {
                    bit
                } else {
                    mask | bit
                }
            };
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            model.trainer_line_mask = new;
            queue_trainer_update(&mut model);
            Ok(())
        })?,
    )?;
    Ok(())
}

/// The skill-line mask and the open trainer's line count (`0xc0e4a4`).
fn line_mask(model: &Model) -> (u32, i32) {
    let lines = model.trainer.as_ref().map_or(0, |t| t.groups.len());
    (model.trainer_line_mask, lines as i32)
}

#[cfg(test)]
mod tests {
    use crate::script::UiScript;

    fn mask(s: &UiScript) -> Option<String> {
        s.cvar("serviceTypeFilter")
    }

    /// `0x595ec0`'s three arms over the CVar, and the errors `0x593e10`/`0x595ec0` raise.
    #[test]
    fn the_setter_moves_one_bit_all_bits_or_one_bit_alone() {
        let mut s = UiScript::new().unwrap();
        let on = |s: &UiScript, kind: &str| {
            s.eval::<bool>(&format!(
                "return GetTrainerServiceTypeFilter('{kind}') == 1"
            ))
            .unwrap()
        };
        assert!(on(&s, "available") && on(&s, "unavailable") && !on(&s, "used"));
        s.run("SetTrainerServiceTypeFilter('used', 1)").unwrap();
        assert_eq!(mask(&s).as_deref(), Some("7"));
        s.run("SetTrainerServiceTypeFilter('available', 0)")
            .unwrap();
        assert_eq!(mask(&s).as_deref(), Some("6"));
        s.run("SetTrainerServiceTypeFilter('unavailable', 1, 1)")
            .unwrap();
        assert_eq!(mask(&s).as_deref(), Some("2"), "exclusive: the bit alone");
        s.run("SetTrainerServiceTypeFilter('all')").unwrap();
        assert_eq!(mask(&s).as_deref(), Some("7"), "\"all\" needs no on/off");
        assert_eq!(
            s.take_cvar_changes().last(),
            Some(&("serviceTypeFilter".to_string(), "7".to_string())),
            "every write queues for the config file"
        );
        assert!(s.run("GetTrainerServiceTypeFilter('bogus')").is_err());
        assert!(s.run("SetTrainerServiceTypeFilter('used')").is_err());
        // on/off and exclusive pass `lua_isnumber` and truncate (`0x595f5d`, `0x595fba`).
        assert!(s.run("SetTrainerServiceTypeFilter('used', true)").is_err());
        s.run("SetTrainerServiceTypeFilter('used', '0.5') SetTrainerServiceTypeFilter('available', 1, true)")
            .unwrap();
        assert_eq!(
            mask(&s).as_deref(),
            Some("3"),
            "\"0.5\" clears, `true` is not exclusive"
        );
        assert!(s.run("SetTrainerServiceTypeFilter()").is_err());
    }
}
