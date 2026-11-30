//! A macro slot's face through its record, as build 12340's bar verbs read it: the item wins over
//! the spell (`0x5a8070`, `0x5a8c30`), `GetActionTexture` tests the weapon faces before the
//! macro's icon (`0x5a97f0`), and the count and consumable gate follow the bound item or spell
//! (`0x5aa920`, `0x5a9360`).

use std::collections::HashMap;

use wrathplus_protocol::types::{ACTION_KIND_ITEM, ACTION_KIND_SPELL};
use wrathplus_ui::script::{MacroRecord, UiScript};

/// `0x566ac0`'s literal (`0xa0f850`), compared with `strncmp` against the stored icon name.
const QUESTION_MARK: &str = "Interface\\Icons\\INV_Misc_QuestionMark";

/// A slot's `(texture, count, consumable)`.
pub(super) type Face = (Option<String>, u32, bool);

/// What a macro slot's face reads of one macro: its stored icon and its record's binding.
#[derive(Clone, PartialEq)]
struct Bound {
    stored: Option<String>,
    spell: i32,
    item: u32,
    pet_book: bool,
    target: u64,
}

/// Each macro's [`Bound`], re-read when either generation moves.
#[derive(Default)]
pub(super) struct MacroFaces {
    by_id: HashMap<u32, Bound>,
    generations: Option<(u64, u64)>,
}

impl MacroFaces {
    /// Re-read on a moved generation, answering the macros whose spell, item or target moved:
    /// each such record write is a `0x5aa920` refresh of its slots.
    pub(super) fn sync(&mut self, script: &UiScript) -> Vec<u32> {
        let generations = (
            script.macros_generation(),
            script.macro_records_generation(),
        );
        if self.generations == Some(generations) {
            return Vec::new();
        }
        self.generations = Some(generations);
        let table = script.macros();
        let bound = |(id, r): (u32, MacroRecord)| {
            let stored = table.by_id(id).and_then(|m| m.texture.clone());
            let (spell, item, pet_book, target) = (r.spell, r.item, r.pet_book, r.target);
            let b = Bound {
                stored,
                spell,
                item,
                pet_book,
                target,
            };
            (id, b)
        };
        let fresh: HashMap<_, _> = script.macro_records().into_iter().map(bound).collect();
        let key = |b: &Bound| (b.spell, b.item, b.target);
        let moved = (fresh.iter())
            .filter(|(id, b)| self.by_id.get(id).is_none_or(|o| key(o) != key(b)))
            .map(|(&id, _)| id)
            .collect();
        self.by_id = fresh;
        moved
    }

    /// Macro `id`'s face. `face` resolves a spell or item slot as the bar does; `weapon` is a
    /// spell's Attack or Shoot face (`0x5a96d0`, `0x5a9760`).
    pub(super) fn face(
        &self,
        id: u32,
        face: impl Fn(u8, u32) -> Face,
        weapon: impl Fn(u32) -> Option<String>,
    ) -> Face {
        let Some(rec) = self.by_id.get(&id) else {
            return (None, 0, false);
        };
        let bound = match (rec.item, rec.spell) {
            (0, s) if s > 0 => (ACTION_KIND_SPELL, s as u32),
            (0, _) => return (rec.stored.clone(), 0, false),
            (i, _) => (ACTION_KIND_ITEM, i),
        };
        let (texture, count, consumable) = face(bound.0, bound.1);
        let spell = (bound.0 == ACTION_KIND_SPELL).then_some(bound.1);
        // A pet-book spell keeps no count and spends nothing (`0x5aa991`, `0x5a941a`).
        let (count, consumable) = match spell.is_some() && rec.pet_book {
            true => (0, false),
            false => (count, consumable),
        };
        // The bound face replaces only the question mark (`0x566b27`); a missing icon keeps it.
        // Labelled: an item's use spell is not tested for the weapon faces, and a pet-book
        // spell's active icon reads the player's auras, not the pet's (`0x566bde`).
        let stored = || rec.stored.clone();
        let texture = match rec.stored.as_deref() == Some(QUESTION_MARK) {
            true => texture.or_else(stored),
            false => spell.and_then(weapon).or_else(stored),
        };
        (texture, count, consumable)
    }
}
