//! Wrath secure-template and bar globals (`SecureTemplates.lua`, `TotemFrame.lua`,
//! `MainMenuBar.lua`), from build 12340's bindings: `CastSpellByID` (`0x53e060`), `RunMacro`
//! (`0x566e80`), `RunMacroText` (`0x566400`), `UnitCanAssist` (`0x60d690`),
//! `AllowAttributeChanges` (`0x49f210`), `DestroyTotem` (`0x51d520`), the addon memory pair
//! (`0x511530`/`0x511510`) and the CPU profiler beside it. The calls that act ride [`ScriptCall`]
//! in call order.

use mlua::{Lua, MultiValue, Value};

use super::{Model, ScriptCall};

fn push(lua: &Lua, call: ScriptCall) {
    lua.app_data_mut::<Model>()
        .expect("model app_data")
        .script_calls
        .push(call);
}

fn number(v: &Value) -> Option<f64> {
    match v {
        Value::Integer(i) => Some(*i as f64),
        Value::Number(f) => Some(*f),
        Value::String(s) => s.to_str().ok()?.trim().parse().ok(),
        _ => None,
    }
}

/// A run's button argument as `lua_tostring` reads it: a string or a number, else none.
fn button_text(lua: &Lua, v: Value) -> mlua::Result<Option<String>> {
    Ok(match v {
        Value::String(_) | Value::Integer(_) | Value::Number(_) => {
            lua.coerce_string(v)?.map(|s| s.to_string_lossy())
        }
        _ => None,
    })
}

pub(super) fn install(lua: &Lua) -> mlua::Result<()> {
    let g = lua.globals();
    // CastSpellByID(spellID[, target]): a spell in the player's book casts there, at the target
    // token's unit; else the pet book's casts through the pet. Unknown ids cast nothing.
    g.set(
        "CastSpellByID",
        lua.create_function(|lua, (id, target): (Value, Value)| {
            // The target is a bare `lua_tolstring` (`0x53e0c2`): a non-string is none.
            let target = super::binding_abi::optional_string(lua, &target);
            let Some(id) = number(&id).and_then(|n| u32::try_from(n as i64).ok()) else {
                return Err(mlua::Error::runtime(
                    "Usage: CastSpellByID(spellID[, target])",
                ));
            };
            let (player, pet) = {
                let model = lua.app_data_ref::<Model>().expect("model app_data");
                (
                    model.spellbook.slots.iter().any(|s| s.spell_id == id),
                    model.pet_book.slots.iter().any(|s| s.spell_id == id),
                )
            };
            let target = target.filter(|t| !t.is_empty());
            let on_self = target
                .as_deref()
                .is_some_and(|t| t.eq_ignore_ascii_case("player"));
            let call = Some((on_self, target));
            match (call, player, pet) {
                (Some((on_self, None)), true, _) => push(
                    lua,
                    ScriptCall::CastSpell {
                        spell_id: id,
                        on_self,
                    },
                ),
                (Some((_, Some(unit))), true, _) => {
                    push(lua, ScriptCall::CastSpellAt { spell_id: id, unit })
                }
                (Some((on_self, _)), false, true) => push(
                    lua,
                    ScriptCall::CastPetSpell {
                        spell_id: id,
                        on_self,
                    },
                ),
                _ => {}
            }
            Ok(())
        })?,
    )?;
    // RunMacro(index or name[, button]): the macro's lines, as `UseAction` runs a macro slot; the
    // button, argument 2 as a string (`0x566e80`), is what `GetRunningMacroButton` and the macro
    // `[button]` option read.
    g.set(
        "RunMacro",
        lua.create_function(|lua, (m, button): (Value, Value)| {
            let index = {
                let model = lua.app_data_ref::<Model>().expect("model app_data");
                match &m {
                    Value::String(s) if number(&m).is_none() => {
                        let name = s.to_str()?.to_string();
                        Some(model.macros.index_by_name(&name)).filter(|&i| i > 0)
                    }
                    _ => number(&m)
                        .and_then(|n| usize::try_from(n as i64).ok())
                        .filter(|&i| model.macros.get(i).is_some()),
                }
            };
            if let Some(index) = index {
                push(
                    lua,
                    ScriptCall::RunMacro {
                        index: index as u32,
                        button: button_text(lua, button)?,
                    },
                );
            }
            Ok(())
        })?,
    )?;
    g.set(
        "RunMacroText",
        lua.create_function(|lua, (text, button): (Value, Value)| {
            let Value::String(text) = text else {
                return Err(mlua::Error::runtime(
                    r#"Usage: RunMacroText("text" [, "button"])"#,
                ));
            };
            // The text is copied into a 1024-byte buffer (`0x566451`).
            let mut text = text.to_str()?.to_string();
            while text.len() > 1023 {
                text.pop();
            }
            let button = button_text(lua, button)?;
            push(lua, ScriptCall::RunMacroText { text, button });
            Ok(())
        })?,
    )?;
    // UnitCanAssist(unit, otherUnit): 1 when both resolve and the other unit takes help
    // (`0x7293d0`). Unresolved, labelled: the snapshot's friendly reaction with no attack stands
    // in for the reference's assist test.
    g.set(
        "UnitCanAssist",
        lua.create_function(|lua, (a, b): (Value, Value)| {
            let (Value::String(_), Value::String(b)) = (&a, &b) else {
                return Err(mlua::Error::runtime(
                    r#"Usage: UnitCanAssist("unit", "otherUnit")"#,
                ));
            };
            let other = b.to_str()?.to_string();
            let friend: Option<i64> = lua
                .globals()
                .get::<mlua::Function>("UnitIsFriend")?
                .call((a, other.clone()))?;
            let attack: Option<i64> = lua
                .globals()
                .get::<mlua::Function>("UnitCanAttack")?
                .call(("player", other))?;
            Ok((friend.is_some() && attack.is_none()).then_some(1))
        })?,
    )?;
    // Frame:AllowAttributeChanges(), the secure-attribute unlock; this trusted UI protects
    // nothing, so it changes nothing.
    let frames: mlua::Table = lua.named_registry_value(super::REG_FRAME_METHODS)?;
    frames.set(
        "AllowAttributeChanges",
        lua.create_function(|_, _: MultiValue| Ok(()))?,
    )?;
    g.set(
        "DestroyTotem",
        lua.create_function(|lua, v: Value| {
            let Some(slot) = number(&v) else {
                return Err(mlua::Error::runtime("Usage: DestroyTotem(slot)"));
            };
            let slot = slot.round() as i64;
            if !(1..=4).contains(&slot) {
                return Err(mlua::Error::runtime(
                    "Totem slot must be in range of 1 to 4",
                ));
            }
            push(
                lua,
                ScriptCall::DestroyTotem {
                    slot: (slot - 1) as u8,
                },
            );
            Ok(())
        })?,
    )?;
    // Per-addon allocation accounting (`0x511530`) is not kept by this VM: every addon reads 0 KB.
    g.set(
        "GetAddOnMemoryUsage",
        lua.create_function(|_, _: MultiValue| Ok(0))?,
    )?;
    g.set(
        "UpdateAddOnMemoryUsage",
        lua.create_function(|_, _: MultiValue| Ok(()))?,
    )?;
    install_cpu_usage(lua)
}

/// `GetEventCPUUsage`'s count: `0x81aa00` adds one per dispatch at `+0x48` (`0x81aa37`) whatever
/// `scriptProfile` says, and `ResetCPUUsage` zeroes it (`0x81a4fe`).
#[derive(Default)]
struct EventFires(u32);

/// A dispatch to an event a frame registered for; `0x81ac90` leaves before `0x81aa00` when its
/// list is empty (`0x81acc3`). Labelled: the `RegisterAllEvents` frames' share is not traced.
pub(super) fn count_event_fire(lua: &Lua) {
    if let Some(mut n) = lua.app_data_mut::<EventFires>() {
        n.0 = n.0.wrapping_add(1);
    }
}

/// The CPU profiler (`0x511610`-`0x511830`, `0x517890`) with `scriptProfile` off: the times
/// accumulate only under its flag (`[0xd3f798]` at `0x81a281`, the function profile's at
/// `0x84eea2`), so they read 0, and so does every function and frame count (`0x84ef12`).
fn install_cpu_usage(lua: &Lua) -> mlua::Result<()> {
    lua.set_app_data(EventFires::default());
    let g = lua.globals();
    g.set(
        "GetScriptCPUUsage",
        lua.create_function(|_, _: MultiValue| Ok(0))?,
    )?;
    g.set(
        "UpdateAddOnCPUUsage",
        lua.create_function(|_, _: MultiValue| Ok(()))?,
    )?;
    // `GetAddOnMemoryUsage`'s prologue; a name is not checked and a miss reads 0 (`0x85b5c2`).
    g.set(
        "GetAddOnCPUUsage",
        lua.create_function(|lua, key: Value| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            super::addon::addon_key(
                lua,
                &model,
                &key,
                "Usage: GetAddOnCPUUsage(index or \"name\")",
            )?;
            Ok(0)
        })?,
    )?;
    // `time, count`: `lua_type(1) == LUA_TFUNCTION` (`0x511735`), else its usage line.
    g.set(
        "GetFunctionCPUUsage",
        lua.create_function(|_, args: MultiValue| match args.front() {
            Some(Value::Function(_)) => Ok((0, 0)),
            _ => Err(mlua::Error::runtime(
                "Usage: GetFunctionCPUUsage(function[, includeSubroutines])",
            )),
        })?,
    )?;
    // `time, count` over the frame's script handlers (`0x816870`): a table (`0x5178a5`), its
    // `[0]` object (`0x5178ce`), a frame (`0x51790d`).
    g.set(
        "GetFrameCPUUsage",
        lua.create_function(|lua, args: MultiValue| {
            let Some(Value::Table(t)) = args.front() else {
                return Err(mlua::Error::runtime(
                    "Usage: GetFrameCPUUsage(frame[, includeChildren])",
                ));
            };
            if super::object::decode_id(t).is_err() {
                return Err(mlua::Error::runtime(
                    "GetFrameCPUUsage(): Couldn't find 'this' in frame object",
                ));
            }
            if super::object::frame_handle_of(lua, t).is_err() {
                return Err(mlua::Error::runtime(
                    "GetFrameCPUUsage(): Wrong object type, expected frame",
                ));
            }
            Ok((0, 0))
        })?,
    )?;
    // `time, count` summed over every event (`0x81a450`), which never reads its argument.
    g.set(
        "GetEventCPUUsage",
        lua.create_function(|lua, _: MultiValue| {
            Ok((0, lua.app_data_ref::<EventFires>().map_or(0, |n| n.0)))
        })?,
    )?;
    g.set(
        "ResetCPUUsage",
        lua.create_function(|lua, _: MultiValue| {
            lua.set_app_data(EventFires::default());
            Ok(())
        })?,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::script::{ScriptCall, SpellBookState, SpellSlotView, UiScript};

    #[test]
    fn calls_ride_the_queue_in_native_shapes() {
        let mut s = UiScript::new().unwrap();
        s.set_spellbook(SpellBookState {
            tabs: Vec::new(),
            slots: vec![SpellSlotView {
                spell_id: 133,
                ..Default::default()
            }],
        });
        s.run(
            r#"CastSpellByID(133) CastSpellByID(133, "player") CastSpellByID(133, "focus")
            CastSpellByID(999) RunMacroText("/say hi") DestroyTotem(2)
            assert(not pcall(DestroyTotem, 5) and not pcall(CastSpellByID))
            assert(GetAddOnMemoryUsage("Blizzard_TimeManager") == 0)"#,
        )
        .unwrap();
        // The CPU profiler with `scriptProfile` off: times read 0, the event count moves.
        s.run(
            r##"local n = function(...) return select("#", ...) end
            local f = CreateFrame("Frame") f:RegisterEvent("BAG_UPDATE")
            assert(n(GetScriptCPUUsage()) == 1 and n(UpdateAddOnCPUUsage()) == 0)
            assert(n(ResetCPUUsage()) == 0 and GetAddOnCPUUsage("Nope") == 0)
            assert(n(GetFunctionCPUUsage(print, true)) == 2 and n(GetFrameCPUUsage(f)) == 2)
            local ok, e = pcall(GetFunctionCPUUsage)
            assert(not ok and e:find("Usage: GetFunctionCPUUsage(function[, includeSubroutines])", 1, true))
            ok, e = pcall(GetFrameCPUUsage, {})
            assert(e:find("GetFrameCPUUsage(): Couldn't find 'this' in frame object", 1, true))
            ok, e = pcall(GetFrameCPUUsage, f:CreateTexture())
            assert(e:find("GetFrameCPUUsage(): Wrong object type, expected frame", 1, true))
            ok, e = pcall(GetAddOnCPUUsage, 1)
            assert(e:find("AddOn index must be in the range of 1 to 0", 1, true))"##,
        )
        .unwrap();
        s.fire_event("BAG_UPDATE", vec![]);
        // A real 12340 event no frame here registered: the census of fired names
        // (`every_event_we_fire_is_an_event_the_reference_has`) reads this call too.
        s.fire_event("PLAYER_MONEY", vec![]);
        let count = r#"return select(2, GetEventCPUUsage("PLAYER_MONEY"))"#;
        assert_eq!(s.eval::<i64>(count).unwrap(), 1);
        s.run("ResetCPUUsage()").unwrap();
        assert_eq!(
            s.eval::<(i64, i64)>("return GetEventCPUUsage()").unwrap(),
            (0, 0)
        );
        assert_eq!(
            s.take_script_calls(),
            [
                ScriptCall::CastSpell {
                    spell_id: 133,
                    on_self: false
                },
                ScriptCall::CastSpellAt {
                    spell_id: 133,
                    unit: "player".into()
                },
                ScriptCall::CastSpellAt {
                    spell_id: 133,
                    unit: "focus".into()
                },
                ScriptCall::RunMacroText {
                    text: "/say hi".into(),
                    button: None,
                },
                ScriptCall::DestroyTotem { slot: 1 },
            ]
        );
    }
}
