//! `GetSpellInfo`'s caster-resolved values (`0x540a30`): the host resolver the VM calls at the
//! call, for any spell id, over an owned snapshot of what `0x8012f0`, `0x7ff100`, `0x7ff180` and
//! `0x7ff480` read of the caster. The snapshot is rebuilt and the resolver reinstalled only on a
//! frame one of those inputs moved; a call is one row lookup and the four formulas.

use std::collections::HashMap;
use std::sync::Arc;

use bevy::prelude::*;

use wrathplus_formats::{SkillLineCatalog, SpellCastTimeCatalog, SpellDisplay, SpellRangeCatalog};
use wrathplus_protocol::types::power_display_scale;
use wrathplus_ui::script::{SpellCasterValues, UiScript};

use crate::app_core::session::{ObjectStore, SelfPlayer};
use crate::app_core::state::{SkillLines, Spells};
use crate::items::Items;
use crate::net::{GuidIndex, NetCommands};
use crate::spell::{resolve, SpellModifiers};
use crate::ui_script::gate;

/// The static tables: every spell row, the cast-time and range catalogs, and the skill line of
/// each spell whose level term moves a value (`0x6dc330` reads the player's skill in it).
#[derive(Clone)]
struct Tables {
    spells: Arc<HashMap<u32, SpellDisplay>>,
    cast_times: Arc<SpellCastTimeCatalog>,
    ranges: Arc<SpellRangeCatalog>,
    lines: Arc<HashMap<u32, u32>>,
}

impl Tables {
    fn of(spells: &Spells, skill_lines: Option<&SkillLineCatalog>) -> Self {
        let levelled = |d: &SpellDisplay| {
            resolve::cost_reads_level(d)
                || (spells.cast_times.get(d.casting_time_index))
                    .is_some_and(|row| row.reads_caster_level())
        };
        let lines = skill_lines.map_or_else(HashMap::new, |c| {
            (spells.catalog.iter())
                .filter(|&(_, d)| levelled(d))
                .filter_map(|(id, _)| Some((id, c.spell_to_line(id)?)))
                .collect()
        });
        Self {
            spells: spells.catalog.displays(),
            cast_times: Arc::new(spells.cast_times.clone()),
            ranges: Arc::new(spells.ranges.clone()),
            lines: Arc::new(lines),
        }
    }
}

/// What the resolver reads, owned so the VM's closure can keep it.
#[derive(Clone)]
struct CasterInputs {
    tables: Tables,
    mods: Arc<SpellModifiers>,
    player: Option<Arc<ObjectStore>>,
    /// The player's charm, else its summon: the caster of a pet-book spell (`0x540b1f`).
    pet: Option<Arc<ObjectStore>>,
    /// The worn ranged weapon's (slot 17) delay and `RangedModRange`, its template cached.
    ranged: Option<(u32, f32)>,
}

/// `GetSpellInfo`'s values for `spell_id`, cast by the player or, for a pet-book spell, the pet;
/// `None`, the catalog's answer, for an id with no row or before the player streams.
fn resolve(inputs: &CasterInputs, spell_id: u32, pet: bool) -> Option<SpellCasterValues> {
    let t = &inputs.tables;
    let mods = &inputs.mods;
    let d = t
        .spells
        .get(&spell_id)
        .filter(|_| inputs.player.is_some())?;
    let caster = match pet {
        true => inputs.pet.as_deref(),
        false => inputs.player.as_deref(),
    };
    // The level term: a unit's capped level (`0x71aa70`), a player's skill in the line (`0x6dc330`).
    let level = match caster {
        None => 0,
        Some(u) if pet => d.skill_level(u.0.unit_level().unwrap_or(0).saturating_mul(5)),
        Some(u) => (t.lines.get(&spell_id)).map_or(0, |&line| {
            d.skill_level(crate::spell::skill_line_value(Some(u), line))
        }),
    };
    // No pet costs -1 (`0x801301`) and drains 0 (`0x7ff10b`); both divide unsigned (`0x540be9`).
    let (cost, per_second) = caster.map_or((-1, 0), |u| {
        let cost = resolve::power_cost_at(d, &u.0, level, mods) as i32;
        (cost, resolve::per_second_cost(d, level, mods))
    });
    let divide = |v: i32| (v as u32 / power_display_scale(d.power_type)) as i32;
    // Only the player's own ranged weapon scales (`0x7ff2ab`, `0x7ff6b4`).
    let ranged = inputs.ranged.filter(|_| !pet);
    let attack_time = inputs
        .player
        .as_deref()
        .and_then(|p| p.0.unit_ranged_attack_time());
    let player_ranged = ranged.map(|(delay, _)| (delay, attack_time.unwrap_or(0)));
    let haste_unit = caster.map(|u| &u.0);
    let cast_time_ms = match d.passive {
        true => 0,
        false => resolve::cast_time_ms(d, &t.cast_times, mods, level, haste_unit, player_ranged),
    };
    // A melee row answers `(0, 0)` (`0x7ff380`); else the classifier's column (`0x801692`).
    let (min, max) = match t.ranges.get(d.range_index).is_some_and(|r| r.is_melee()) {
        true => (0.0, 0.0),
        false => resolve::spell_range(d, &t.ranges, mods, d.is_helpful(), ranged.map(|r| r.1)),
    };
    Some(SpellCasterValues {
        cost: divide(cost),
        cost_per_second: divide(per_second),
        cast_time_ms,
        min_range: f64::from(min),
        max_range: f64::from(max),
    })
}

fn install(script: &mut UiScript, inputs: CasterInputs) {
    script.set_spell_resolver(move |id, pet| resolve(&inputs, id, pet));
}

/// Install a new VM's resolver over the world as it stands, before its FrameXML loads; the feed
/// adds the worn ranged weapon on its first frame.
pub(crate) fn seed_spell_resolver(world: &World, script: &mut UiScript) {
    let Some(spells) = world.get_resource::<Spells>() else {
        return;
    };
    let skill_lines = world.get_resource::<SkillLines>().map(|s| &s.catalog);
    let mut player_q = world.try_query_filtered::<&ObjectStore, With<SelfPlayer>>();
    let player = player_q.as_mut().and_then(|q| q.iter(world).next());
    let pet = player.and_then(|p| {
        let entity = world
            .get_resource::<GuidIndex>()?
            .0
            .get(&p.0.unit_pet_guid()?)
            .copied()?;
        world.get::<ObjectStore>(entity)
    });
    install(
        script,
        CasterInputs {
            tables: Tables::of(spells, skill_lines),
            mods: Arc::new(
                world
                    .get_resource::<SpellModifiers>()
                    .cloned()
                    .unwrap_or_default(),
            ),
            player: player.map(|p| Arc::new(p.clone())),
            pet: pet.map(|p| Arc::new(p.clone())),
            ranged: None,
        },
    );
}

/// What the feed last installed and the item-template generation it read the weapon at.
#[derive(Default)]
pub(crate) struct CasterMemory {
    inputs: Option<CasterInputs>,
    templates: gate::Watch,
    pet_guid: Option<u64>,
}

/// Rebuild the resolver's inputs on a frame one moved and reinstall it: the tables, the modifier
/// tables, the player's or the pet's fields, the pet itself, or a ranged weapon's template.
#[allow(clippy::too_many_arguments)]
pub(crate) fn feed_spell_caster(
    script: Option<NonSendMut<UiScript>>,
    spells: Option<Res<Spells>>,
    skill_lines: Option<Res<SkillLines>>,
    mods: Res<SpellModifiers>,
    player_q: Query<Ref<ObjectStore>, With<SelfPlayer>>,
    stores: Query<Ref<ObjectStore>>,
    index: Res<GuidIndex>,
    items: Res<Items>,
    commands: Res<NetCommands>,
    mut memory: Local<crate::app_core::vm_memo::VmMemo<CasterMemory>>,
) {
    let (Some(mut script), Some(spells)) = (script, spells) else {
        return;
    };
    let memory = memory.get(&script);
    let player = player_q.single().ok();
    let pet_guid = player.as_ref().and_then(|s| s.0.unit_pet_guid());
    let pet = pet_guid.and_then(|g| stores.get(*index.0.get(&g)?).ok());
    let tables_moved = spells.is_changed() || skill_lines.as_ref().is_some_and(|s| s.is_changed());
    let present = memory.inputs.as_ref().map(|i| i.player.is_some());
    let moved = memory.inputs.is_none()
        || tables_moved
        || mods.is_changed()
        || memory.templates.moved(items.template_epoch())
        || present != Some(player.is_some())
        || player.as_ref().is_some_and(|p| p.is_changed())
        || pet_guid != memory.pet_guid
        || pet.as_ref().is_some_and(|p| p.is_changed());
    if !moved {
        return;
    }
    let tables = match memory.inputs.take() {
        Some(prev) if !tables_moved => prev.tables,
        _ => Tables::of(&spells, skill_lines.as_deref().map(|s| &s.catalog)),
    };
    const RANGED: u8 = 17;
    let ranged = player.as_ref().and_then(|p| {
        let guid = p.0.player_inv_slot(RANGED).filter(|&g| g != 0)?;
        let entry = stores.get(*index.0.get(&guid)?).ok()?.0.object_entry()?;
        let t = items.template(entry, guid, &commands)?;
        Some((t.delay_ms, t.ranged_mod_range))
    });
    let inputs = CasterInputs {
        tables,
        mods: Arc::new((*mods).clone()),
        player: player.map(|p| Arc::new((*p).clone())),
        pet: pet.map(|p| Arc::new((*p).clone())),
        ranged,
    };
    memory.pet_guid = pet_guid;
    memory.inputs = Some(inputs.clone());
    install(&mut script, inputs);
}
