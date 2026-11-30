//! Build 12340's macro icon resolver `0x566ac0`, `GetMacroInfo`'s texture: a dynamic macro on no
//! bar is read again first, as no frame walk polls it, and a stored question mark shows the
//! record's item or spell icon. The bar's face of a macro slot is the host's, from the same rules.

use mlua::Lua;

use super::Model;

/// `0x566ac0`'s literal (`0xa0f850`), compared with `strncmp` against the stored icon name.
const QUESTION_MARK: &str = "Interface\\Icons\\INV_Misc_QuestionMark";

/// Macro `id`'s icon. An item is its template's display icon, the question mark when uncached or
/// without one (`0x67ca30` → `0x70a910`); a spell its `SpellIcon` row, else the stored icon.
/// Labelled: the spell's `ActiveIconID` while its aura is up (`0x566bd5`) is the bar's alone.
pub(super) fn macro_icon(lua: &Lua, id: u32) -> Option<String> {
    let off_bar_dynamic = {
        let model = lua.app_data_ref::<Model>().expect("model app_data");
        let on_bar = (model.actions.iter())
            .any(|(&a, s)| a <= 144 && super::macro_action_id(s.kind, s.action) == Some(id));
        !on_bar
            && model
                .macro_records
                .by_id
                .get(&id)
                .is_some_and(|r| r.dynamic)
    };
    // Its result is ignored: no event follows (`0x566b10`).
    if off_bar_dynamic {
        super::wrath_macro_reader::evaluate(lua, id);
    }
    let model = lua.app_data_ref::<Model>().expect("model app_data");
    let stored = model.macros.by_id(id)?.texture.clone();
    let record = model.macro_records.by_id.get(&id);
    match record.map(|r| (r.item, r.spell)) {
        _ if stored.as_deref() != Some(QUESTION_MARK) => stored,
        Some((0, spell)) => u32::try_from(spell)
            .ok()
            .and_then(|s| model.spell_catalog.get(&s)?.texture.clone())
            .or(stored),
        Some((item, _)) => {
            let icon = model.item_templates.get(&item).and_then(|t| t.icon.clone());
            Some(icon.unwrap_or_else(|| QUESTION_MARK.into()))
        }
        None => stored,
    }
}
