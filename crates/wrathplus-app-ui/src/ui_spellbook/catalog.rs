//! The VM's static `Spell.dbc` catalog, every spell and not only the learned ones, seeded once
//! before FrameXML runs: what GetSpellInfo (`0x540a30`) and the spell predicates read.

use bevy::prelude::*;

use wrathplus_formats::{SpellDisplay, ON_NEXT_SWING_RANGE};
use wrathplus_protocol::types::power_display_scale;
use wrathplus_ui::script::{SpellInfoView, UiScript};

use crate::app_core::state::Spells;

/// Seed static Spell.dbc metadata before FrameXML executes, and the caster resolver over it
/// ([`super::caster`]). No per-frame catalog walk.
pub(crate) fn seed_spell_catalog(world: &World, script: &mut UiScript) {
    if let Some(spells) = world.get_resource::<Spells>() {
        script.set_spell_catalog(
            spells
                .catalog
                .iter()
                .map(|(id, def)| catalog_row(id, def, spells)),
        );
    }
    super::caster::seed_spell_resolver(world, script);
}

fn catalog_row(id: u32, def: &SpellDisplay, spells: &Spells) -> SpellInfoView {
    // GetSpellInfo divides both costs by the power type's display divisor (`0x540be9`, `0x540c00`).
    let scale = power_display_scale(def.power_type);
    let row = spells.ranges.get(def.range_index);
    // Its range pair (`0x540c99`): a melee row is (0, 0) (`0x7ff380`); else `0x801650` with no
    // target, on-next-swing's (0, 100) (`0x7ff4a5`) or the row's friendly pair for a helpful spell
    // (`0x801692`), its hostile pair otherwise.
    let (min, max) = if row.is_some_and(|r| r.is_melee()) {
        (0.0, 0.0)
    } else if def.on_next_swing() {
        (0.0, ON_NEXT_SWING_RANGE)
    } else if def.is_helpful() {
        // A row without its friendly pair reads the hostile one, as the range facts do.
        (spells.ranges.friendly(def.range_index))
            .or(row.map(|r| (r.min, r.max)))
            .unwrap_or((0.0, 0.0))
    } else {
        row.map_or((0.0, 0.0), |r| (r.min, r.max))
    };
    SpellInfoView {
        spell_id: id,
        name: def.name.clone(),
        rank: def.rank.clone(),
        texture: def.icon.clone(),
        cost: def.mana_cost / scale,
        cost_per_second: def.mana_per_second / scale,
        power_type: def.power_type as i32,
        // A passive answers 0 (`0x540c4b`).
        cast_time_ms: match def.passive {
            true => 0,
            false => spells
                .cast_times
                .get(def.casting_time_index)
                .map_or(0, |row| row.base_ms.max(0) as u32),
        },
        min_range: f64::from(min),
        max_range: f64::from(max),
        passive: def.passive,
        weapon_icon: def.is_melee_auto_attack() || def.ranged_icon_substitution(),
        trade_skill_link: None,
        ..crate::ui_action::spell_use::catalog_facts(def, spells)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use wrathplus_formats::{SpellCatalog, SpellRange, SpellRangeCatalog};

    #[test]
    fn wrath_catalog_seed_includes_unlearned_spells_and_replacement_vms() {
        let def = SpellDisplay {
            name: "Unlearned".into(),
            rank: Some("Rank 2".into()),
            attributes: 0x40,
            passive: true,
            icon: Some("Interface\\Icons\\Test".into()),
            mana_cost: 27,
            power_type: u32::MAX - 1,
            attributes_ex: 0x4,
            mana_per_second: 3,
            casting_time_index: 2,
            range_index: 3,
            ..Default::default()
        };
        // A rage strike on the melee row, and a helpful spell on a row with a friendly pair.
        let strike = SpellDisplay {
            name: "Strike".into(),
            power_type: 1,
            mana_cost: 150,
            range_index: 2,
            casting_time_index: 2,
            ..Default::default()
        };
        let heal = SpellDisplay {
            name: "Heal".into(),
            targets: 0x100,
            range_index: 3,
            ..Default::default()
        };
        // ManaCost 0 and 8% of base mana; a ranged shot on a ranged-flag row.
        let fireball = SpellDisplay {
            name: "Fireball".into(),
            mana_cost_pct: 8,
            range_index: 3,
            casting_time_index: 2,
            ..Default::default()
        };
        let shoot = SpellDisplay {
            name: "Shoot".into(),
            attributes: 0x2,
            range_index: 4,
            casting_time_index: 2,
            ..Default::default()
        };
        let range = |min, max, flags| SpellRange { min, max, flags };
        let spells = Spells {
            catalog: SpellCatalog::from_displays(HashMap::from([
                (42, def),
                (78, strike),
                (2050, heal),
                (133, fireball),
                (75, shoot),
            ])),
            cast_times: wrathplus_formats::SpellCastTimeCatalog::from_rows([(
                2,
                wrathplus_formats::SpellCastTime {
                    base_ms: 1500,
                    per_level_ms: 0,
                    minimum_ms: 0,
                },
            )]),
            ranges: SpellRangeCatalog::from_rows(HashMap::from([
                (2, range(0.0, 5.0, 1)),
                (3, range(5.0, 30.0, 0)),
                (4, range(0.0, 30.0, 2)),
            ]))
            .with_friendly(HashMap::from([(3, (0.0, 40.0))])),
            ..Spells::empty_for_tests()
        };
        use wrathplus_protocol::types::Field;
        let player = |base_mana: u32| {
            crate::app_core::session::ObjectStore(wrathplus_protocol::ObjectFields::from_fields(&[
                (Field::UnitBaseMana, base_mana),
                (Field::UnitModCastSpeed, 0.8f32.to_bits()),
            ]))
        };
        let mut world = World::new();
        world.insert_resource(spells);
        // Before the player streams the catalog answers; after, the caster's values, for an id in
        // the book or not.
        for resolved in [false, true] {
            if resolved {
                world.spawn((crate::app_core::session::SelfPlayer, player(1000)));
            }
            let mut script = UiScript::new().unwrap();
            seed_spell_catalog(&world, &mut script);
            script.set_unit_guids(&wrathplus_ui::script::UnitGuids {
                player: 1,
                ..Default::default()
            });
            script.set_spellbook(wrathplus_ui::script::SpellBookState {
                slots: vec![wrathplus_ui::script::SpellSlotView {
                    spell_id: 133,
                    name: "Fireball".into(),
                    ..Default::default()
                }],
                ..Default::default()
            });
            script.run(&format!("R = {resolved}")).unwrap();
            script
                .run(
                    r#"
                -- A passive casts in 0; the per-second cost replaces the cost and says so.
                local n,r,i,c,f,p,t,min,max = GetSpellInfo(42)
                assert(n == 'Unlearned' and r == 'Rank 2' and i == 'Interface\\Icons\\Test')
                assert(c == 3 and f == true and p == -2 and t == 0 and min == 5 and max == 30)
                assert(select('#', IsPassiveSpell(42)) == 0 and GetSpellInfo('Unlearned') == nil)
                -- Rage divides by ten; a melee row answers (0, 0); the caster's haste.
                _,_,i,c,f,p,t,min,max = GetSpellInfo(78)
                assert(i == '' and c == 15 and f == false and p == 1 and t == (R and 1200 or 1500))
                assert(min == 0 and max == 0)
                -- A helpful spell reads the friendly pair.
                assert(select(9, GetSpellInfo(2050)) == 40 and select(8, GetSpellInfo(2050)) == 0)
                -- 8% of base mana 1000, the same for the id and the book slot.
                _,_,_,c,_,_,t = GetSpellInfo(133)
                assert(c == (R and 80 or 0) and t == (R and 1200 or 1500))
                assert(select(4, GetSpellInfo(1, 'spell')) == c)
                -- A ranged spell: hasted, 500 ms more; the ranged row's minimum 5 yd past its own.
                _,_,_,_,_,_,t,min,max = GetSpellInfo(75)
                assert(t == (R and 1700 or 1500) and min == (R and 5 or 0) and max == 30)
            "#,
                )
                .unwrap();
        }
        // The feed reinstalls on a frame the caster moved: twice the base mana, twice the cost.
        let mut app = App::new();
        let (tx, _rx) = crossbeam_channel::unbounded();
        app.insert_resource(world.remove_resource::<Spells>().unwrap())
            .insert_resource(crate::net::NetCommands(tx))
            .init_resource::<crate::items::Items>()
            .init_resource::<crate::net::GuidIndex>()
            .init_resource::<crate::spell::SpellModifiers>()
            .add_systems(Update, super::super::caster::feed_spell_caster);
        let me = (app.world_mut())
            .spawn((crate::app_core::session::SelfPlayer, player(1000)))
            .id();
        let mut script = UiScript::new().unwrap();
        seed_spell_catalog(app.world(), &mut script);
        app.insert_non_send_resource(script);
        let cost = |app: &mut App| -> i64 {
            app.update();
            let script = app.world().non_send_resource::<UiScript>();
            script
                .eval("return (select(4, GetSpellInfo(133)))")
                .unwrap()
        };
        assert_eq!(cost(&mut app), 80);
        app.world_mut().entity_mut(me).insert(player(2000));
        assert_eq!(cost(&mut app), 160);
    }
}
