//! Build-12340 equipment sets: the queries PaperDollFrame.lua:1118,2218,2227,2524 and
//! EquipmentManager.lua:297 read, over the sets a host publishes ([`UiScript::set_equipment_sets`]),
//! and the gear manager's mutations (PaperDollFrame.lua:2544, StaticPopup.lua:12,25,
//! EquipmentManager.lua:302), queued for the host ([`UiScript::take_equipment_set_requests`]).
//! Missing sets return no values, not fabricated records, tables or mutation success.

use super::{binding_abi, Model, ScriptValue, UiScript};
use mlua::{Lua, MultiValue, ObjectLike, Table, Value};

/// Equipment slots a set covers, `INVSLOT_HEAD` (1) to `INVSLOT_TABARD` (19).
pub const EQUIPMENT_SET_SLOTS: usize = 19;
/// `EQUIPMENT_SET_IGNORED_SLOT` (Constants.lua:235): the slot is left alone.
pub const EQUIPMENT_SET_IGNORED_SLOT: u32 = 1;
const ICON_PATH: &str = "Interface\\Icons\\";

/// One saved set as the gear manager reads it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct EquipmentSetView {
    /// The record's id (`[rec+0x10]`), the server's set index: sparse after a delete.
    pub id: u32,
    pub name: String,
    /// The icon's file name under `Interface\Icons`, as the server stores it.
    pub icon: String,
    /// Per slot: 0 empty, [`EQUIPMENT_SET_IGNORED_SLOT`], -1 an unknown item object, else its id.
    pub items: [i32; EQUIPMENT_SET_SLOTS],
    /// Per slot, `GetEquipmentSetLocations`' code: 0, 1 and -1 as in `items`, else where it is.
    pub locations: [i32; EQUIPMENT_SET_SLOTS],
    /// `EquipmentSetContainsLockedItems`.
    pub locked: bool,
}

/// A gear-manager gesture for the host; none of them succeeds until the server says so.
#[derive(Clone, Debug, PartialEq)]
pub enum EquipmentSetRequest {
    /// `SaveEquipmentSet(name, iconIndex)`: the worn items, minus the slots ignored for save.
    Save {
        name: String,
        icon: String,
        ignored: [bool; EQUIPMENT_SET_SLOTS],
    },
    Delete {
        name: String,
    },
    Use {
        name: String,
    },
    /// `RenameEquipmentSet(old, new)`: rename, then re-save the worn items under it (`0x5ade50`),
    /// minus the slots ignored for save.
    Rename {
        old: String,
        new: String,
        ignored: [bool; EQUIPMENT_SET_SLOTS],
    },
}

#[derive(Default)]
struct State {
    sets: Vec<EquipmentSetView>,
    ignored: [bool; EQUIPMENT_SET_SLOTS],
    requests: Vec<EquipmentSetRequest>,
    rename_owed: bool,
}

impl UiScript {
    /// Full replacement, in `GetEquipmentSetInfo`'s order; a change queues
    /// `EQUIPMENT_SETS_CHANGED`.
    pub fn set_equipment_sets(&mut self, sets: Vec<EquipmentSetView>) {
        // An immediate local rename must still publish the host acknowledgement's event.
        let rename_owed = self
            .lua
            .app_data_mut::<State>()
            .is_some_and(|mut state| std::mem::take(&mut state.rename_owed));
        let changed = match self.lua.app_data_mut::<State>() {
            Some(mut state) if state.sets != sets => {
                // A moved item changes `locations` alone, which is no set change.
                let moved = state.sets.len() == sets.len()
                    && state.sets.iter().zip(&sets).all(|(a, b)| {
                        let a = EquipmentSetView {
                            locations: b.locations,
                            ..a.clone()
                        };
                        a == *b
                    });
                state.sets = sets;
                !moved
            }
            _ => false,
        };
        if changed || rename_owed {
            self.queue_event("EQUIPMENT_SETS_CHANGED", Vec::new());
        }
    }

    pub fn take_equipment_set_requests(&mut self) -> Vec<EquipmentSetRequest> {
        self.lua
            .app_data_mut::<State>()
            .map(|mut s| std::mem::take(&mut s.requests))
            .unwrap_or_default()
    }

    /// `EQUIPMENT_SWAP_FINISHED(completed, setName)`, for a set use's result.
    pub fn equipment_swap_finished(&mut self, completed: bool, name: Option<String>) {
        self.queue_event(
            "EQUIPMENT_SWAP_FINISHED",
            vec![
                ScriptValue::Bool(completed),
                name.map_or(ScriptValue::Nil, ScriptValue::Str),
            ],
        );
    }
}

fn texture(icon: &str) -> String {
    format!("{ICON_PATH}{icon}")
}

fn find(lua: &Lua, name: &str) -> Option<EquipmentSetView> {
    let state = lua.app_data_ref::<State>()?;
    state.sets.iter().find(|s| s.name == name).cloned()
}

/// A 1-based equipment slot argument through `lua_tonumber` and `__ftol2`, outside 1..19 the
/// verb's usage line (`0x5ad78a`, `0x5ad7da`, `0x5ad84a`).
fn slot_arg(lua: &Lua, slot: Value, usage: &'static str) -> mlua::Result<usize> {
    let slot = binding_abi::ftol(binding_abi::coerced_number(lua, Some(slot)));
    usize::try_from(slot.wrapping_sub(1))
        .ok()
        .filter(|&s| s < EQUIPMENT_SET_SLOTS)
        .ok_or_else(|| mlua::Error::runtime(usage))
}

/// `SaveEquipmentSet`'s icon index (PaperDollFrame.lua:2491): `-slot` is the worn item's icon,
/// a positive index a macro icon. Kept by file name, as the server stores it.
fn icon_name(lua: &Lua, index: i64) -> mlua::Result<String> {
    let g = lua.globals();
    let path: Option<String> = if index < 0 {
        g.get::<mlua::Function>("GetInventoryItemTexture")?
            .call(("player", -index))?
    } else {
        g.get::<mlua::Function>("GetMacroIconInfo")?.call(index)?
    };
    let path = path.unwrap_or_else(|| texture("INV_Misc_QuestionMark"));
    Ok(path.rsplit(['\\', '/']).next().unwrap_or(&path).to_string())
}

/// A set name through `0x7e1830(name, buf, 0x20, 0x80, 1)`: pipes dropped (`0x7e17f0`), and
/// refused for invalid UTF-8 (`0x7e0ec0`), a CR, LF or `\n` (`0x7e1640`) or a 32nd code point
/// (`0x7e189d`-`0x7e18b0`).
fn set_name(raw: &[u8]) -> Option<String> {
    let name = std::str::from_utf8(raw).ok()?.replace('|', "");
    let broken = name.contains(['\r', '\n']) || name.contains("\\n");
    (!broken && name.chars().count() < 32).then_some(name)
}

fn queue(lua: &Lua, request: EquipmentSetRequest) {
    if let Some(mut state) = lua.app_data_mut::<State>() {
        state.requests.push(request);
    }
}

pub(super) fn install(lua: &Lua) -> mlua::Result<()> {
    lua.set_app_data(State::default());
    let globals = lua.globals();
    globals.set(
        "CanUseEquipmentSets",
        lua.create_function(|lua, ()| {
            // 0x5AD880 pushes one NUMBER from equipmentManager's integer value.
            // Native also gates on the equipment-use busy latch C1E956 (set by
            // 0x5ADDD8, cleared by result handler 0x5AF71C). This read-only
            // empty-set implementation never starts an equipment-set operation.
            let model = lua.app_data_ref::<Model>().expect("model");
            let enabled = model
                .cvars
                .get("equipmentmanager")
                .is_some_and(|slot| super::cvars::sstr_to_int(&slot.value) != 0);
            Ok(i32::from(enabled))
        })?,
    )?;
    globals.set(
        "GetNumEquipmentSets",
        lua.create_function(|lua, ()| Ok(lua.app_data_ref::<State>().map_or(0, |s| s.sets.len())))?,
    )?;
    // PickupEquipmentSet(setIndex) (`0x5af2c0`): the index-th set (`0x5ae580`, list order) onto
    // the cursor, mode 0xd (`0x520dc0`); nothing for an index naming none. Its grab sound
    // (`INTERFACESOUND_CURSORGRABOBJECT`) is the app's cursor-sound feed's.
    globals.set(
        "PickupEquipmentSet",
        lua.create_function(|lua, index: Value| {
            let index = lua
                .coerce_number(index)?
                .ok_or_else(|| mlua::Error::runtime("Usage: PickupEquipmentSet(setIndex)"))?
                .round_ties_even() as i64;
            let set = usize::try_from(index - 1).ok().and_then(|i| {
                lua.app_data_ref::<State>()
                    .and_then(|s| s.sets.get(i).cloned())
            });
            if let Some(set) = set {
                let mut model = lua.app_data_mut::<Model>().expect("model app_data");
                super::cursor::clear_cursor(&mut model);
                model.cursor = Some(super::CursorPayload::EquipmentSet(
                    super::CursorEquipmentSet {
                        texture: (!set.icon.is_empty())
                            .then(|| format!("Interface\\Icons\\{}", set.icon)),
                        name: set.name,
                    },
                ));
                super::cursor::queue_cursor_update(&mut model);
            }
            Ok(())
        })?,
    )?;
    globals.set(
        "GetEquipmentSetInfo",
        lua.create_function(|lua, index: Value| {
            // 0x5AF120 uses an unguarded tonumber, truncates, then checks 1..10.
            let index = binding_abi::coerced_number(lua, Some(index)) as i64 as i32;
            if !(1..=10).contains(&index) {
                return Err(mlua::Error::runtime("Usage: GetEquipmentSetInfo(setIndex)"));
            }
            let set = lua
                .app_data_ref::<State>()
                .and_then(|s| s.sets.get(index as usize - 1).cloned());
            // name, texture and the record id (`[rec+0x10]`, `0x5af193`).
            match set {
                Some(set) => Ok(MultiValue::from_vec(vec![
                    Value::String(lua.create_string(&set.name)?),
                    Value::String(lua.create_string(texture(&set.icon))?),
                    Value::Integer(i64::from(set.id)),
                ])),
                None => Ok(MultiValue::new()),
            }
        })?,
    )?;
    globals.set(
        "GetEquipmentSetInfoByName",
        lua.create_function(|lua, name: Value| {
            let usage = "Usage: GetEquipmentSetInfoByName(\"setName\")";
            let name = binding_abi::string_arg(lua, name, usage)?;
            // The bare icon name (`[rec+0x14]`, `0x5af220`) and the record id.
            match find(lua, &name) {
                Some(set) => Ok(MultiValue::from_vec(vec![
                    Value::String(lua.create_string(&set.icon)?),
                    Value::Integer(i64::from(set.id)),
                ])),
                None => Ok(MultiValue::new()),
            }
        })?,
    )?;
    // A missing set touches no table (`0x5aef90`, `0x5ae860`); `GetEquipmentSetItemIDs` fills a
    // fresh table for any non-table second argument, `GetEquipmentSetLocations` raises its usage.
    for (global, usage) in [
        (
            "GetEquipmentSetItemIDs",
            "Usage: GetEquipmentSetItemIDs(\"setName\" [, returnTable])",
        ),
        (
            "GetEquipmentSetLocations",
            "Usage: GetEquipmentSetLocations(\"setName\" [, returnTable])",
        ),
    ] {
        let locations = global == "GetEquipmentSetLocations";
        globals.set(
            global,
            lua.create_function(move |lua, (name, out): (Value, Value)| {
                if locations && !matches!(out, Value::Nil | Value::Table(_)) {
                    return Err(mlua::Error::runtime(usage));
                }
                let name = binding_abi::string_arg(lua, name, usage)?;
                let Some(set) = find(lua, &name) else {
                    return Ok(MultiValue::new());
                };
                let out = match out {
                    Value::Table(t) => t,
                    _ => lua.create_table()?,
                };
                let values = if locations { set.locations } else { set.items };
                for (slot, value) in values.iter().enumerate() {
                    out.raw_set(slot + 1, *value)?;
                }
                Ok(MultiValue::from_vec(vec![Value::Table(out)]))
            })?,
        )?;
    }
    globals.set(
        "EquipmentSetContainsLockedItems",
        lua.create_function(|lua, name: Value| {
            let usage = "Usage: EquipmentSetContainsLockedItems(\"setName\")";
            let name = binding_abi::string_arg(lua, name, usage)?;
            Ok(match find(lua, &name) {
                Some(set) => MultiValue::from_vec(vec![Value::Boolean(set.locked)]),
                None => MultiValue::new(),
            })
        })?,
    )?;
    globals.set(
        "SaveEquipmentSet",
        lua.create_function(|lua, (name, icon): (Value, Value)| {
            let usage = "Usage: SaveEquipmentSet(\"setName\", iconIndex)";
            let name = binding_abi::string_arg(lua, name, usage)?;
            let icon = icon_name(lua, binding_abi::coerced_number(lua, Some(icon)) as i64)?;
            let ignored = lua
                .app_data_ref::<State>()
                .map(|s| s.ignored)
                .unwrap_or_default();
            queue(
                lua,
                EquipmentSetRequest::Save {
                    name,
                    icon,
                    ignored,
                },
            );
            Ok(())
        })?,
    )?;
    // RenameEquipmentSet("oldName", "newName") (`0x5af910`): both `lua_isstring`, the new name
    // valid (`0x5af968`), then `0x5af400`: nothing unless the old set exists and no set holds the
    // new name. The effective name changes now; the host processes requests FIFO. Labelled:
    // the next feed emits one
    // EQUIPMENT_SETS_CHANGED, where 12340 renames at once and fires it twice (`0x5adfe7`,
    // `0x5af44b`).
    globals.set(
        "RenameEquipmentSet",
        lua.create_function(|lua, (old, new): (Value, Value)| {
            let usage = r#"Usage: RenameEquipmentSet("oldName", "newName")"#;
            let old = binding_abi::string_arg(lua, old, usage)?;
            let raw = lua.coerce_string(new)?;
            let raw = raw.ok_or_else(|| mlua::Error::runtime(usage))?;
            let new = set_name(&raw.as_bytes())
                .ok_or_else(|| mlua::Error::runtime("Invalid string for setName"))?;
            if find(lua, &old).is_some() && find(lua, &new).is_none() {
                let ignored = lua.app_data_ref::<State>().map(|s| s.ignored);
                let ignored = ignored.unwrap_or_default();
                if let Some(mut state) = lua.app_data_mut::<State>() {
                    if let Some(set) = state.sets.iter_mut().find(|s| s.name == old) {
                        set.name = new.clone();
                        state.rename_owed = true;
                    }
                }
                queue(lua, EquipmentSetRequest::Rename { old, new, ignored });
            }
            Ok(())
        })?,
    )?;
    const DELETE: &str = r#"Usage: DeleteEquipmentSet("setName")"#;
    for (global, usage) in [
        ("DeleteEquipmentSet", DELETE),
        ("UseEquipmentSet", r#"Usage: UseEquipmentSet("setName")"#),
    ] {
        globals.set(
            global,
            lua.create_function(move |lua, name: Value| {
                let name = binding_abi::string_arg(lua, name, usage)?;
                if find(lua, &name).is_some() {
                    let request = match global {
                        "UseEquipmentSet" => EquipmentSetRequest::Use { name },
                        _ => EquipmentSetRequest::Delete { name },
                    };
                    queue(lua, request);
                }
                Ok(())
            })?,
        )?;
    }
    // Action-bar equipment-set buttons are not modelled: picking a set up holds nothing.
    globals.set(
        "PickupEquipmentSetByName",
        lua.create_function(|lua, name: Value| {
            binding_abi::string_arg(lua, name, "Usage: PickupEquipmentSetByName(\"setName\")")?;
            Ok(())
        })?,
    )?;
    // The un-ignore verb raises another verb's line (`0xa16ca8`), as 12340 does.
    for (global, usage, ignore) in [
        (
            "EquipmentManagerIgnoreSlotForSave",
            "Usage: EquipmentManagerIgnoreSlotForSave(slot)",
            true,
        ),
        (
            "EquipmentManagerUnignoreSlotForSave",
            "Usage: UpdatePendingEquipmentSetSlot(slot)",
            false,
        ),
    ] {
        globals.set(
            global,
            lua.create_function(move |lua, slot: Value| {
                let slot = slot_arg(lua, slot, usage)?;
                if let Some(mut state) = lua.app_data_mut::<State>() {
                    state.ignored[slot] = ignore;
                }
                Ok(())
            })?,
        )?;
    }
    // A real boolean (`0x84e4d0` at `0x5ad7ef`); `EquipmentSetContainsLockedItems`'s is untraced.
    globals.set(
        "EquipmentManagerIsSlotIgnoredForSave",
        lua.create_function(|lua, slot: Value| {
            let slot = slot_arg(lua, slot, "Usage: EquipmentSetIsSlotIgnoredForSave(slot)")?;
            Ok(lua.app_data_ref::<State>().is_some_and(|s| s.ignored[slot]))
        })?,
    )?;
    globals.set(
        "EquipmentManagerClearIgnoredSlotsForSave",
        lua.create_function(|lua, ()| {
            if let Some(mut state) = lua.app_data_mut::<State>() {
                state.ignored = [false; EQUIPMENT_SET_SLOTS];
            }
            Ok(())
        })?,
    )?;
    // GameTooltip:SetEquipmentSet(name) (PaperDollFrame.lua:2524): the set's name, then the
    // tooltip's `OnTooltipSetEquipmentSet`. The equipped/bags/missing count lines are not drawn.
    // The handler runs after the content, as the 12340 cores do (`0x622dd0` runs `+0x514`).
    let tooltip: Table = lua.named_registry_value(super::tooltip::REG_TOOLTIP_METHODS)?;
    tooltip.set(
        "SetEquipmentSet",
        lua.create_function(|lua, (this, name): (Table, Value)| {
            let usage = "Usage: GameTooltip:SetEquipmentSet(\"setName\")";
            let name = binding_abi::string_arg(lua, name, usage)?;
            if let Some(set) = find(lua, &name) {
                this.call_method::<()>("SetText", set.name)?;
                let id = super::object::decode_id(&this)?;
                super::event::fire_widget_handler(lua, id, "OnTooltipSetEquipmentSet", vec![])?;
                this.call_method::<()>("Show", ())?;
            }
            Ok(())
        })?,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::script::UiScript;

    fn script() -> UiScript {
        UiScript::new().unwrap()
    }

    #[test]
    fn missing_sets_have_native_zero_result_arity() {
        script()
            .run(
                r#"
            assert(GetNumEquipmentSets()==0)
            assert(select('#',GetNumEquipmentSets())==1)
            for i=1,10 do assert(select('#',GetEquipmentSetInfo(i))==0) end
            for _,name in ipairs({'', 'missing', 123}) do
                assert(select('#',GetEquipmentSetInfoByName(name))==0)
                assert(select('#',GetEquipmentSetItemIDs(name))==0)
                assert(select('#',EquipmentSetContainsLockedItems(name))==0)
            end
            local work={17, keep='untouched'}
            assert(select('#',GetEquipmentSetItemIDs('missing',work))==0)
            assert(work[1]==17 and work.keep=='untouched')
            assert(select('#',GetEquipmentSetInfo('1.9'))==0)
        "#,
            )
            .unwrap();
    }

    /// `SetEquipmentSet` names the set and runs the tooltip's `OnTooltipSetEquipmentSet`.
    #[test]
    fn set_equipment_set_fires_its_tooltip_script() {
        let mut ui = script();
        ui.set_equipment_sets(vec![view("Tank", "INV_Shield_06")]);
        ui.run(
            r#"
            local owner = CreateFrame('Frame')
            local tip = CreateFrame('GameTooltip', 'EquipSetTip')
            tip:SetOwner(owner, 'ANCHOR_NONE')
            tip:SetScript('OnTooltipSetEquipmentSet', function(self) SEEN = self:GetName() end)
            tip:SetEquipmentSet('Tank')
            "#,
        )
        .unwrap();
        assert_eq!(ui.eval::<String>("return SEEN").unwrap(), "EquipSetTip");
    }

    fn view(name: &str, icon: &str) -> super::EquipmentSetView {
        let mut items = [0; super::EQUIPMENT_SET_SLOTS];
        (items[0], items[4], items[5]) = (40_000, 1, -1);
        let mut locations = items;
        locations[0] = 0x100001;
        super::EquipmentSetView {
            id: 0,
            name: name.into(),
            icon: icon.into(),
            items,
            locations,
            locked: false,
        }
    }

    #[test]
    fn published_sets_answer_the_gear_manager_and_changes_fire_once() {
        let mut ui = script();
        ui.run(
            r#"
            seen = {}
            local f = CreateFrame('Frame')
            f:RegisterEvent('EQUIPMENT_SETS_CHANGED')
            f:RegisterEvent('EQUIPMENT_SWAP_FINISHED')
            f:SetScript('OnEvent', function(_, e, a, b) seen[#seen+1] = {e, a, b} end)
        "#,
        )
        .unwrap();
        // Record ids 0 and 2, as after set 1 was deleted.
        let heal = super::EquipmentSetView {
            id: 2,
            ..view("Heal", "Spell_Holy_Heal")
        };
        let sets = vec![view("Tank", "INV_Shield_06"), heal];
        ui.set_equipment_sets(sets.clone());
        ui.set_equipment_sets(sets.clone());
        // An item moved into a bag changes its location only: no event.
        let mut moved = sets;
        moved[0].locations[0] = 0x300203;
        ui.set_equipment_sets(moved);
        ui.equipment_swap_finished(true, Some("Heal".into()));
        ui.tick(0.0);
        ui.run(
            r#"
            assert(#seen == 2, #seen)
            assert(seen[1][1] == 'EQUIPMENT_SETS_CHANGED')
            assert(seen[2][1] == 'EQUIPMENT_SWAP_FINISHED' and seen[2][2] == true and seen[2][3] == 'Heal')
            assert(GetNumEquipmentSets() == 2)
            local name, tex, id = GetEquipmentSetInfo(2)
            assert(name == 'Heal' and tex == 'Interface\\Icons\\Spell_Holy_Heal' and id == 2)
            local icon, id = GetEquipmentSetInfoByName('Heal')
            assert(icon == 'Spell_Holy_Heal' and id == 2, icon)
            local ids = GetEquipmentSetItemIDs('Tank')
            assert(#ids == 19 and ids[1] == 40000 and ids[5] == 1 and ids[2] == 0 and ids[6] == -1)
            local mine = {}
            assert(GetEquipmentSetItemIDs('Tank', mine) == mine and mine[1] == 40000)
            assert(GetEquipmentSetItemIDs('Tank', 5)[1] == 40000)
            local at = GetEquipmentSetLocations('Tank', mine)
            assert(at == mine and #at == 19 and at[1] == 0x300203 and at[2] == 0 and at[5] == 1)
            assert(at[6] == -1 and select('#', GetEquipmentSetLocations('missing', mine)) == 0)
            local usage = 'Usage: GetEquipmentSetLocations("setName" [, returnTable])'
            for _, args in ipairs({ {}, { 'Tank', 5 } }) do
                local ok, err = pcall(GetEquipmentSetLocations, unpack(args))
                assert(not ok and err:find(usage, 1, true), err)
            end
            assert(EquipmentSetContainsLockedItems('Tank') == false)
            assert(select('#', GetEquipmentSetInfo(3)) == 0)
        "#,
        )
        .unwrap();
    }

    #[test]
    fn gestures_queue_host_requests_and_only_for_known_sets() {
        use super::EquipmentSetRequest;
        let mut ui = script();
        ui.set_equipment_sets(vec![view("Tank", "INV_Shield_06")]);
        ui.run(
            r#"
            EquipmentManagerIgnoreSlotForSave(5)
            EquipmentManagerIgnoreSlotForSave(19)
            EquipmentManagerUnignoreSlotForSave(19.9)
            for verb, line in pairs({
                EquipmentManagerIgnoreSlotForSave = 'EquipmentManagerIgnoreSlotForSave',
                EquipmentManagerUnignoreSlotForSave = 'UpdatePendingEquipmentSetSlot',
                EquipmentManagerIsSlotIgnoredForSave = 'EquipmentSetIsSlotIgnoredForSave',
            }) do
                for _, slot in ipairs({0, 20}) do
                    local ok, err = pcall(_G[verb], slot)
                    assert(not ok and err:find('Usage: ' .. line .. '(slot)', 1, true), err)
                end
                assert(not pcall(_G[verb]))
            end
            assert(EquipmentManagerIsSlotIgnoredForSave(5) and not EquipmentManagerIsSlotIgnoredForSave(19))
            SaveEquipmentSet('PvP', 1)
            -- `0x5af910`: pipes dropped; a missing old set or a held new name sends nothing.
            RenameEquipmentSet('Tank', 'Bul|wark')
            RenameEquipmentSet('missing', string.rep('x', 31))
            RenameEquipmentSet('Tank', 'Tank')
            assert(not pcall(RenameEquipmentSet, 'Tank'))
            for _, bad in ipairs({string.rep('x', 32), 'a\nb', 'a\\nb', '\255'}) do
                local ok, err = pcall(RenameEquipmentSet, 'Tank', bad)
                assert(not ok and err:find('Invalid string for setName', 1, true), err)
            end
            EquipmentManagerClearIgnoredSlotsForSave()
            assert(not EquipmentManagerIsSlotIgnoredForSave(5))
            UseEquipmentSet('Bulwark')
            UseEquipmentSet('missing')
            DeleteEquipmentSet('Bulwark')
            DeleteEquipmentSet('missing')
            PickupEquipmentSetByName('Tank')
            assert(not pcall(SaveEquipmentSet))
            assert(not pcall(UseEquipmentSet))
        "#,
        )
        .unwrap();
        let requests = ui.take_equipment_set_requests();
        let mut ignored = [false; super::EQUIPMENT_SET_SLOTS];
        ignored[4] = true;
        let EquipmentSetRequest::Save {
            name,
            icon,
            ignored: got,
        } = &requests[0]
        else {
            panic!("{requests:?}");
        };
        assert_eq!((name.as_str(), *got), ("PvP", ignored));
        assert!(
            !icon.contains('\\'),
            "an icon file name, not a path: {icon}"
        );
        assert_eq!(
            requests[1..],
            [
                EquipmentSetRequest::Rename {
                    old: "Tank".into(),
                    new: "Bulwark".into(),
                    ignored,
                },
                EquipmentSetRequest::Use {
                    name: "Bulwark".into()
                },
                EquipmentSetRequest::Delete {
                    name: "Bulwark".into()
                },
            ]
        );
        assert!(ui.take_equipment_set_requests().is_empty());
    }

    #[test]
    fn immediate_rename_keeps_collisions_and_host_change_notification() {
        let mut ui = script();
        ui.set_equipment_sets(vec![
            view("Tank", "INV_Shield_06"),
            view("Heal", "INV_Shield_06"),
        ]);
        ui.tick(0.0);
        ui.run("n = 0 local f = CreateFrame('Frame') f:RegisterEvent('EQUIPMENT_SETS_CHANGED') f:SetScript('OnEvent', function() n = n + 1 end) RenameEquipmentSet('Tank', 'Bulwark') RenameEquipmentSet('Bulwark', 'Heal') UseEquipmentSet('Tank') assert(GetEquipmentSetInfoByName('Bulwark') ~= nil)").unwrap();
        assert_eq!(ui.take_equipment_set_requests().len(), 1);
        ui.set_equipment_sets(vec![
            view("Bulwark", "INV_Shield_06"),
            view("Heal", "INV_Shield_06"),
        ]);
        ui.tick(0.0);
        assert_eq!(ui.eval::<i64>("return n").unwrap(), 1);
        ui.set_equipment_sets(vec![
            view("Bulwark", "INV_Shield_06"),
            view("Heal", "INV_Shield_06"),
        ]);
        ui.tick(0.0);
        assert_eq!(ui.eval::<i64>("return n").unwrap(), 1);
    }

    #[test]
    fn renamed_sets_accept_followup_operations_in_one_callback() {
        use super::EquipmentSetRequest;
        for tail in [
            "UseEquipmentSet('Bulwark')",
            "DeleteEquipmentSet('Bulwark')",
            "RenameEquipmentSet('Bulwark', 'Wall')",
        ] {
            let mut ui = script();
            ui.set_equipment_sets(vec![view("Tank", "INV_Shield_06")]);
            ui.run(&format!("RenameEquipmentSet('Tank', 'Bulwark'); {tail}"))
                .unwrap();
            let requests = ui.take_equipment_set_requests();
            assert_eq!(requests.len(), 2, "{tail}: {requests:?}");
            assert!(
                matches!(&requests[0], EquipmentSetRequest::Rename { old, new, .. } if old == "Tank" && new == "Bulwark")
            );
            assert!(match &requests[1] {
                EquipmentSetRequest::Use { name } | EquipmentSetRequest::Delete { name } =>
                    name == "Bulwark",
                EquipmentSetRequest::Rename { old, new, .. } => old == "Bulwark" && new == "Wall",
                _ => false,
            });
        }
    }

    #[test]
    fn pickup_equipment_set_holds_the_set_and_reports_its_name() {
        let mut ui = script();
        ui.set_equipment_sets(vec![super::EquipmentSetView {
            name: "Tank".into(),
            icon: "INV_Shield_06".into(),
            ..Default::default()
        }]);
        ui.run("PickupEquipmentSet(2)").unwrap();
        assert!(ui
            .eval::<bool>("return select('#', GetCursorInfo()) == 0")
            .unwrap());
        ui.run("PickupEquipmentSet(1)").unwrap();
        assert!(ui
            .eval::<bool>("local k, n = GetCursorInfo() return k == 'equipmentset' and n == 'Tank'")
            .unwrap());
        ui.run("PlaceAction(3)").unwrap();
        assert!(
            ui.take_action_sets().is_empty(),
            "labelled: a set stays held"
        );
        assert!(ui.run("PickupEquipmentSet()").is_err());
    }

    #[test]
    fn availability_is_numeric_cvar_not_set_count() {
        script()
            .run(
                r#"
            assert(CanUseEquipmentSets()==0 and select('#',CanUseEquipmentSets())==1)
            assert(type(CanUseEquipmentSets())=='number')
            SetCVar('equipmentManager','1')
            assert(CanUseEquipmentSets()==1 and GetNumEquipmentSets()==0)
            SetCVar('equipmentManager','-1')
            assert(CanUseEquipmentSets()==1)
            SetCVar('equipmentManager','0')
            assert(CanUseEquipmentSets()==0)
        "#,
            )
            .unwrap();
    }

    #[test]
    fn invalid_arguments_raise_and_do_not_create_sets() {
        script().run(r#"
            for _,arg in ipairs({0,-1,11,false,{}}) do
                assert(not pcall(GetEquipmentSetInfo,arg))
            end
            assert(not pcall(GetEquipmentSetInfo))
            for _,query in ipairs({GetEquipmentSetInfoByName,GetEquipmentSetItemIDs,GetEquipmentSetLocations,EquipmentSetContainsLockedItems}) do
                assert(not pcall(query))
                assert(not pcall(query,false))
                assert(not pcall(query,{}))
            end
            assert(GetNumEquipmentSets()==0)
        "#).unwrap();
    }
}
