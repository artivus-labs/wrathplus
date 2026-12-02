use std::collections::BTreeSet;

use wrathplus_formats::{SpellCatalog, SpellDisplay};
use wrathplus_protocol::wrath_auras::NativeAura;

use super::*;
use crate::app_core::state::PlayerActions;
use crate::net::wrath_auras::StampedAura;

const ME: u64 = 0x10;
const OTHER: u64 = 0x99;

/// A buff whose spell applies an aura (effect 6), which `0x53d750` and the `RAID` test both need.
fn catalog() -> SpellCatalog {
    let buff = || SpellDisplay {
        effects: [6, 0, 0],
        ..Default::default()
    };
    SpellCatalog::from_displays((1..=9).map(|i| (i * 10, buff())).collect())
}

/// `(slot, spell, caster)` auras, all helpful, received at `at`.
fn snapshot(auras: &[(u8, u32, u64)], at: f64) -> Vec<StampedAura> {
    auras
        .iter()
        .map(|&(slot, spell_id, caster)| StampedAura {
            aura: NativeAura {
                slot,
                spell_id,
                flags: 0x11,
                level: 80,
                stacks: 0,
                caster_guid: Some(caster),
                max_duration_ms: None,
                remaining_ms: None,
            },
            received_at: at,
        })
        .collect()
}

/// The unit's list as `(spell, RAID position)`, read as `UnitAura` would.
fn read(
    order: &mut AuraOrder,
    catalog: &SpellCatalog,
    known: &[u32],
    auras: &[StampedAura],
    life: u64,
) -> Vec<(u32, Option<u8>)> {
    let actions = PlayerActions {
        spells: known.iter().copied().collect::<BTreeSet<_>>(),
        ..Default::default()
    };
    let held = |_: u64| None;
    let ctx = ListCtx {
        me: ME,
        ..ListCtx::new(Some(catalog), &held, Some(&actions), &[])
    };
    let (list, _) = order.list(&ctx, 7, (auras, life), true, (0.0, 0.0), false);
    list.iter().map(|a| (a.spell_id, a.raid)).collect()
}

fn spells(list: &[(u32, Option<u8>)]) -> Vec<u32> {
    list.iter().map(|&(s, _)| s).collect()
}

/// `0x72c510` and `0x727c00`: one batch enters high slot first, own auras lead, then known
/// spells', then the rest; a survivor never moves and a newcomer joins the end of its rank.
#[test]
fn the_list_ranks_newcomers_and_keeps_survivors_in_place() {
    let (catalog, mut order) = (catalog(), AuraOrder::default());
    let known = [20];
    let mut auras = vec![(1, 10, OTHER), (2, 20, OTHER), (3, 30, ME), (4, 40, OTHER)];
    let list = read(&mut order, &catalog, &known, &snapshot(&auras, 0.0), 1);
    assert_eq!(
        spells(&list),
        [30, 20, 40, 10],
        "own, known, then slot 4 before 1"
    );

    // A rank-2 aura in a lower slot and an own aura in a higher one, in one update.
    auras.extend([(0, 50, OTHER), (5, 60, ME)]);
    let list = read(&mut order, &catalog, &known, &snapshot(&auras, 1.0), 1);
    assert_eq!(spells(&list), [30, 60, 20, 40, 10, 50]);

    // Two newcomers of one rank: the higher slot first.
    auras.extend([(6, 70, OTHER), (7, 80, OTHER)]);
    let list = read(&mut order, &catalog, &known, &snapshot(&auras, 2.0), 1);
    assert_eq!(spells(&list), [30, 60, 20, 40, 10, 50, 80, 70]);

    // A slot that loses its spell is cut; its next spell is a newcomer.
    auras.retain(|a| a.1 != 40);
    auras.push((4, 90, OTHER));
    let list = read(&mut order, &catalog, &known, &snapshot(&auras, 3.0), 1);
    assert_eq!(spells(&list), [30, 60, 20, 10, 50, 80, 70, 90]);

    // A new object (`0x73fb3a`) starts empty: the same auras are one batch again.
    let list = read(&mut order, &catalog, &known, &snapshot(&auras, 3.0), 2);
    assert_eq!(spells(&list), [60, 30, 20, 80, 70, 90, 10, 50]);
    order.retain(None);
    assert!(order.units.is_empty(), "no packets hold the unit");
}

/// The `RAID` list (`+0xe58`) is filled only at a rebuild and never retested, so it is not the
/// plain list filtered at read.
#[test]
fn the_raid_list_gains_only_at_a_rebuild_and_keeps_its_entries() {
    let (catalog, mut order) = (catalog(), AuraOrder::default());
    let auras = [(1, 10, OTHER), (2, 20, OTHER), (3, 30, OTHER)];
    let list = read(&mut order, &catalog, &[20], &snapshot(&auras, 0.0), 1);
    assert_eq!(list, [(20, Some(0)), (30, None), (10, None)]);

    // Learning 10 moves nothing until an aura packet invalidates the lists.
    let list = read(&mut order, &catalog, &[10, 20], &snapshot(&auras, 0.0), 1);
    assert_eq!(list, [(20, Some(0)), (30, None), (10, None)]);
    let list = read(&mut order, &catalog, &[10, 20], &snapshot(&auras, 1.0), 1);
    assert_eq!(
        list,
        [(20, Some(0)), (30, None), (10, Some(1))],
        "joins the RAID list at its rank's end; the plain list keeps its place"
    );

    // Unlearning both and a new packet: survivors stay.
    let list = read(&mut order, &catalog, &[], &snapshot(&auras, 2.0), 1);
    assert_eq!(list, [(20, Some(0)), (30, None), (10, Some(1))]);
}

/// The display lists are host state: a read with nothing changed is the same list.
#[test]
fn an_unchanged_snapshot_reads_the_same_list() {
    let (catalog, mut order) = (catalog(), AuraOrder::default());
    let auras = snapshot(&[(1, 10, OTHER), (2, 20, ME)], 0.0);
    let first = read(&mut order, &catalog, &[], &auras, 1);
    assert_eq!(first, read(&mut order, &catalog, &[], &auras, 1));
}
