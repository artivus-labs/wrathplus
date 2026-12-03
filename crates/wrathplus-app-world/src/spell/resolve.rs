//! A spell's values resolved for a caster as build 12340 computes them: the power cost
//! `0x8012f0`, which `GetSpellInfo` (`0x540bc1`), the tooltip builder (`0x623bc7`) and the usable
//! walk share, the per-second cost `0x7ff100` (`0x540bd0`, `0x623be4`), the cast time `0x7ff180`
//! and the range `0x7ff480` with no target (`0x540c6a`/`0x624471`, `0x540cd8`/`0x623f8e`).
//!
//! Not applied, labelled: `0x8012f0`'s `AttributesEx4 & 0x400` weapon-speed term (`0x801371`,
//! Shiv: the form row's attack time it reads first is not loaded), its non-player scaling by
//! `gtNPCManaCostScaler` (`0x8014c9`, which a pet caster takes; the table is not loaded) and its
//! summon-all-totems sum over the multi-cast slots (`0x80154a`).

use wrathplus_formats::{SpellCastTimeCatalog, SpellDisplay, SpellRangeCatalog};
use wrathplus_formats::{MELEE_RANGE_FLOOR, ON_NEXT_SWING_RANGE};
use wrathplus_protocol::types::Field;
use wrathplus_protocol::ObjectFields;

use crate::app_core::session::ObjectStore;
use crate::spell::mods::OP_CAST_TIME;
use crate::spell::{SpellModifiers, OP_COST, OP_RANGE};

const ATTR_RANGED: u32 = 0x2;
/// `Attributes & 0x30` (ability, trade spell) and `AttributesEx3 & 0x20000000` skip the haste.
const ATTR_NO_HASTE: u32 = 0x30;
const ATTR_EX3_NO_HASTE: u32 = 0x2000_0000;
/// `[0x009ea27c]`, `0x482900`'s tolerance: two values closer than it are the same.
const SAME: f32 = f32::from_bits(0x3480_0000);
/// `SpellRange.dbc` `Flags` bit 1 (`0x7ff3c0`): a ranged row, whose minimum `0x7ff400` rewrites.
const RANGE_FLAG_RANGED: u32 = 2;

/// The player's [`power_cost_at`], for leg 12 and the press-path gate (`0x609657` refuses an
/// unaffordable cast without sending, so an unmodified cost refuses casts a talented character can
/// afford).
pub fn power_cost(d: &SpellDisplay, store: &ObjectStore, mods: &SpellModifiers) -> u32 {
    // Labelled: a player's level term is its skill in the spell's line (`0x6dc330`), read here as
    // level × 5, which a class line holds; only spells with a per-level cost tell them apart.
    let level = d.skill_level(store.0.unit_level().unwrap_or(0).saturating_mul(5));
    power_cost_at(d, &store.0, level, mods)
}

/// `0x8012f0` on `unit`'s fields at the level term `level` (`vfunc[+0x13c]` over 5, which the
/// caller caps at `MaxLevel`, [`SpellDisplay::skill_level`]): `ManaCost` and the per-level term,
/// `ManaCostPercentage` of [`cost_basis`], the schools' cost modifiers, then `SPELLMOD_COST`,
/// clamped at 0 (`0x801638`).
pub fn power_cost_at(
    d: &SpellDisplay,
    unit: &ObjectFields,
    level: u32,
    mods: &SpellModifiers,
) -> u32 {
    // 32-bit `imul`/`add`, as `0x801327`-`0x80136e` do.
    let mut cost = (level as i32)
        .wrapping_sub(d.base_level as i32)
        .wrapping_mul(d.mana_cost_per_level as i32)
        .wrapping_add(d.mana_cost as i32);
    let base = match cost_basis(d) {
        CostBasis::None => 0,
        CostBasis::BaseMana => unit.unit_base_mana().unwrap_or(0),
        CostBasis::BaseHealth => unit.unit_base_health().unwrap_or(0),
        CostBasis::Fixed(value) => value,
    };
    cost = cost.wrapping_add((base as i32).wrapping_mul(d.mana_cost_pct as i32) / 100);
    let (flat, mult) = school_cost_modifiers(unit, d.school_mask);
    // `fild`, a float store, `fmul`, then `fistp` under the default round-to-even (`0x801475`).
    let scaled = (f64::from(cost.wrapping_add(flat) as f32) * mult) as f32;
    cost = scaled.round_ties_even() as i32;
    mods.apply(d, OP_COST, cost).max(0) as u32
}

/// `0x5ee050` and `0x5ee0b0` over the set school bits: the least `POWER_COST_MODIFIER` (0 with
/// none) and 1 plus the least `POWER_COST_MULTIPLIER` (`[0x9e1130]`); an absent field reads 0.
fn school_cost_modifiers(unit: &ObjectFields, school_mask: u32) -> (i32, f64) {
    let schools = (0..7u16).filter(|&s| school_mask & 1 << s != 0);
    let flat = schools
        .clone()
        .map(|s| unit.get_at(Field::UnitPowerCostModifier, s).unwrap_or(0) as i32);
    let mult = schools.map(|s| {
        unit.get_float(Field::UnitPowerCostMultiplier, s)
            .unwrap_or(0.0)
    });
    let least = mult.reduce(f32::min).unwrap_or(0.0);
    (flat.min().unwrap_or(0), 1.0 + f64::from(least))
}

/// The fields [`school_cost_modifiers`] reads, as bit patterns, for a feed that watches them.
pub fn school_cost_fields(unit: &ObjectFields) -> [u32; 14] {
    std::array::from_fn(|i| {
        let (field, s) = match i < 7 {
            true => (Field::UnitPowerCostModifier, i),
            false => (Field::UnitPowerCostMultiplier, i - 7),
        };
        unit.get_at(field, s as u16).unwrap_or(0)
    })
}

/// What [`power_cost_at`] scales `d`'s percentage by: `0x71b770`, a jump table on the power type
/// plus 2 (`0x71b7c8`), on the caster's fields.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum CostBasis {
    /// No percentage, or a type the table sends to 0 (`0x71b7c0`): -1, happiness, past 6.
    None,
    /// Mana: `UNIT_FIELD_BASE_MANA`, unit block `+0x1c8` (`0x71b785`).
    BaseMana,
    /// Health (-2): `UNIT_FIELD_BASE_HEALTH`, unit block `+0x1cc` (`0x71b7b0`).
    BaseHealth,
    /// A constant: 1000 for rage and runic power, 100 for focus and energy, 1 for runes.
    Fixed(u32),
}

pub fn cost_basis(d: &SpellDisplay) -> CostBasis {
    if d.mana_cost_pct == 0 {
        return CostBasis::None;
    }
    match d.power_type as i32 {
        -2 => CostBasis::BaseHealth,
        0 => CostBasis::BaseMana,
        1 | 6 => CostBasis::Fixed(1000),
        2 | 3 => CostBasis::Fixed(100),
        5 => CostBasis::Fixed(1),
        _ => CostBasis::None,
    }
}

/// `0x7ff100` at the level term `level` (as [`power_cost_at`]'s): `ManaPerSecond` and its
/// per-level term, then, when positive, `SPELLMOD_COST`'s percentage alone (`0x7ff15d`: the flat
/// out-parameter is never read). A caster with no unit answers 0 (`0x7ff10b`), the caller's.
pub fn per_second_cost(d: &SpellDisplay, level: u32, mods: &SpellModifiers) -> i32 {
    let v = (level as i32)
        .wrapping_sub(d.base_level as i32)
        .wrapping_mul(d.mana_per_second_per_level as i32)
        .wrapping_add(d.mana_per_second as i32);
    match mods.modifiers(d, OP_COST) {
        Some(m) if v > 0 => v.wrapping_mul(m.pct) / 100,
        _ => v,
    }
}

/// Whether the level term moves [`power_cost_at`] or [`per_second_cost`]: only a per-level cost.
pub fn cost_reads_level(d: &SpellDisplay) -> bool {
    d.mana_cost_per_level != 0 || d.mana_per_second_per_level != 0
}

/// `UNIT_MOD_CAST_SPEED`, 1.0 unhasted (the descriptor default).
pub fn cast_speed(unit: &ObjectFields) -> f32 {
    unit.get_float(Field::UnitModCastSpeed, 0).unwrap_or(1.0)
}

/// `0x7ff180` with its last argument 1 (no clamp): the row at the level term `level` (the caster's
/// `vfunc[+0x13c]` over 5, `0x7ff070`), `SPELLMOD_CASTING_TIME`, the haste of `haste_unit` (the
/// player, or the pet for a pet's spell), then a ranged spell's 500 ms and, for the player, its
/// ranged weapon's `(delay, rangedAttackTime)` scale (`0x7ff343`-`0x7ff354`, truncated). No row
/// is 0 (`0x7ff1ba`).
pub fn cast_time_ms(
    d: &SpellDisplay,
    cast_times: &SpellCastTimeCatalog,
    mods: &SpellModifiers,
    level: u32,
    haste_unit: Option<&ObjectFields>,
    player_ranged: Option<(u32, u32)>,
) -> i32 {
    let Some(row) = cast_times.get(d.casting_time_index) else {
        return 0;
    };
    let mut t = mods.apply(d, OP_CAST_TIME, row.resolved_ms(level, d.base_level));
    if d.attributes & ATTR_NO_HASTE == 0 && d.attributes_ex3 & ATTR_EX3_NO_HASTE == 0 && t > 0 {
        if let Some(unit) = haste_unit {
            let haste = cast_speed(unit);
            if (haste - 1.0).abs() >= SAME {
                t = (t as f32 * haste).round_ties_even() as i32;
            }
        }
    }
    if d.attributes & ATTR_RANGED != 0 {
        t += 500;
        if let Some((delay, ranged_time)) = player_ranged.filter(|&(d, r)| d != 0 && r != 0) {
            t = (f64::from(ranged_time) / f64::from(delay as i32) * f64::from(t)) as i32;
        }
    }
    t
}

/// `0x801650` → `0x7ff480` with no target, for any row but the melee one: the column `friendly`
/// picks, on-next-swing's `(0, 100)` (`0x7ff4a5`), else the worn ranged weapon's `RangedModRange`
/// on a ranged spell's maximum (`0x7ff71c`, the player's alone) and `SPELLMOD_RANGE` (`0x7ff73a`);
/// no row reads `(0, 0)` before the modifier. A ranged row's minimum is then 5 yd past the column
/// `0x7fe1b0` picks (`0x7ff400`), as both callers rewrite it.
pub fn spell_range(
    d: &SpellDisplay,
    ranges: &SpellRangeCatalog,
    mods: &SpellModifiers,
    friendly: bool,
    ranged_mod_range: Option<f32>,
) -> (f32, f32) {
    let row = ranges.get(d.range_index);
    let pair = |friendly: bool| match friendly {
        true => ranges.friendly(d.range_index),
        false => row.map(|r| (r.min, r.max)),
    };
    let (mut min, max) = if d.on_next_swing() {
        (0.0, ON_NEXT_SWING_RANGE)
    } else {
        let (min, mut max) = pair(friendly).unwrap_or((0.0, 0.0));
        if let Some(scale) = ranged_mod_range.filter(|_| d.attributes & ATTR_RANGED != 0) {
            max *= scale * 0.01;
        }
        (min, mods.apply_float(d, OP_RANGE, max))
    };
    if row.is_some_and(|r| r.flags & RANGE_FLAG_RANGED != 0 && !r.is_melee()) {
        min = MELEE_RANGE_FLOOR + pair(d.is_helpful()).map_or(0.0, |p| p.0);
    }
    (min, max)
}
