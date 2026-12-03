//! Packet auras use native polarity and full/remaining durations, never descriptor slots.
use std::collections::BTreeSet;

use crate::app_core::session::ObjectStore;
use crate::app_core::state::PlayerActions;
use crate::net::wrath_auras::StampedAura;
use wrathplus_formats::{SpellCatalog, SpellDisplay};
use wrathplus_protocol::wrath_auras::NativeAura;
use wrathplus_ui::script::AuraState;

/// Native writer 00727e70 only includes effects marked present in the received aura.
/// An unloaded spell row is explicitly treated as no 295; catalog arrival rebuilds lists.
pub(super) fn has_active_aura_295(catalog: Option<&SpellCatalog>, auras: &[StampedAura]) -> bool {
    auras.iter().any(|stamp| {
        catalog
            .and_then(|c| c.get(stamp.aura.spell_id))
            .is_some_and(|spell| {
                spell
                    .effect_apply_aura
                    .iter()
                    .enumerate()
                    .any(|(i, &kind)| kind == 295 && stamp.aura.flags & (1 << i) != 0)
            })
    })
}

/// Shared UnitBuff/UnitDebuff/UnitAura guard (006147c0/00514050), not CanAssist.
pub(super) fn all_visible(has_295: bool, local_guid: u64, reaction: u8, type_flags: u32) -> bool {
    !has_295 || local_guid == 0 || reaction >= 4 || type_flags & 0x0400_0000 != 0
}

/// [`all_visible`] on live inputs: the creature's type flags off its template, permanent pets
/// included, and the player's reaction to `target`. Reconsidered every feed.
pub(super) fn visible(
    catalog: Option<&SpellCatalog>,
    auras: &[StampedAura],
    local_guid: u64,
    guid: u64,
    target: Option<&ObjectStore>,
    player: &ObjectStore,
    relations: &crate::target::RelationInputs,
    names: Option<&crate::names::NameCache>,
    commands: &crate::net::NetCommands,
) -> bool {
    let type_flags = target
        .and_then(|s| s.0.object_entry())
        .filter(|&e| e != 0)
        .and_then(|entry| {
            names.map(|names| {
                names.resolve_creature(entry, guid, commands);
                names.creature_record(entry).map_or(0, |r| r.type_flags)
            })
        })
        .unwrap_or(0);
    let has_295 = has_active_aura_295(catalog, auras);
    all_visible(
        has_295,
        local_guid,
        relations.ring_reaction(target, Some(player)),
        type_flags,
    )
}

/// The persistent and area-aura effects `0x76bed0` answers.
const AREA_EFFECTS: [u32; 7] = [27, 35, 65, 119, 128, 129, 143];

/// What [`list`] reads beside the auras: the catalog, the object manager's lookup for a caster's
/// links (`0x60b6a6`), and the player's learned spells and the dispel types they remove, which
/// the `RAID` list reads as each aura enters it (`0x72c8a1`), the steal mask `[0xbe5d68]`, the
/// player's and its pet's guids, and the pet's book (`0xbe7d98`, sorted beside the player's at
/// `0x53cae7`).
pub(super) struct ListCtx<'a> {
    pub(super) catalog: Option<&'a SpellCatalog>,
    pub(super) held: &'a dyn Fn(u64) -> Option<&'a ObjectStore>,
    pub(super) known: Option<&'a BTreeSet<u32>>,
    pub(super) dispels: &'a [u32],
    pub(super) steal: u32,
    pub(super) me: u64,
    pub(super) pet: u64,
    pub(super) pet_known: &'a [u32],
}

impl<'a> ListCtx<'a> {
    pub(super) fn new(
        catalog: Option<&'a SpellCatalog>,
        held: &'a dyn Fn(u64) -> Option<&'a ObjectStore>,
        actions: Option<&'a PlayerActions>,
        dispels: &'a [u32],
    ) -> Self {
        let known = actions.map(|a| &a.spells);
        ListCtx {
            catalog,
            held,
            known,
            dispels,
            steal: 0,
            me: 0,
            pet: 0,
            pet_known: &[],
        }
    }
}

/// The pet's book, [`ListCtx::pet_known`]: the 12340 packet's spell list (`SMSG_PET_SPELLS`).
pub(super) fn pet_book(bar: &crate::app_core::state::PetBar) -> Vec<u32> {
    bar.native
        .iter()
        .flat_map(|n| &n.spells)
        .map(|e| e.id())
        .collect()
}

#[cfg(test)]
fn nothing_held<'a>(_: u64) -> Option<&'a ObjectStore> {
    None
}

/// A context over `catalog` alone: no objects, no spells.
#[cfg(test)]
pub(super) fn bare(catalog: Option<&SpellCatalog>) -> ListCtx<'_> {
    ListCtx::new(catalog, &nothing_held, None, &[])
}

/// What the known-spell scan `0x542170` leaves for the aura lists, rebuilt when the catalog or
/// the book moves.
#[derive(Default)]
pub(super) struct BookScan {
    /// The dispel types `0x53bdf0` searches (`0xbe8e3c`).
    pub(super) dispels: Vec<u32>,
    /// The steal mask `[0xbe5d68]`, zeroed per scan (`0x53ee50`).
    pub(super) steal: u32,
}

impl BookScan {
    /// Rescan when the catalog (`catalog_moved`) or the book moved; no book, nothing.
    pub(super) fn update(
        &mut self,
        catalog: Option<&SpellCatalog>,
        actions: Option<&bevy::prelude::Res<PlayerActions>>,
        catalog_moved: bool,
    ) {
        match actions {
            None => *self = BookScan::default(),
            Some(a) if catalog_moved || bevy::prelude::DetectChanges::is_changed(a) => {
                self.scan(a.spells.iter().filter_map(|&id| catalog?.get(id)));
            }
            Some(_) => {}
        }
    }

    /// Each learned `SPELL_EFFECT_DISPEL` (38) not aimed at an enemy (implicit target A 6) adds
    /// its misc value to the dispel types; the last learned spell whose `Effect[0]` is 126 (steal
    /// a buff) at an enemy sets the steal mask to `1 << EffectMiscValue[0]` (`0x542222`). The
    /// scan prefers a nonzero `SpellDispelType.dbc` mask (`+8`, `0x54225b`), which is 0 on the
    /// row of the one such 12340 spell (Spellsteal, Magic), so the fallback is what runs.
    pub(super) fn scan<'d>(&mut self, book: impl Iterator<Item = &'d SpellDisplay>) {
        *self = BookScan::default();
        for d in book {
            for i in 0..3 {
                let misc = d.effect_misc_value[i] as u32;
                let dispel = d.effects[i] == 38 && d.effect_implicit_target_a[i] != 6;
                if dispel && !self.dispels.contains(&misc) {
                    self.dispels.push(misc);
                }
            }
            if d.effects[0] == 126 && d.effect_implicit_target_a[0] == 6 {
                self.steal = 1u32.wrapping_shl(d.effect_misc_value[0] as u32);
            }
        }
    }
}

/// The `RAID` list's test (`0x72c8a1`): a helpful aura of a learned spell `0x53d8a0` lets reach
/// others (no `AttributesEx3 & 0x4000`, implicit target A not the caster, no area or persistent
/// area effect), or a harmful one whose dispel type the player removes (`0x53bdf0`).
pub(super) fn in_raid_list(ctx: &ListCtx, spell_id: u32, helpful: bool) -> bool {
    let d = ctx.catalog.and_then(|c| c.get(spell_id));
    d.is_some_and(|d| match helpful {
        true => {
            ctx.known.is_some_and(|k| k.contains(&spell_id))
                && d.attributes_ex3 & 0x4000 == 0
                && d.effect_implicit_target_a[0] != 1
                && !d.effects.iter().any(|e| AREA_EFFECTS.contains(e))
        }
        false => ctx.dispels.contains(&d.dispel),
    })
}

/// Membership in a held unit's lists (`0x72c510`): an effect bit set (`flags & 7`, `0x72c733`),
/// then the display filter `0x53d580` past the attributes [`super::shown_in_aura_ui`] tests:
/// a passive spell only with an effect in `0x76bed0`'s set (all three, active or not);
/// `AttributesEx5 & 0x8000000` hides a self-cast aura (`AFLAG_CASTER`, the filter's third
/// argument `flags >> 3 & 1`) and `& 0x10000000` any other; `AttributesEx6 & 0x100000` shows
/// only the player's or its pet's (`0x5d3390(0)`, the pet module's first guid [inferred]). A
/// catalog miss stays listed, as in [`super::shown_in_aura_ui`]. Labelled: the `+0x274`
/// (`RequiredAuraVision`) test `0x4f72e0` is not carried.
fn listed(ctx: &ListCtx, unit: u64, a: &NativeAura) -> bool {
    let d = ctx.catalog.and_then(|c| c.get(a.spell_id));
    let caster = a.caster_guid.unwrap_or(unit);
    let hide_ex5 = if a.flags & 0x8 != 0 {
        0x0800_0000
    } else {
        0x1000_0000
    };
    a.flags & 7 != 0
        && d.is_none_or(|d| {
            (d.attributes & 0x40 == 0 || d.effects.iter().any(|e| AREA_EFFECTS.contains(e)))
                && d.attributes_ex5 & hide_ex5 == 0
                && (d.attributes_ex6 & 0x10_0000 == 0
                    || caster != 0 && (caster == ctx.me || caster == ctx.pet))
        })
}

/// A held unit's rows ([`list`]) in slot order, its members only ([`listed`]), which
/// [`super::order`] arranges. The roster record's walk (`0x614a29`) runs neither test.
pub(super) fn held_list(
    ctx: &ListCtx,
    unit: u64,
    auras: &[StampedAura],
    all_visible: bool,
    clocks: (f64, f64),
    can_attack: bool,
) -> (Vec<AuraState>, Vec<(u8, u8)>) {
    let members: Vec<_> = auras
        .iter()
        .filter(|s| listed(ctx, unit, &s.aura))
        .cloned()
        .collect();
    list(ctx, unit, &members, all_visible, clocks, can_attack)
}

/// `isStealable` (`0x53d680`): a steal mask, the player able to attack the holder
/// (`CanAttack 0x729740`), and a helpful (`0x80` clear), not passive aura with no active effect
/// in `0x76bed0`'s set, not channeled (`AttributesEx & 0x44`) nor `AttributesEx4 & 0x40`, whose
/// `1 << Dispel` the mask covers (a `shl`, so the count wraps at 32).
fn stealable(steal: u32, can_attack: bool, d: Option<&SpellDisplay>, flags: u8) -> bool {
    steal != 0
        && can_attack
        && flags & 0x80 == 0
        && d.is_some_and(|d| {
            d.attributes & 0x40 == 0
                && !(0..3).any(|i| flags & (1 << i) != 0 && AREA_EFFECTS.contains(&d.effects[i]))
                && d.attributes_ex & 0x44 == 0
                && d.attributes_ex4 & 0x40 == 0
                && 1u32.wrapping_shl(d.dispel) & steal != 0
        })
}

/// Refresh only metadata whose inputs can move without an aura packet, given the aura's wire
/// `flags` and whether the player can attack its holder. Keep the cached row's strings, slot
/// order and absolute expiration time; report only observable metadata changes.
pub(super) fn refresh_context(
    ctx: &ListCtx,
    state: &mut AuraState,
    flags: u8,
    can_attack: bool,
) -> bool {
    let caster_links = (ctx.held)(state.caster)
        .filter(|c| c.is_unit())
        .map_or([0; 2], |c| {
            let c = &c.0;
            [
                c.unit_charmed_by().or(c.unit_created_by()).unwrap_or(0),
                c.unit_charm().or(c.unit_summon()).unwrap_or(0),
            ]
        });
    let d = ctx.catalog.and_then(|c| c.get(state.spell_id));
    let steal = stealable(ctx.steal, can_attack, d, flags);
    let changed = state.caster_links != caster_links || state.stealable != steal;
    state.caster_links = caster_links;
    state.stealable = steal;
    changed
}

/// A roster record's `RAID` positions: its walk (`0x614a29`) tests each aura as it reads, in slot
/// order, so they follow the book with no aura packet.
pub(super) fn record_raid(ctx: &ListCtx, list: &mut [AuraState]) -> bool {
    let mut next = 0;
    let mut changed = false;
    for a in list {
        let raid = in_raid_list(ctx, a.spell_id, a.helpful).then(|| {
            next += 1;
            next - 1
        });
        changed |= a.raid != raid;
        a.raid = raid;
    }
    changed
}

/// `unit`'s list in slot order, with each row's slot and wire flags and its record `RAID`
/// positions ([`record_raid`]): the record's caster is the wire's, or `unit` itself under
/// `AFLAG_CASTER` (`0x716553`); a roster record's has none, so it passes `unit` 0 and casters of
/// 0, and `can_attack` (the player can attack `unit`) false.
pub(super) fn list(
    ctx: &ListCtx,
    unit: u64,
    auras: &[StampedAura],
    all_visible: bool,
    clocks: (f64, f64),
    can_attack: bool,
) -> (Vec<AuraState>, Vec<(u8, u8)>) {
    let (now, script_now) = clocks;
    if !all_visible {
        return Default::default();
    }
    let (mut states, wire): (Vec<_>, Vec<_>) = auras
        .iter()
        .filter(|s| super::shown_in_aura_ui(ctx.catalog, s.aura.spell_id))
        .map(|s| {
            let a = &s.aura;
            let d = ctx.catalog.and_then(|c| c.get(a.spell_id));
            let mut state = super::unit_aura_state(ctx.catalog, 0, a.spell_id, a.stacks, 0);
            // The search's sign and cancel tests read flag bits 0x80 and 0x10 (`0x72caa1`,
            // `0x72cad0`).
            state.helpful = a.flags & 0x80 == 0;
            state.cancelable = a.flags & 0x10 != 0;
            state.duration = a.max_duration_ms.map_or(0.0, |ms| f64::from(ms) / 1000.0);
            state.expiration_time = a.remaining_ms.map_or(0.0, |ms| {
                script_now + s.received_at + f64::from(ms) / 1000.0 - now
            });
            state.until_cancelled = a.remaining_ms.is_none();
            state.caster = a.caster_guid.unwrap_or(unit);
            state.rank = d.and_then(|d| d.rank.clone());
            state.consolidate = d.is_some_and(|d| d.attributes_ex7 & 0x1000_0000 != 0);
            refresh_context(ctx, &mut state, a.flags, can_attack);
            (state, (a.slot, a.flags))
        })
        .unzip();
    record_raid(ctx, &mut states);
    (states, wire)
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrathplus_formats::SpellDisplay;
    use wrathplus_protocol::wrath_auras::NativeAura;
    #[test]
    fn native_295_guard_uses_present_effects_and_missing_rows_are_visible() {
        let catalog = SpellCatalog::from_displays(std::collections::HashMap::from([(
            123,
            wrathplus_formats::SpellDisplay {
                effect_apply_aura: [0, 295, 0],
                ..Default::default()
            },
        )]));
        let stamp = |flags| StampedAura {
            aura: NativeAura {
                slot: 1,
                spell_id: 123,
                flags,
                level: 80,
                stacks: 1,
                caster_guid: None,
                max_duration_ms: None,
                remaining_ms: None,
            },
            received_at: 0.0,
        };
        let missing = SpellCatalog::from_displays(Default::default());
        assert!(!has_active_aura_295(Some(&missing), &[stamp(2)]));
        assert!(!has_active_aura_295(None, &[stamp(2)]));
        assert!(!has_active_aura_295(Some(&catalog), &[stamp(1)]));
        assert!(has_active_aura_295(Some(&catalog), &[stamp(2)]));
        for slot in 0..3 {
            let mut effect_apply_aura = [0; 3];
            effect_apply_aura[slot] = 295;
            let catalog = SpellCatalog::from_displays(std::collections::HashMap::from([(
                123,
                wrathplus_formats::SpellDisplay {
                    effect_apply_aura,
                    ..Default::default()
                },
            )]));
            for present in 0..3 {
                assert_eq!(
                    has_active_aura_295(Some(&catalog), &[stamp(1 << present)]),
                    slot == present
                );
            }
        }
        assert!(!all_visible(true, 7, 3, 0));
        assert!(all_visible(true, 7, 4, 0));
        assert!(all_visible(true, 0, 3, 0));
        assert!(all_visible(true, 7, 3, 0x04000000));
        assert!(all_visible(false, 7, 3, 0));
        assert!(list(
            &bare(Some(&catalog)),
            0,
            &[stamp(2), stamp(0x82)],
            false,
            (0.0, 0.0),
            false
        )
        .0
        .is_empty());
    }

    #[test]
    fn native_slots_do_not_encode_polarity_and_duration_is_not_remaining() {
        let mut aura = NativeAura {
            slot: 63,
            spell_id: 123,
            flags: 0x10,
            level: 80,
            stacks: 0,
            caster_guid: Some(9),
            max_duration_ms: Some(30000),
            remaining_ms: Some(18000),
        };
        let stamp = StampedAura {
            aura: aura.clone(),
            received_at: 4.0,
        };
        let list = list(&bare(None), 5, &[stamp], true, (7.0, 100.0), false).0;
        assert!(list[0].helpful);
        assert_eq!(list[0].caster, 9, "the wire's caster");
        assert_eq!(list[0].count, 0);
        assert_eq!(list[0].duration, 30.0);
        assert_eq!(list[0].expiration_time, 115.0);
        aura.slot = 0;
        aura.flags = 0x90;
        aura.remaining_ms = None;
        aura.max_duration_ms = None;
        aura.caster_guid = None;
        let stamp = |aura| StampedAura {
            aura,
            received_at: 4.0,
        };
        let list = super::list(
            &bare(None),
            5,
            &[stamp(aura.clone())],
            true,
            (7.0, 100.0),
            false,
        )
        .0;
        assert!(!list[0].helpful, "0x72caa1 reads 0x80");
        assert!(list[0].cancelable, "0x72cad0 reads 0x10 alone");
        assert_eq!(list[0].expiration_time, 0.0);
        assert!(list[0].until_cancelled);
        assert_eq!(
            list[0].caster, 5,
            "AFLAG_CASTER: the unit itself (0x716558)"
        );

        // The record's rank and consolidate bit, a held caster's links, and the RAID tests.
        let display = |rank: &str, ex3, ex7, target_a, dispel, effects| SpellDisplay {
            rank: Some(rank.into()),
            attributes_ex3: ex3,
            attributes_ex7: ex7,
            effect_implicit_target_a: [target_a, 0, 0],
            effects,
            dispel,
            ..Default::default()
        };
        let catalog = SpellCatalog::from_displays(std::collections::HashMap::from([
            (1, display("Rank 2", 0, 0x1000_0000, 21, 0, [6, 0, 0])),
            (2, display("", 0, 0, 1, 0, [6, 0, 0])),
            (3, display("", 0x4000, 0, 21, 0, [6, 0, 0])),
            (4, display("", 0, 0, 21, 0, [35, 0, 0])),
            (5, display("", 0, 0, 6, 1, [6, 0, 0])),
            (6, display("", 0, 0, 6, 2, [6, 0, 0])),
        ]));
        use wrathplus_protocol::types::{Field, ObjectFields};
        let totem = ObjectStore(ObjectFields::from_pairs(&[
            (Field::ObjectType.index(), 0x9),
            (Field::UnitCreatedby.index(), 0x10),
            (Field::UnitCreatedby.index() + 1, 0),
        ]));
        let held = |g: u64| (g == 0x77).then_some(&totem);
        let known = std::collections::BTreeSet::from([1, 2, 3, 4]);
        let actions = PlayerActions {
            spells: known,
            ..Default::default()
        };
        let ctx = ListCtx::new(Some(&catalog), &held, Some(&actions), &[1]);
        let auras: Vec<_> = (1..=6)
            .map(|spell_id| NativeAura {
                spell_id,
                flags: if spell_id < 5 { 0x10 } else { 0x80 },
                caster_guid: Some(0x77),
                ..aura.clone()
            })
            .map(stamp)
            .collect();
        let list = super::list(&ctx, 5, &auras, true, (7.0, 100.0), false).0;
        let a = &list[0];
        assert_eq!((a.rank.as_deref(), a.consolidate), (Some("Rank 2"), true));
        assert_eq!(a.caster_links, [0x10, 0], "CREATEDBY, no pet (0x60b6c0)");
        let raid: Vec<_> = list.iter().map(|a| a.raid).collect();
        let want = [Some(0), None, None, None, Some(1), None];
        assert_eq!(raid, want, "0x53d8a0, 0x53bdf0, in a record's slot order");
    }

    /// The steal mask (`0x542222`) and `isStealable` (`0x53d680`).
    #[test]
    fn a_helpful_magic_aura_is_stealable_only_with_a_steal_spell_on_an_attackable_holder() {
        let steal = |target_a| SpellDisplay {
            effects: [126, 0, 0],
            effect_implicit_target_a: [target_a, 0, 0],
            effect_misc_value: [1, 0, 0],
            ..Default::default()
        };
        let mut book = BookScan::default();
        book.scan([steal(21)].iter());
        assert_eq!(book.steal, 0, "implicit target A 6 only");
        book.scan([steal(6)].iter());
        assert_eq!(book.steal, 2, "1 << EffectMiscValue[0], Magic");

        let magic = |id, f: fn(&mut SpellDisplay)| {
            let mut d = SpellDisplay {
                dispel: 1,
                effects: [6, 6, 0],
                ..Default::default()
            };
            f(&mut d);
            (id, d)
        };
        let catalog = SpellCatalog::from_displays(std::collections::HashMap::from([
            magic(1, |_| {}),
            magic(2, |d| d.attributes = 0x40),
            magic(3, |d| d.attributes_ex = 0x4),
            magic(4, |d| d.attributes_ex4 = 0x40),
            magic(5, |d| d.effects[1] = 35),
            magic(6, |d| d.dispel = 2),
        ]));
        let stamp = |spell_id, flags| StampedAura {
            aura: NativeAura {
                slot: 0,
                spell_id,
                flags,
                level: 80,
                stacks: 0,
                caster_guid: Some(9),
                max_duration_ms: None,
                remaining_ms: None,
            },
            received_at: 0.0,
        };
        let auras: Vec<_> = (1..=6)
            .map(|id| stamp(id, 0x13))
            .chain([stamp(1, 0x93), stamp(5, 0x11)])
            .collect();
        let stealable = |steal, can_attack| {
            let ctx = ListCtx {
                steal,
                ..bare(Some(&catalog))
            };
            let (list, _) = list(&ctx, 5, &auras, true, (0.0, 0.0), can_attack);
            list.iter().map(|a| a.stealable).collect::<Vec<_>>()
        };
        let want = [true, false, false, false, false, false, false, true];
        assert_eq!(
            stealable(2, true),
            want,
            "passive, channeled, Ex4 0x40, an active area effect, another type or harmful: no"
        );
        assert_eq!(stealable(0, true), [false; 8], "no steal spell known");
        assert_eq!(
            stealable(2, false),
            [false; 8],
            "a holder the player cannot attack"
        );

        // The mask and the holder move with no aura packet: the cached row follows.
        let ctx = ListCtx {
            steal: 2,
            ..bare(Some(&catalog))
        };
        let (mut list, flags) = list(&ctx, 5, &auras[..1], true, (0.0, 0.0), false);
        assert!(refresh_context(&ctx, &mut list[0], flags[0].1, true));
        assert!(list[0].stealable);
        assert!(!refresh_context(&ctx, &mut list[0], flags[0].1, true));
    }

    /// A held unit's members (`0x72c733`, `0x53d580`); a roster record's walk tests neither.
    #[test]
    fn a_held_list_keeps_auras_with_an_effect_bit_that_the_display_filter_shows() {
        let spell = |id, f: fn(&mut SpellDisplay)| {
            let mut d = SpellDisplay::default();
            f(&mut d);
            (id, d)
        };
        let catalog = SpellCatalog::from_displays(std::collections::HashMap::from([
            spell(1, |_| {}),
            spell(2, |d| d.attributes = 0x40),
            spell(3, |d| (d.attributes, d.effects) = (0x40, [6, 0, 35])),
            spell(4, |d| d.attributes_ex5 = 0x0800_0000),
            spell(5, |d| d.attributes_ex5 = 0x1000_0000),
            spell(6, |d| d.attributes_ex6 = 0x10_0000),
        ]));
        let ctx = ListCtx {
            me: 7,
            pet: 8,
            ..bare(Some(&catalog))
        };
        let stamp = |spell_id, flags, caster_guid| StampedAura {
            aura: NativeAura {
                slot: spell_id as u8,
                spell_id,
                flags,
                level: 80,
                stacks: 0,
                caster_guid,
                max_duration_ms: None,
                remaining_ms: None,
            },
            received_at: 0.0,
        };
        let rows = [
            (stamp(1, 0x10, Some(9)), false, "no effect bit"),
            (stamp(1, 0x14, Some(9)), true, "effect 2's bit"),
            (stamp(2, 0x11, Some(9)), false, "passive"),
            (
                stamp(3, 0x11, Some(9)),
                true,
                "passive with an area effect, even inactive",
            ),
            (stamp(4, 0x19, None), false, "Ex5 0x8000000, self-cast"),
            (stamp(4, 0x11, Some(9)), true, "Ex5 0x8000000, another's"),
            (stamp(5, 0x19, None), true, "Ex5 0x10000000, self-cast"),
            (stamp(5, 0x11, Some(9)), false, "Ex5 0x10000000, another's"),
            (stamp(6, 0x11, Some(7)), true, "Ex6 0x100000, the player's"),
            (stamp(6, 0x11, Some(8)), true, "Ex6 0x100000, the pet's"),
            (stamp(6, 0x11, Some(9)), false, "Ex6 0x100000, another's"),
            (stamp(99, 0x11, Some(9)), true, "a catalog miss"),
        ];
        for (aura, want, why) in rows {
            let held = held_list(
                &ctx,
                9,
                std::slice::from_ref(&aura),
                true,
                (0.0, 0.0),
                false,
            );
            assert_eq!(held.0.len(), usize::from(want), "{why}");
            let record = list(&ctx, 9, &[aura], true, (0.0, 0.0), false);
            assert_eq!(record.0.len(), 1, "a record lists it: {why}");
        }
    }
}
