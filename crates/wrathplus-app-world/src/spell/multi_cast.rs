//! What calls the multi-cast slot rebuild `0x5ab9d0`, which always ends in a deferred
//! `UPDATE_MULTI_CAST_ACTIONBAR` (`0x5abaaa` through `0x615020`): learning and unlearning a spell.

use std::collections::BTreeSet;

use bevy::prelude::*;

use crate::app_core::state::Spells;

/// Call of the Elements, of the Ancestors, of the Spirits and Totemic Recall (`0xaccccc`).
const PAGE_SPELLS: [u32; 4] = [66842, 66843, 66844, 36936];

/// The rebuilds called, which the UI answers with one event per frame that moved the count: the
/// signal is deferred, and a frame's several coalesce.
#[derive(Resource, Default)]
pub struct MultiCastRebuilds(pub u32);

/// The multi-cast lists (bit 0 fire to bit 3 air) a spell belongs to: a player totem
/// (`AttributesEx7 & 0x20`, `0x5428ad`) by its required totem categories (`0x5a7b50`).
fn lists(spells: &Spells, spell: u32) -> u8 {
    let Some(d) = spells
        .catalog
        .get(spell)
        .filter(|d| d.attributes_ex7 & 0x20 != 0)
    else {
        return 0;
    };
    d.totem_categories.iter().fold(0, |mask, &c| {
        mask | match c {
            4 => 1,
            2 => 2,
            5 => 4,
            3 => 8,
            21 => 0xf,
            _ => 0,
        }
    })
}

impl MultiCastRebuilds {
    /// An announced learn (`0x542030` with its flag set: `SMSG_LEARNED_SPELL` and a supersede's new
    /// rank, never `SMSG_INITIAL_SPELLS`) rebuilds when the spell joins a list or is a page spell
    /// (`0x542d30`), unless its `AttributesEx4 & 0x8000` returns first (`0x542856`). Called
    /// before the spell enters `known`.
    pub fn learned(&mut self, spell: u32, known: &BTreeSet<u32>, spells: Option<&Spells>) {
        let Some(spells) = spells else { return };
        if spells
            .catalog
            .get(spell)
            .is_some_and(|d| d.attributes_ex4 & 0x8000 != 0)
        {
            return;
        }
        let joins = !known.contains(&spell) && lists(spells, spell) != 0;
        if joins || PAGE_SPELLS.contains(&spell) {
            self.0 = self.0.wrapping_add(1);
        }
    }

    /// An unlearn (`0x53fad0`) rebuilds for a page spell, or when the spell was the last of a
    /// list (`0x53ff19`). Called while the spell is still in `known`.
    pub fn unlearned(&mut self, spell: u32, known: &BTreeSet<u32>, spells: Option<&Spells>) {
        let Some(spells) = spells else { return };
        let held = if known.contains(&spell) {
            lists(spells, spell)
        } else {
            0
        };
        // Only a totem's unlearn walks the book.
        let emptied = held != 0
            && held
                & !known
                    .iter()
                    .filter(|&&id| id != spell)
                    .fold(0, |mask, &id| mask | lists(spells, id))
                != 0;
        if PAGE_SPELLS.contains(&spell) || emptied {
            self.0 = self.0.wrapping_add(1);
        }
    }
}
