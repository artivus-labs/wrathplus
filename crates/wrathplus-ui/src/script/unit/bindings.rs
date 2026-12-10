//! The `Unit*` global registrations, over the per-token [`UnitState`](super::UnitState) snapshots.
//! Every predicate answers the number 1 or nil through [`super::unit_predicate`] or
//! [`flag`](super::super::binding_abi::flag): no binding in the reference's unit table (`0x850438`)
//! calls `lua_pushboolean` (`0x84e4d0`), though `IsPetAttackActive` (`0x5d3160`) outside it does.

use mlua::{Lua, Value};

use super::super::binding_abi::{flag, optional_string, string_arg};
use super::super::calls::ScriptCall;
use super::super::Model;
use super::{
    classification_word, grey_band, pick_unit_token, unit_predicate, unknownobject, with_unit,
    PlayerRecord, SelectionRequest, UnitState,
};

/// The `"player"` fast path of `UnitName`, `UnitRace`, `UnitClass` and `UnitSex`, never
/// `UnitLevel`: the record's answer when the token equals `"player"` (`0x847894`) whole and
/// case-insensitively; any other token, `"playerfoo"` included, goes to the resolver.
/// `UnitClass`'s pair, the localized name and the uppercase token, or `nil, nil`. Build 12340's
/// `UnitClassBase` (`0x610040`) answers the same pair: the names carried here have no sex-specific
/// forms.
pub(in crate::script) fn class_pair(
    lua: &Lua,
    token: Value,
    usage: &'static str,
) -> mlua::Result<(Value, Value)> {
    let token = Some(crate::script::binding_abi::string_arg(lua, token, usage)?);
    // The `"player"` arm reads the record's class byte (`0x6b1080`, `0xc79e89`); the second
    // return is the uppercase token.
    let pair = match player_record_arm(lua, &token, |r| r.class.clone()) {
        Some(pair) => pair,
        None => with_unit(lua, &token, None, |u| {
            u.class.clone().zip(u.class_file.clone())
        })?,
    };
    match pair {
        Some((loc, file)) => Ok((
            Value::String(lua.create_string(&loc)?),
            Value::String(lua.create_string(&file)?),
        )),
        None => Ok((Value::Nil, Value::Nil)),
    }
}

fn player_record_arm<T>(
    lua: &Lua,
    token: &Option<String>,
    f: impl FnOnce(&PlayerRecord) -> T,
) -> Option<T> {
    if !token
        .as_deref()
        .is_some_and(|t| t.eq_ignore_ascii_case("player"))
    {
        return None;
    }
    let model = lua.app_data_ref::<Model>().expect("model app_data");
    Some(f(&model.player_record))
}

/// `UNIT_DYNFLAG_DEAD` (dynamic flags bit 5), which `UnitIsFeignDeath` reads too (`0x60f442`).
const UNIT_DYNFLAG_DEAD: u32 = 0x20;

/// The feign gate of `UnitHealth` (`0x60ebe6`), `UnitPower` (`0x60ee1c`), `UnitIsDead`
/// (`0x60f50d`) and `UnitIsDeadOrGhost` (`0x60f71a`): a held unit flagged `UNIT_DYNFLAG_DEAD`
/// reads dead, unless `0x512a30` exempts it as us, our pet or a group member or its pet.
pub(in crate::script) fn feign_masked(model: &Model, u: &UnitState) -> bool {
    u.has_object && u.dynamic_flags & UNIT_DYNFLAG_DEAD != 0 && !model.ours_or_grouped(u.guid)
}

/// Register the `Unit*` globals.
pub(in crate::script) fn install(lua: &Lua) -> mlua::Result<()> {
    let g = lua.globals();

    // `UnitIsVisible(unit)` (`0x516030`): whether the client holds the unit's object, nothing else.
    // Not `UnitExists`: an out-of-range party member exists through its roster entry, unseen.
    g.set(
        "UnitIsVisible",
        lua.create_function(|lua, token: Value| {
            unit_predicate(lua, &optional_string(lua, &token), |u| u.has_object)
        })?,
    )?;

    // `UnitIsTapped`/`UnitIsTappedByPlayer` (`0x611130`/`0x6111b0`): the object is present and its
    // `UNIT_DYNAMIC_FLAGS` has the mask bit, nothing more. Unlike `UnitIsVisible` they gate with
    // `lua_isstring`: another type raises `Usage:`, and a number is a token naming nobody.
    for (name, usage, by_player) in [
        ("UnitIsTapped", r#"Usage: UnitIsTapped("unit")"#, false),
        (
            "UnitIsTappedByPlayer",
            r#"Usage: UnitIsTappedByPlayer("unit")"#,
            true,
        ),
    ] {
        g.set(
            name,
            lua.create_function(move |lua, token: Value| {
                let token = Some(crate::script::binding_abi::string_arg(lua, token, usage)?);
                let hit = with_unit(lua, &token, false, |u| {
                    if by_player {
                        u.tapped_by_player
                    } else {
                        u.tapped
                    }
                })?;
                Ok(flag(hit))
            })?,
        )?;
    }

    // `UnitIsPartyLeader(unit)` (`0x60c770`): a held player's `PLAYER_FLAGS` bit 0x1, for a
    // stranger leading their own party, or the resolver's guid equal to the group leader's
    // (`0x60c7cb`). No zero guard (unlike `IsPartyLeader`, `0x52ccd0`) and no `Usage:` gate: nil
    // or a token that does not parse leaves guid 0, which matches the zeroed leader, so it answers
    // 1 while ungrouped; a recognised token naming nobody is the sentinel and never matches.
    g.set(
        "UnitIsPartyLeader",
        lua.create_function(|lua, token: Value| {
            let token = super::token::token_text(lua, &token);
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            let by_flag = token
                .as_ref()
                .and_then(|t| model.unit(t))
                .is_some_and(|u| u.group_leader);
            let guid = token.map_or(0, |t| model.resolve_token(&t).guid);
            Ok(flag(by_flag || guid == model.party.leader_guid))
        })?,
    )?;

    g.set(
        "UnitName",
        lua.create_function(|lua, token: Value| {
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitName("unit")"#,
            )?);
            // Two values (`0x60e95b`, `0x60e965`): the name, and the realm, which the getter
            // returns only when non-empty (`0x72a12d`), so nil for a same-realm player or a
            // non-player and always nil in single-realm wrathplus. A second argument is not read.
            // The name is nil only for an empty `"player"` buffer (`0x6b1060`, then
            // `lua_pushstring(NULL)`, `0x84e356`), GUID 0 (`0x60e7da`) or the GUID
            // `0xffffffff_fffffffe` (`0x60e7e0`), which wrathplus never models; otherwise a string,
            // `UNKNOWNOBJECT` until the name cache answers (`0x60e951`, `0x72a24d`), as for a new
            // pet. A seated snapshot answers even where `exists` is false; the `"player"` arm
            // (`0x60e78b`) reads the local name buffer (`0xc79d18`), never the unit.
            if let Some(seeded) = player_record_arm(lua, &token, |r| r.name.clone()) {
                let name = if seeded.is_empty() {
                    Value::Nil
                } else {
                    Value::String(lua.create_string(&seeded)?)
                };
                return Ok((name, Value::Nil));
            }
            let name = with_unit(lua, &token, None, |u| Some(u.name.clone()))?;
            let name = match name {
                None => Value::Nil,
                Some(Some(n)) => Value::String(lua.create_string(&n)?),
                Some(None) => Value::String(unknownobject(lua)?),
            };
            Ok((name, Value::Nil))
        })?,
    )?;

    g.set(
        "UnitHealth",
        lua.create_function(|lua, token: Value| {
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitHealth("unit")"#,
            )?);
            // `0x60ebe6`: a feigning unit not exempted by `0x512a30` reads 0.
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            Ok(match token.as_deref().and_then(|t| model.unit(t)) {
                Some(u) if feign_masked(&model, u) => 0,
                Some(u) => i64::from(u.health),
                None => 0,
            })
        })?,
    )?;

    g.set(
        "UnitHealthMax",
        lua.create_function(|lua, token: Value| {
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitHealthMax("unit")"#,
            )?);
            with_unit(lua, &token, 0i64, |u| i64::from(u.max_health))
        })?,
    )?;

    // UnitIsCorpse (`0x5161c0`): the token names a corpse object, a released player's remains; a
    // dead unit is not one. No feed sets `corpse_object`, so this answers nil.
    g.set(
        "UnitIsCorpse",
        lua.create_function(|lua, token: Value| {
            unit_predicate(lua, &optional_string(lua, &token), |u| u.corpse_object)
        })?,
    )?;

    // UnitCanAttack (`0x516c50`) delegates to `CanAttack` (`0x606980`). The snapshot holds only
    // whether the player can attack the unit, fed for `target`, `targettarget` and `npc`, and that
    // answers both argument orders; the reverse direction stock FrameXML also asks
    // (`TargetFrame.lua:147`) is not built.
    g.set(
        "UnitCanAttack",
        lua.create_function(|lua, (a, b): (Value, Value)| {
            // Both arguments are `lua_isstring`-gated, so either one nil raises.
            let a = Some(crate::script::binding_abi::string_arg(
                lua,
                a,
                r#"Usage: UnitCanAttack("unit", "otherUnit")"#,
            )?);
            let b = Some(crate::script::binding_abi::string_arg(
                lua,
                b,
                r#"Usage: UnitCanAttack("unit", "otherUnit")"#,
            )?);
            let token = pick_unit_token(&a, &b);
            unit_predicate(lua, &token, |u| u.can_attack)
        })?,
    )?;

    // GetQuestGreenRange (`0x5e51a0`): the green-to-grey boundary `QuestLogFrame.lua:593` buckets
    // by; 0 with no player object (`0x5e287f`).
    g.set(
        "GetQuestGreenRange",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            if !model.unit("player").is_some_and(|u| u.exists) {
                return Ok(0);
            }
            Ok(i64::from(grey_band(model.player_req.level)))
        })?,
    )?;

    g.set(
        "UnitIsDead",
        lua.create_function(|lua, token: Value| {
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitIsDead("unit")"#,
            )?);
            // `0x60f4fe`: health <= 0, else the feign gate; no stand-state leg.
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            let unit = token.as_deref().and_then(|t| model.unit(t));
            Ok(flag(
                unit.is_some_and(|u| u.dead || feign_masked(&model, u)),
            ))
        })?,
    )?;

    // A released ghost has health 1, so `UnitIsDead` is false for it.
    g.set(
        "UnitIsGhost",
        lua.create_function(|lua, token: Value| {
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitIsGhost("unit")"#,
            )?);
            unit_predicate(lua, &token, |u| u.ghost)
        })?,
    )?;
    g.set(
        "UnitIsDeadOrGhost",
        lua.create_function(|lua, token: Value| {
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitIsDeadOrGhost("unit")"#,
            )?);
            // `0x60f6fd`: the unit's vtable test (`0x716490` health <= 0; a player's `0x6dac10`
            // adds `PLAYER_FLAGS & 0x10`), then the feign gate (`0x60f71a`).
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            let unit = token.as_deref().and_then(|t| model.unit(t));
            Ok(flag(unit.is_some_and(|u| {
                u.dead || u.ghost || feign_masked(&model, u)
            })))
        })?,
    )?;

    // UnitReaction(unit, other) (`0x5167e0`): `0x6061e0(unit, other)` plus one (`0x51683e`), so
    // 1-based, 5 for a unit toward itself, never 0; nil (`0x51685f`) only when a token names no
    // unit. Our reaction 0 means "not fed" and also answers nil, where the reference answers a
    // number. The snapshot holds both directions against the player; between two others, the
    // first one's toward the player stands in.
    g.set(
        "UnitReaction",
        lua.create_function(|lua, (token, other): (Value, Value)| {
            // Both arguments are `lua_isstring`-gated, so either one nil raises.
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitReaction("unit", "otherUnit")"#,
            )?);
            let other = Some(crate::script::binding_abi::string_arg(
                lua,
                other,
                r#"Usage: UnitReaction("unit", "otherUnit")"#,
            )?);
            let me = with_unit(lua, &Some("player".into()), 0, |u| u.guid)?;
            let (guid, toward_me) = with_unit(lua, &token, (0, 0), |u| (u.guid, u.reaction))?;
            let (to, from_me) =
                with_unit(lua, &other, (0, 0), |u| (u.guid, u.reaction_from_player))?;
            let r = match (guid, to) {
                (0, _) | (_, 0) => toward_me,
                (a, b) if a == b => 5,
                (a, _) if a == me => from_me,
                _ => toward_me,
            };
            Ok(if r == 0 {
                Value::Nil
            } else {
                Value::Integer(i64::from(r))
            })
        })?,
    )?;

    // UnitIsEnemy/UnitIsFriend (`0x516890`/`0x516930`) threshold the reaction `UnitReaction`
    // reads: enemy at 1 or 2, friend at 5 and up, and an unfed 0 is neither. The snapshot holds the
    // reaction toward the player, so the non-player argument names the unit.
    g.set(
        "UnitIsEnemy",
        lua.create_function(|lua, (a, b): (Value, Value)| {
            // Both arguments are `lua_isstring`-gated, so either one nil raises.
            let a = Some(crate::script::binding_abi::string_arg(
                lua,
                a,
                r#"Usage: UnitIsEnemy("unit", "otherUnit")"#,
            )?);
            let b = Some(crate::script::binding_abi::string_arg(
                lua,
                b,
                r#"Usage: UnitIsEnemy("unit", "otherUnit")"#,
            )?);
            let token = pick_unit_token(&a, &b);
            let r = with_unit(lua, &token, 0u8, |u| u.reaction)?;
            Ok(flag((1..=2).contains(&r)))
        })?,
    )?;
    g.set(
        "UnitIsFriend",
        lua.create_function(|lua, (a, b): (Value, Value)| {
            // Both arguments are `lua_isstring`-gated, so either one nil raises.
            let a = Some(crate::script::binding_abi::string_arg(
                lua,
                a,
                r#"Usage: UnitIsFriend("unit", "otherUnit")"#,
            )?);
            let b = Some(crate::script::binding_abi::string_arg(
                lua,
                b,
                r#"Usage: UnitIsFriend("unit", "otherUnit")"#,
            )?);
            let token = pick_unit_token(&a, &b);
            let r = with_unit(lua, &token, 0u8, |u| u.reaction)?;
            Ok(flag(r >= 5))
        })?,
    )?;

    // UnitIsCivilian(unit): killing the unit would be dishonorable, the predicate `0x612550`. It
    // shares `is_civilian_kill` with the tooltip's civilian line, so both agree.
    g.set(
        "UnitIsCivilian",
        lua.create_function(|lua, unit: Value| {
            let unit = Some(crate::script::binding_abi::string_arg(
                lua,
                unit,
                r#"Usage: UnitIsCivilian("unit")"#,
            )?);
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            let player_level = model.player_req.level;
            Ok(flag(
                unit.and_then(|u| model.unit(&u))
                    .is_some_and(|u| super::is_civilian_kill(u, player_level)),
            ))
        })?,
    )?;
    // UnitPlayerControlled(unit) (`0x60cba0`): `UNIT_FIELD_FLAGS` bit 0x8, vmangos
    // `UNIT_FLAG_PLAYER_CONTROLLED`, so a player's pet or a charmed creature answers 1 where
    // `UnitIsPlayer` answers nil.
    g.set(
        "UnitPlayerControlled",
        lua.create_function(|lua, unit: Value| {
            let unit = super::token::token_text(lua, &unit);
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            Ok(flag(
                unit.and_then(|u| model.unit(&u))
                    .is_some_and(|u| u.player_controlled),
            ))
        })?,
    )?;
    g.set(
        "UnitIsPlayer",
        lua.create_function(|lua, token: Value| {
            unit_predicate(lua, &optional_string(lua, &token), |u| u.is_player)
        })?,
    )?;
    // UnitIsPlusMob(unit) (`0x516d40`): `UNIT_FIELD_FLAGS` bit 0x40, never the creature rank
    // (`0x605620`). The server sets it for a non-pet above normal rank (`Creature.cpp:637`), so a
    // rare answers 1, and an uncached creature still answers from its flags.
    g.set(
        "UnitIsPlusMob",
        lua.create_function(|lua, token: Option<String>| {
            // No `lua_isstring` gate, so nil answers nil.
            unit_predicate(lua, &token, |u| u.flags & 0x40 != 0)
        })?,
    )?;

    // UnitIsUnit(a, b) (12340 `0x60c3d0`): both arguments `lua_isstring`-gated; equal strings,
    // case-insensitively, answer 1 at once; otherwise each side resolves through the token-or-
    // member-name resolver (`0x60c1c0` → `0x60abf0`), and the same guid, neither 0 nor the
    // sentinel (`0x60c44a`), answers 1. Stock `ShowReadyCheck` passes a name.
    g.set(
        "UnitIsUnit",
        lua.create_function(|lua, (a, b): (Value, Value)| {
            let usage = r#"Usage: UnitIsUnit("unit", "otherUnit")"#;
            let a = crate::script::binding_abi::string_arg(lua, a, usage)?;
            let b = crate::script::binding_abi::string_arg(lua, b, usage)?;
            if a.eq_ignore_ascii_case(&b) {
                return Ok(flag(true));
            }
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            let (ga, gb) = (model.resolve_token(&a).guid, model.resolve_token(&b).guid);
            Ok(flag(ga != 0 && ga != super::token::NOBODY && ga == gb))
        })?,
    )?;

    // UnitAffectingCombat(unit) (`0x60f860`): 1 in combat, else nil. No such unit takes the same
    // arm as a unit out of combat, so it cannot probe existence. A missing argument, or one neither
    // string nor number, raises `Usage:` (`lua_isstring`), unlike `UnitInRaid`.
    g.set(
        "UnitAffectingCombat",
        lua.create_function(|lua, token: Value| {
            let token = super::super::binding_abi::string_arg(
                lua,
                token,
                "Usage: UnitAffectingCombat(\"unit\")",
            )?;
            let hot = with_unit(lua, &Some(token), false, |u| u.exists && u.in_combat)?;
            Ok(flag(hot))
        })?,
    )?;

    // HasFullControl() (`0x611600`): a living player (health `> 0`, `0x611631`) holding the control
    // flag `SMSG_CLIENT_CONTROL_UPDATE` writes (`[0xbcfb8c]`). Labelled: the far-sight bit
    // (`[player+0x1858] & 1`, set as `CMSG_FAR_SIGHT` goes out, `0x6e29b5`) is not modelled.
    g.set(
        "HasFullControl",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            let alive = model
                .unit("player")
                .is_some_and(|u| u.exists && u.health > 0);
            Ok(flag(alive && model.player_control))
        })?,
    )?;

    // UnitPlayerOrPetInRaid(unit) (`0x60cb20`): no gate, so a non-string is no token; `0x573200`
    // on the resolved guid, held or not: a raid row, which holds us, or a raid member's pet.
    g.set(
        "UnitPlayerOrPetInRaid",
        lua.create_function(|lua, token: Value| {
            let token = super::token::token_text(lua, &token);
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            let guid = token.map_or(0, |t| model.resolve_token(&t).guid);
            Ok(flag(model.in_raid_or_raid_pet(guid)))
        })?,
    )?;

    // Deviation: UnitCanCooperate answers 1 for a friendly (5 and up) player, because the engine
    // carries no faction templates; the reference resolves their cooperation masks. The verdict
    // matches for the unit popup's invite and whisper gates.
    g.set(
        "UnitCanCooperate",
        lua.create_function(|lua, (a, b): (Value, Value)| {
            // Both arguments are `lua_isstring`-gated, so either one nil raises.
            let a = Some(crate::script::binding_abi::string_arg(
                lua,
                a,
                r#"Usage: UnitCanCooperate("unit", "otherUnit")"#,
            )?);
            let b = Some(crate::script::binding_abi::string_arg(
                lua,
                b,
                r#"Usage: UnitCanCooperate("unit", "otherUnit")"#,
            )?);
            let token = pick_unit_token(&a, &b);
            let ok = with_unit(lua, &token, false, |u| {
                u.exists && u.is_player && u.reaction >= 5
            })?;
            Ok(flag(ok))
        })?,
    )?;

    // GetRaidTargetIndex(unit): the mark, 1 to 8, or nil.
    g.set(
        "GetRaidTargetIndex",
        lua.create_function(|lua, token: Value| {
            // Gated (`0x4bb4be`, `0x4bb4cd`); the unquoted `unit` is the reference's spelling.
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                "Usage: GetRaidTargetIndex(unit)",
            )?);
            let idx = with_unit(lua, &token, 0u8, |u| u.raid_target)?;
            Ok(if idx > 0 {
                Value::Integer(i64::from(idx))
            } else {
                Value::Nil
            })
        })?,
    )?;

    // The party frame's status predicates; 1.12 has no unit AFK or DND predicate.
    g.set(
        "UnitIsConnected",
        lua.create_function(|lua, token: Value| {
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitIsConnected("unit")"#,
            )?);
            unit_predicate(lua, &token, |u| u.is_connected)
        })?,
    )?;
    g.set(
        "UnitIsPVP",
        lua.create_function(|lua, token: Value| {
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitIsPVP("unit")"#,
            )?);
            unit_predicate(lua, &token, |u| u.pvp)
        })?,
    )?;
    g.set(
        "UnitIsPVPFreeForAll",
        lua.create_function(|lua, token: Value| {
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitIsPVPFreeForAll("unit")"#,
            )?);
            unit_predicate(lua, &token, |u| u.is_pvp_ffa)
        })?,
    )?;
    // UnitFactionGroup(unit) → FactionGroup.dbc's `InternalName` (field 2), stock's texture-path
    // key, and its localized `Name0` (field 3), or nil, nil: `"player"` (`0x60d0e5`) from the
    // record's race (`0x60d0f4`), others from the live template (`0x60d167`), sideless in GM mode.
    g.set(
        "UnitFactionGroup",
        lua.create_function(|lua, token: Value| {
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitFactionGroup("unit")"#,
            )?);
            let pair = match player_record_arm(lua, &token, |r| r.faction_group.clone().unzip()) {
                Some(pair) => pair,
                None => with_unit(lua, &token, (None, None), |u| {
                    (u.faction_group.clone(), u.faction_group_localized.clone())
                })?,
            };
            match pair {
                (Some(english), localized) => {
                    let a = Value::String(lua.create_string(&english)?);
                    let b = match localized {
                        Some(l) if !l.is_empty() => Value::String(lua.create_string(&l)?),
                        _ => a.clone(),
                    };
                    Ok((a, b))
                }
                (None, _) => Ok((Value::Nil, Value::Nil)),
            }
        })?,
    )?;

    // UnitRace(unit) → localized, raceFile; UnitClass(unit) → localized, classFileName; nil, nil
    // for a unit without one.
    g.set(
        "UnitRace",
        lua.create_function(|lua, token: Value| {
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitRace("unit")"#,
            )?);
            // The `"player"` arm reads the character-select record's race byte (`0x6b1070` at
            // `0x60fd94`, `0xc79e88`), never the unit resolver.
            let pair = match player_record_arm(lua, &token, |r| r.race.clone()) {
                Some(pair) => pair,
                None => with_unit(lua, &token, None, |u| {
                    u.race.clone().zip(u.race_file.clone())
                })?,
            };
            match pair {
                Some((loc, file)) => Ok((
                    Value::String(lua.create_string(&loc)?),
                    Value::String(lua.create_string(&file)?),
                )),
                None => Ok((Value::Nil, Value::Nil)),
            }
        })?,
    )?;
    g.set(
        "UnitClass",
        lua.create_function(|lua, token: Value| {
            class_pair(lua, token, r#"Usage: UnitClass("unit")"#)
        })?,
    )?;
    // UnitHasRelicSlot(unit) (`0x519e50`): a player unit's class has a relic slot, `ChrClasses.dbc`
    // field 16 (`ds:0xc0def4`), which the app resolves; no class id is compared in code. Field 16
    // is in the `patch.MPQ` copy only, set for Paladin, Shaman and Druid. No `"player"` fast path,
    // so any token answers, as stock `InspectPaperDollFrame.lua:123` needs.
    g.set(
        "UnitHasRelicSlot",
        lua.create_function(|lua, token: Value| {
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitHasRelicSlot("unit")"#,
            )?);
            let has = with_unit(lua, &token, false, |u| u.has_relic_slot)?;
            Ok(flag(has))
        })?,
    )?;

    // GetDamageBonusStat() (`0x48b520`): the active player's `ChrClasses.dbc` field 2 plus one,
    // the 1-based `UnitStat` index its melee damage scales with; 0 with no player or no class row
    // (`0x48b58a`). No stock caller.
    g.set(
        "GetDamageBonusStat",
        lua.create_function(|lua, ()| {
            let stat = with_unit(lua, &Some("player".to_string()), None, |u| {
                u.damage_bonus_stat
            })?;
            Ok(stat.map_or(0, |s| i64::from(s) + 1))
        })?,
    )?;

    // UnitSex(unit) (`0x60f8e0`): the gender byte through `{2, 3, 1}` (`0x9fe7ec`), 2 male, 3
    // female, 1 neuter; a unit that does not resolve answers `[0x9fe7f4]`, 1 (`0x60f9b7`).
    g.set(
        "UnitSex",
        lua.create_function(|lua, token: Value| {
            let token = Some(crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: UnitSex("unit")"#,
            )?);
            // The `"player"` arm reads the record's byte (`0x60f92b`, `0xc79e90`) through the same
            // table, so an unset record answers 2.
            Ok(Value::Integer(i64::from(
                match player_record_arm(lua, &token, |r| r.sex) {
                    Some(sex) => {
                        if sex == 0 {
                            2
                        } else {
                            sex
                        }
                    }
                    None => with_unit(lua, &token, 1u8, |u| u.sex.max(1))?,
                },
            )))
        })?,
    )?;

    // UnitCreatureType(unit) (`0x51a280`): one string, nil for a token naming no unit (`0x51a2b8`)
    // and for a type of 0 (`0x51a2c3`). The type is the snapshot's, which the app resolved as the
    // reference's `0x605570` does: the shapeshift form's (`SpellShapeshiftForm.dbc` column 12, only
    // above 0), else the cached creature record's, else the race's (`ChrRaces.dbc` column 9). A
    // snapshot with no descriptor behind it carries none, as the reference's token resolver finds
    // no object for it. A missing argument, or one neither string nor number, raises `Usage:`
    // (`0x6f3510`, `0x6f4940`).
    g.set(
        "UnitCreatureType",
        lua.create_function(|lua, token: Value| {
            let token = match &token {
                Value::String(s) => Some(s.to_str()?.to_string()),
                // A number passes `lua_isstring`, and as text names no base (`0x60abf0`).
                Value::Number(_) | Value::Integer(_) => Some(String::new()),
                _ => return Err(mlua::Error::runtime("Usage: UnitCreatureType(\"unit\")")),
            };
            let word = with_unit(lua, &token, None, |u| u.creature_type_name.clone())?;
            match word {
                Some(w) => Ok(Value::String(lua.create_string(&w)?)),
                None => Ok(Value::Nil),
            }
        })?,
    )?;

    // UnitClassification(unit) (`0x516d90`): the rank's word, and "normal" for a token that
    // resolves to no unit, never nil.
    g.set(
        "UnitClassification",
        lua.create_function(|lua, token: Value| {
            let rank = with_unit(lua, &optional_string(lua, &token), 0u32, |u| u.rank)?;
            Ok(classification_word(rank).to_string())
        })?,
    )?;

    // UnitIsCharmed(unit) (`0x516cf0`): `UNIT_FIELD_CHARMEDBY` is nonzero, not a flags bit, so the
    // charmed unit answers 1 and its charmer nil. 1.12 has no `UnitIsPossessed`.
    g.set(
        "UnitIsCharmed",
        lua.create_function(|lua, token: Value| {
            unit_predicate(lua, &optional_string(lua, &token), |u| u.charmed)
        })?,
    )?;

    g.set(
        "GetMoney",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            Ok(model.money as i64)
        })?,
    )?;

    // GetRestState() (`0x48d350`) → the Exhaustion.dbc row's ID, name and factor, indexed directly
    // by `PLAYER_BYTES_2` byte 3 (`0xc0dd78`); nil, nil, nil when there is no such row.
    g.set(
        "GetRestState",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            Ok(match model.exhaustion.get(&model.rest_state) {
                Some((name, factor)) => (
                    Value::Number(f64::from(model.rest_state)),
                    Value::String(lua.create_string(name)?),
                    Value::Number(*factor),
                ),
                None => (Value::Nil, Value::Nil, Value::Nil),
            })
        })?,
    )?;
    // GetXPExhaustion() (`0x48d3f0`): the rested pool times the factor of Exhaustion.dbc row 1
    // whatever the state (2.0 shipped). Nil unless the rest byte is 1 (`0x48d43b`), whatever the
    // pool holds, so a rested byte with an empty pool answers 0.
    g.set(
        "GetXPExhaustion",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            Ok(if model.rest_state != 1 {
                Value::Nil
            } else {
                let factor = model.exhaustion.get(&1).map_or(2.0, |(_, f)| *f);
                Value::Number(f64::from(model.rest_pool) * factor)
            })
        })?,
    )?;
    // IsResting() (`0x516ea0`): `PLAYER_FLAGS` bit 0x20, in a rest area.
    g.set(
        "IsResting",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            Ok(flag(model.resting))
        })?,
    )?;
    // PartialPlayTime()/NoPlayTime(): the play-time limit flags, `PLAYER_FLAGS` bits 0x1000
    // (`0x48eb70`) and 0x2000 (`0x48ebe0`).
    g.set(
        "PartialPlayTime",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            Ok(flag(model.partial_play_time))
        })?,
    )?;
    g.set(
        "NoPlayTime",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            Ok(flag(model.no_play_time))
        })?,
    )?;
    // GetBillingTimeRested() (`0x48ec50`): always one number, unconverted (`0x48ec5e`); stock
    // `PlayerFrame.lua:246` reads it as minutes. vmangos always sends 0 (`World.cpp:331`).
    g.set(
        "GetBillingTimeRested",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            Ok(Value::Number(f64::from(model.billing_time_rested)))
        })?,
    )?;
    // GetTimeToWellRested(): always nil; the reference's binding (`0x48d4b0`) only pushes nil.
    g.set(
        "GetTimeToWellRested",
        lua.create_function(|_, ()| Ok(Value::Nil))?,
    )?;

    // TargetUnit(unit): queue the token for the app to resolve and select; a token naming no unit
    // is a no-op, as in the reference.
    g.set(
        "TargetUnit",
        lua.create_function(|lua, token: Value| {
            if let Some(token) = optional_string(lua, &token) {
                let mut model = lua.app_data_mut::<Model>().expect("model app_data");
                model
                    .script_calls
                    .push(ScriptCall::Select(SelectionRequest::Unit(token)));
            }
            Ok(())
        })?,
    )?;

    // AssistUnit(unit) (`0x525eb0`; a non-string or empty token is the target, `0x60abf0` flag 1):
    // select the unit's `UNIT_FIELD_TARGET`. The shared tail (`0x489bb2`-`0x489c07`) returns
    // silently on 0 and selects through `0x489a40`, which leaves the selection alone when nothing
    // resolves; no `CanAssist` gate (`0x6066f0`), any unit, and a swing only with `assistAttack`
    // set (default "0"). A token resolving nothing is silent here; the reference shows `0xb8`.
    g.set(
        "AssistUnit",
        lua.create_function(|lua, token: Value| {
            let token = optional_string(lua, &token).filter(|t| !t.is_empty());
            let token = token.unwrap_or_else(|| "target".into());
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            model
                .script_calls
                .push(ScriptCall::Select(SelectionRequest::Assist(token)));
            Ok(())
        })?,
    )?;

    // TargetLastEnemy(): re-select the last attackable target (`0x489b45` reads `0xb4e2e8`, which
    // `SetSelection` stamps at `0x49377d`), a no-op once it has streamed out. The app remembers it.
    g.set(
        "TargetLastEnemy",
        lua.create_function(|lua, ()| {
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            model
                .script_calls
                .push(ScriptCall::Select(SelectionRequest::LastEnemy));
            Ok(())
        })?,
    )?;

    // TargetByName(name [, exactMatch]) (`0x489d60`, resolver `0x493aa0`, shared with `/target`): a
    // case-insensitive whole-name match wins, else without `exactMatch` the longest common prefix,
    // so "Rag" selects Ragnaros. Any unit (typemask 8), no dead, reaction, range or self gate. A
    // missing name, or one neither string nor number, raises `Usage:` (`0x489d69`, `0x6f4940`); a
    // number is taken as its string. Deviation: among whole-name matches ours picks the nearest,
    // because the reference's first-walked pick is order-dependent and reads as a bug. A miss is
    // silent here, where the reference shows `0x127` ERR_UNIT_NOT_FOUND, or `0xb8`
    // ERR_GENERIC_NO_TARGET for an empty name.
    g.set(
        "TargetByName",
        lua.create_function(|lua, (name, exact): (Value, Option<Value>)| {
            let name =
                super::super::binding_abi::string_arg(lua, name, "Usage: TargetByName(\"name\")")?;
            // Argument 2 comes from `0x6f1c10` with default 0: it never raises, and 0 is absent.
            let exact = match exact {
                None | Some(Value::Nil) | Some(Value::Boolean(false)) => false,
                Some(Value::Integer(n)) => n != 0,
                Some(Value::Number(n)) => n != 0.0,
                Some(_) => true,
            };
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            model
                .script_calls
                .push(ScriptCall::TargetByName { name, exact });
            Ok(())
        })?,
    )?;

    // DropItemOnUnit(unit) (`0x48d960`): drop the cursor's item on a unit, feeding a pet or
    // opening a trade with a player. Only the token is queued; the app runs every gate.
    g.set(
        "DropItemOnUnit",
        lua.create_function(|lua, token: Value| {
            // `lua_isstring` (`0x51bddd`), else `0x9ff834`.
            let token = string_arg(lua, token, r#"Usage: DropItemOnUnit("unit")"#)?;
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            model.drop_item_on_unit.push(token);
            Ok(())
        })?,
    )?;

    // SpellTargetUnit(unit) (`0x80dc00`): an argument that is not a string or a number raises
    // `Usage:`; while not targeting the call is a silent no-op, before the token is read. The token
    // queues for the host, which ends targeting with "Out of range." when it names no unit and
    // otherwise runs `BindTarget`.
    g.set(
        "SpellTargetUnit",
        lua.create_function(|lua, token: Value| {
            let token = crate::script::binding_abi::string_arg(
                lua,
                token,
                r#"Usage: SpellTargetUnit("unit")"#,
            )?;
            if !lua
                .app_data_ref::<Model>()
                .expect("model app_data")
                .spell_targeting
            {
                return Ok(());
            }
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            model.script_calls.push(ScriptCall::SpellTargetUnit(token));
            Ok(())
        })?,
    )?;

    // ClearTarget() (`0x489ff0`): 1 when it cleared a target, nil when there was none, which
    // `ToggleGameMenu`'s Escape chain needs to fall through to the menu. The deselect is queued
    // either way: it reads the selection as the calls before it leave it (`0x489ff0`-`0x489fff`),
    // so `TargetUnit("player") ClearTarget()` ends with nothing selected.
    g.set(
        "ClearTarget",
        lua.create_function(|lua, ()| {
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            let had = model.unit("target").is_some_and(|u| u.exists);
            model.script_calls.push(ScriptCall::ClearTarget);
            Ok(flag(had))
        })?,
    )?;

    Ok(())
}
