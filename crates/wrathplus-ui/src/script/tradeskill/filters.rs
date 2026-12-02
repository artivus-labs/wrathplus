//! Build 12340's trade skill filters: item level, name and makeable, and their getters.

use mlua::{Lua, MultiValue, Value};

use crate::script::binding_abi;
use crate::script::Model;

pub(super) fn install(lua: &Lua) -> mlua::Result<()> {
    let g = lua.globals();
    // SetTradeSkillItemLevelFilter(minLevel, maxLevel) (`0x5dd090` → `0x5dd030`): a change
    // rebuilds the list and fires `TRADE_SKILL_UPDATE`.
    g.set(
        "SetTradeSkillItemLevelFilter",
        lua.create_function(|lua, args: MultiValue| {
            let num = |i: usize| {
                args.get(i)
                    .and_then(|v| lua.coerce_integer(v.clone()).ok().flatten())
            };
            let (Some(min), Some(max)) = (num(0), num(1)) else {
                return Err(mlua::Error::runtime(
                    "Usage: SetTradeSkillItemLevelFilter(minLevel, maxLevel)",
                ));
            };
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            if model.trade_skill_level_filter != (min, max) {
                model.trade_skill_level_filter = (min, max);
                model.trade_skill_touched = true;
            }
            Ok(())
        })?,
    )?;
    // GetTradeSkillItemLevelFilter() (`0x5da170`): min, then max, `0, 0` while off.
    g.set(
        "GetTradeSkillItemLevelFilter",
        lua.create_function(|lua, ()| {
            Ok(lua
                .app_data_ref::<Model>()
                .expect("model app_data")
                .trade_skill_level_filter)
        })?,
    )?;
    // SetTradeSkillItemNameFilter(text) (`0x5dd070` → `0x5dcf60`): nil or "" clears; a change
    // fires `TRADE_SKILL_FILTER_UPDATE`.
    g.set(
        "SetTradeSkillItemNameFilter",
        lua.create_function(|lua, args: MultiValue| {
            let text = match args.front() {
                Some(Value::String(s)) => Some(s.to_string_lossy()),
                Some(v @ (Value::Integer(_) | Value::Number(_))) => lua
                    .coerce_string(v.clone())
                    .ok()
                    .flatten()
                    .map(|s| s.to_string_lossy()),
                _ => None,
            }
            .filter(|t| !t.is_empty())
            .map(|t| t.to_lowercase());
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            if model.trade_skill_name_filter != text {
                model.trade_skill_name_filter = text;
                model.trade_skill_filter_touched = true;
            }
            Ok(())
        })?,
    )?;
    // GetTradeSkillItemNameFilter() (`0x5da150`): the stored case-folded text, or nil.
    g.set(
        "GetTradeSkillItemNameFilter",
        lua.create_function(|lua, ()| {
            Ok(lua
                .app_data_ref::<Model>()
                .expect("model app_data")
                .trade_skill_name_filter
                .clone())
        })?,
    )?;
    // TradeSkillOnlyShowMakeable(flag) (`0x5dd3e0`).
    g.set(
        "TradeSkillOnlyShowMakeable",
        lua.create_function(|lua, args: MultiValue| {
            let on = binding_abi::bool_or_default(args.front(), false);
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            if model.trade_skill_only_makeable != on {
                model.trade_skill_only_makeable = on;
                model.trade_skill_touched = true;
            }
            Ok(())
        })?,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::tests::two_recipe_state;
    use crate::script::UiScript;

    /// Build 12340's filters hide by makeable count, name and level, each change owed its event;
    /// the description and recipe link read the visible row.
    #[test]
    fn wrath_filters_description_and_recipe_link() {
        let mut s = UiScript::new().unwrap();
        let mut state = two_recipe_state();
        state.recipes[0].description = Some("Weave a bolt.".into());
        s.set_trade_skill(Some(state));
        // Row 1 is the Cloth header, row 2 Simple Robe (tier 0), row 3 Bolt of Linen Cloth.
        assert_eq!(s.eval::<i64>("return GetNumTradeSkills()").unwrap(), 3);
        assert_eq!(
            s.eval::<String>("return GetTradeSkillDescription(3)")
                .unwrap(),
            "Weave a bolt."
        );
        assert!(s
            .eval::<bool>("return GetTradeSkillDescription(2) == nil")
            .unwrap());
        assert_eq!(
            s.eval::<String>("return GetTradeSkillRecipeLink(3)")
                .unwrap(),
            "|cffffd000|Henchant:2963|h[Tailoring: Bolt of Linen Cloth]|h|r"
        );
        s.run("TradeSkillOnlyShowMakeable(true)").unwrap();
        assert!(s.take_trade_skill_touched());
        assert_eq!(
            s.eval::<i64>("return GetNumTradeSkills()").unwrap(),
            2,
            "the robe has 0"
        );
        let getters = "local a, b = GetTradeSkillItemLevelFilter() \
                       return tostring(GetTradeSkillItemNameFilter()) .. ':' .. a .. '-' .. b";
        assert_eq!(s.eval::<String>(getters).unwrap(), "nil:0-0");
        s.run("TradeSkillOnlyShowMakeable(false) SetTradeSkillItemNameFilter('ROBE')")
            .unwrap();
        assert!(s.take_trade_skill_filter_touched());
        assert_eq!(s.eval::<i64>("return GetNumTradeSkills()").unwrap(), 2);
        assert_eq!(
            s.eval::<String>(getters).unwrap(),
            "robe:0-0",
            "stored folded"
        );
        s.run("SetTradeSkillItemNameFilter('') SetTradeSkillItemLevelFilter(5, 10)")
            .unwrap();
        assert_eq!(s.eval::<String>(getters).unwrap(), "nil:5-10");
        assert_eq!(
            s.eval::<i64>("return GetNumTradeSkills()").unwrap(),
            0,
            "both products are level 0, and an emptied group drops its header"
        );
        s.run("SetTradeSkillItemLevelFilter(0, 0) StopTradeSkillRepeat()")
            .unwrap();
        assert!(s.take_trade_skill_stop_repeat());
        assert!(s
            .eval::<bool>("local a, b = IsTradeSkillLinked() return a == nil and b == nil and GetTradeSkillListLink() == nil")
            .unwrap());
    }
}
