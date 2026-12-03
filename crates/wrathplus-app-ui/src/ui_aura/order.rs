//! The display order build 12340 keeps on each unit object: two lists of `(slot, spell)`, the
//! plain one (`unit+0xdd4`) and the `RAID` one (`+0xe58`), which every index-taking verb reads
//! through the one search `0x72c9b0`. An aura packet for the unit invalidates them (`0x72f71e`
//! clears `unit+0xa30 & 0x40000`, its only clear) and the next read rebuilds them in place
//! (`0x72c510`): an entry whose slot lost its spell or effect bits is cut, then the slots are
//! walked high to low and each new member goes in after the last entry of its rank
//! (`0x727c00`). Survivors never move, so an aura keeps its place for its life and a newcomer
//! joins the end of its rank; only auras entering in one rebuild (a spawn, a login) land high
//! slot first. A new unit object starts with empty lists (`0x73fb3a`).
//!
//! Both lists are kept: the `RAID` list gains an aura that became eligible after it landed (a
//! spell learned) only at a later rebuild, at the end of its rank, and keeps one that no longer
//! is, so it is not the plain list filtered at read.

use std::collections::HashMap;

use wrathplus_ui::script::AuraState;

use super::native::{self, ListCtx};
use crate::net::wrath_auras::{PacketAuras, StampedAura};

/// One unit object's lists, and the snapshot they were last rebuilt from.
#[derive(Default)]
struct Lists {
    life: u64,
    seen: Vec<StampedAura>,
    entries: [Vec<(u8, u32)>; 2],
}

/// Every unit object's lists, by guid: host state, as the objects are, so a `/reload` keeps them.
#[derive(Default)]
pub(super) struct AuraOrder {
    units: HashMap<u64, Lists>,
}

/// A member as `0x727c00` weighs it.
struct Row {
    key: (u8, u32),
    rank: u8,
    raid: bool,
}

impl AuraOrder {
    /// Forget each unit object the packets no longer hold, or hold as a new life.
    pub(super) fn retain(&mut self, packets: Option<&PacketAuras>) {
        let life = |p: &PacketAuras, g: &u64| p.life.get(g).copied().unwrap_or(0);
        self.units.retain(|g, l| {
            packets.is_some_and(|p| p.by_guid.contains_key(g) && life(p, g) == l.life)
        });
    }

    /// `unit`'s members ([`native::held_list`]) in its plain list's order, each with its `RAID`
    /// position and its slot and flags, rebuilding the lists when `auras` (of object `life`)
    /// moved since the last read; nothing when `all_visible` is false.
    pub(super) fn list(
        &mut self,
        ctx: &ListCtx,
        unit: u64,
        (auras, life): (&[StampedAura], u64),
        all_visible: bool,
        clocks: (f64, f64),
        can_attack: bool,
    ) -> (Vec<AuraState>, Vec<(u8, u8)>) {
        let (states, wire) = native::held_list(ctx, unit, auras, true, clocks, can_attack);
        let rows: Vec<Row> = states
            .iter()
            .zip(&wire)
            .map(|(a, &(slot, _))| Row {
                key: (slot, a.spell_id),
                rank: rank(ctx, a),
                raid: native::in_raid_list(ctx, a.spell_id, a.helpful),
            })
            .collect();
        let lists = self.units.entry(unit).or_default();
        if lists.life != life {
            *lists = Lists {
                life,
                ..Default::default()
            };
        }
        if lists.seen != auras {
            lists.seen = auras.to_vec();
            rebuild(&mut lists.entries, &rows);
        }
        if !all_visible {
            return Default::default();
        }
        let mut states: Vec<_> = states.into_iter().map(Some).collect();
        let [plain, raid] = &lists.entries;
        plain
            .iter()
            .filter_map(|key| {
                let i = rows.iter().position(|r| r.key == *key)?;
                let mut a = states[i].take()?;
                a.raid = raid.iter().position(|k| k == key).map(|p| p as u8);
                Some((a, wire[i]))
            })
            .unzip()
    }
}

/// The rank `0x727c00` reads off an aura's record as it scans: 0 when the player, its pet, charm
/// or vehicle cast it (`0x53bd70`); 1 when the player's or its pet's book holds the spell and it
/// has an effect in `0x76bd50`'s set (`0x53d750`); else 2. Labelled: `0x53d750`'s other arm, a
/// caster whose creature entry a known summon spell names, gated on `[caster+0x964]`, is not
/// carried.
fn rank(ctx: &ListCtx, a: &AuraState) -> u8 {
    const EFFECTS: [u32; 8] = [6, 27, 35, 65, 119, 128, 129, 143];
    let me = ctx.me;
    if me != 0 && a.caster != 0 && (a.caster == me || a.caster_links.contains(&me)) {
        return 0;
    }
    let known =
        ctx.known.is_some_and(|k| k.contains(&a.spell_id)) || ctx.pet_known.contains(&a.spell_id);
    let d = ctx.catalog.and_then(|c| c.get(a.spell_id));
    match known && d.is_some_and(|d| d.effects.iter().any(|e| EFFECTS.contains(e))) {
        true => 1,
        false => 2,
    }
}

/// `0x72c510` over `rows`, the members: cut each entry whose slot no longer
/// holds its spell as a member (`0x72c5b2`-`0x72c63c`), then walk the slots high to low and put
/// each member not yet listed into the plain list and, if eligible, the `RAID` one
/// (`0x72c6ca`-`0x72c984`). An entry in the `RAID` list is never retested.
fn rebuild(entries: &mut [Vec<(u8, u32)>; 2], rows: &[Row]) {
    for list in entries.iter_mut() {
        list.retain(|key| rows.iter().any(|r| r.key == *key));
    }
    let mut walk: Vec<&Row> = rows.iter().collect();
    walk.sort_unstable_by_key(|r| std::cmp::Reverse(r.key.0));
    for row in walk {
        for (n, list) in entries.iter_mut().enumerate() {
            if (n == 0 || row.raid) && !list.contains(&row.key) {
                insert(list, row, rows);
            }
        }
    }
}

/// `0x727c00`: after the last entry whose rank, read now, is at most the newcomer's; rank 2
/// appends.
fn insert(list: &mut Vec<(u8, u32)>, row: &Row, rows: &[Row]) {
    let rank_of = |key: &(u8, u32)| rows.iter().find(|r| r.key == *key).map_or(2, |r| r.rank);
    let mut at = list.len();
    while at > 0 && rank_of(&list[at - 1]) > row.rank {
        at -= 1;
    }
    list.insert(at, row.key);
}

#[cfg(test)]
#[path = "order_tests.rs"]
mod tests;
