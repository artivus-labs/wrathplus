//! `GameTooltip:SetAction(slot)` (`0x631000`): the action-bar hover by the slot's payload, with
//! the macro builder `0x630d20`. It answers one value, 1 when the tooltip should be rebuilt while
//! hovered (`0x63136d`), which stock `ActionButton_SetTooltip` keeps as its `UpdateTooltip`.

use mlua::{Lua, ObjectLike, Table, Value};

use super::object::frame_handle_of;
use super::tooltip::{append_line, clear_content, fire_cleared, show_or_hide_empty};
use super::tooltip_spell::{set_spell_by_id, SpellRenderOpts};
use super::Model;
use crate::widget::FrameHandle;

/// The normal line colour both one-line branches use (`0xad2d30`).
const WHITE: [f32; 4] = [1.0, 1.0, 1.0, 1.0];

/// What the hovered slot shows.
enum Hover {
    /// An empty slot, or a payload with no builder here: nothing drawn.
    Nothing,
    /// A slot whose spell is Attack (`0x5a96d0`, through a macro's record too).
    Attack,
    Spell(u32),
    Item(u32),
    /// A macro: its name, or its record's item or spell under `#showtooltip`; `None` is gone.
    Macro(Option<MacroHover>),
}

struct MacroHover {
    name: String,
    show_tooltip: bool,
    dynamic: bool,
    item: u32,
    spell: i32,
}

fn hover(model: &Model, action: u32) -> Hover {
    let Some(a) = model.actions.get(&action) else {
        return Hover::Nothing;
    };
    let attack = |spell: i64| {
        let row = u32::try_from(spell)
            .ok()
            .and_then(|s| model.spell_catalog.get(&s));
        row.is_some_and(|r| r.attack)
    };
    if let Some(id) = super::macro_action_id(a.kind, a.action) {
        let Some(m) = model.macros.by_id(id) else {
            return Hover::Macro(None);
        };
        let r = model
            .macro_records
            .by_id
            .get(&id)
            .cloned()
            .unwrap_or_default();
        if r.item == 0 && attack(i64::from(r.spell)) {
            return Hover::Attack;
        }
        return Hover::Macro(Some(MacroHover {
            name: m.name.clone(),
            show_tooltip: r.show_tooltip,
            dynamic: r.dynamic,
            item: r.item,
            spell: r.spell,
        }));
    }
    match a.kind {
        super::action::ACTION_KIND_SPELL if attack(i64::from(a.action)) => Hover::Attack,
        super::action::ACTION_KIND_SPELL => Hover::Spell(a.action),
        super::action::ACTION_KIND_ITEM => Hover::Item(a.action),
        _ => Hover::Nothing,
    }
}

/// Clear the tooltip and show one white line, or hide it with none.
fn one_line(lua: &Lua, this: &Table, h: FrameHandle, line: Option<String>) -> mlua::Result<()> {
    clear_content(&mut lua.app_data_mut::<Model>().expect("model app_data"), h);
    fire_cleared(lua, h);
    if let Some(line) = line {
        append_line(lua, this, (line, WHITE), None, false)?;
    }
    show_or_hide_empty(lua, h);
    Ok(())
}

pub(super) fn install_methods(lua: &Lua, m: &Table) -> mlua::Result<()> {
    // Labelled: the spell and item builders here add no `ITEM_COOLDOWN_TIME` or live-stat line,
    // the lines that make 12340's builders answer 1 (`0x625032`, `0x62511d`), so those answer nil
    // and a macro under `#showtooltip` answers its dynamic flag alone.
    m.set(
        "SetAction",
        lua.create_function(|lua, (this, slot): (Table, Value)| {
            let Some(n) = lua.coerce_number(slot)? else {
                let name: Option<String> = this.call_method("GetName", ())?;
                let name = name.as_deref().unwrap_or("<unnamed>").to_string();
                return Err(mlua::Error::runtime(format!(
                    "Usage: {name}:SetAction(slot)"
                )));
            };
            let h = frame_handle_of(lua, &this)?;
            let action = u32::try_from(super::binding_abi::ftol(n)).unwrap_or(0);
            let shown = hover(
                &lua.app_data_ref::<Model>().expect("model app_data"),
                action,
            );
            let rank = SpellRenderOpts {
                show_rank: true,
                ..Default::default()
            };
            let refresh = match shown {
                Hover::Nothing => false,
                // The `ATTACK` string alone, then shown (`0x631084`-`0x6310b8`).
                Hover::Attack => {
                    let text: Option<String> = lua.globals().get("ATTACK")?;
                    one_line(lua, &this, h, text)?;
                    false
                }
                Hover::Spell(id) => {
                    set_spell_by_id(lua, &this, id, None, rank, None)?;
                    false
                }
                Hover::Item(id) => {
                    super::tooltip_item::render_by_id(lua, &this, id, None, None)?;
                    false
                }
                // `0x630d20`: a gone macro hides; without `#showtooltip`, or with nothing bound,
                // the name alone answers 0 (`0x630fd3`); else the item's or spell's tooltip, a
                // `-1` spell an empty one, answering the dynamic flag (`0x630ebd`, `0x630f95`).
                Hover::Macro(None) => {
                    one_line(lua, &this, h, None)?;
                    false
                }
                Hover::Macro(Some(m)) if !m.show_tooltip || (m.item, m.spell) == (0, 0) => {
                    one_line(lua, &this, h, Some(m.name))?;
                    false
                }
                Hover::Macro(Some(m)) => {
                    match (m.item, u32::try_from(m.spell)) {
                        (0, Ok(spell)) => set_spell_by_id(lua, &this, spell, None, rank, None)?,
                        (0, Err(_)) => one_line(lua, &this, h, None)?,
                        (item, _) => {
                            super::tooltip_item::render_by_id(lua, &this, item, None, None)?
                        }
                    }
                    m.dynamic
                }
            };
            Ok(match refresh {
                true => Value::Integer(1),
                false => Value::Nil,
            })
        })?,
    )
}
