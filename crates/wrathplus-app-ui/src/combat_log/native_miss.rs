//! The misses `0x751b80` builds through the template `0x750500`: the miss type only (labelled: the
//! template's `0x74d980` amount groups are not traced), and nothing for a zero type. Its callers
//! are the spell-log miss (`0x6d3090`) and the immune log (`0x6ce3d0`), as damage-shield or
//! periodic misses, and a cast's own miss list, as `SPELL_MISSED` or, for a ranged-weapon spell
//! (`AttributesEx3 & 0x8000`, `0x751beb`), `RANGE_MISSED`: `SMSG_SPELL_GO`'s handler (`0x80ea7f`)
//! for a spell with no `Speed`, the missile's landing (`0x701050`, `0x703080`) for one with.
//! Labelled: a missile's miss is logged at the launch; a reflected cast's own outcome
//! (`0x80eb25`) is not built, the wire reader dropping its byte.
use super::{event, AuraGate, Fill, NativeCombatLog, V};

/// AzerothCore `SpellMissInfo`, which is the miss-type table `0xadbfac` index for index.
const MISS_TYPES: [&str; 12] = [
    "NONE", "MISS", "RESIST", "DODGE", "PARRY", "BLOCK", "EVADE", "IMMUNE", "IMMUNE", "DEFLECT",
    "ABSORB", "REFLECT",
];
/// `SPELL_MISS_IMMUNE`, the type `0x6ce3d0` passes.
pub(super) const MISS_IMMUNE: u8 = 7;

/// The handler's gate on the spell record ahead of its miss loop (`0x80ea3f`): for a spell with
/// no `Speed`, `AttributesEx2 & 0x80` clear.
pub(super) fn cast_miss_logged(d: &wrathplus_formats::SpellDisplay) -> bool {
    d.speed != 0.0 || d.attributes_ex2 & 0x80 == 0
}

/// The builder's event for a cast's miss (`0x751beb`): `RANGE_MISSED` for a ranged-weapon spell.
pub(super) fn cast_miss_event(d: &wrathplus_formats::SpellDisplay) -> u8 {
    match d.attributes_ex3 & 0x8000 {
        0 => event::SPELL_MISSED,
        _ => event::RANGE_MISSED,
    }
}

impl NativeCombatLog {
    fn miss(
        &mut self,
        event: u8,
        source: u64,
        dest: u64,
        spell: u32,
        code: u8,
        gate: Option<AuraGate>,
    ) {
        if let Some(miss) = MISS_TYPES.get(usize::from(code)).filter(|_| code != 0) {
            let suffix = vec![V::Str((*miss).into())];
            self.push_with(event, source, dest, Some(spell), suffix, Fill::None, gate);
        }
    }

    pub(super) fn shield_miss(&mut self, event: u8, source: u64, dest: u64, spell: u32, code: u8) {
        self.miss(event, source, dest, spell, code, None);
    }

    /// Each row of a cast's miss list, from the caster; the drain picks `RANGE_MISSED` by the spell.
    pub(super) fn cast_misses(&mut self, caster: u64, spell: u32, misses: &[(u64, u8)]) {
        for &(target, code) in misses {
            self.miss(
                event::SPELL_MISSED,
                caster,
                target,
                spell,
                code,
                Some(AuraGate::CastMiss),
            );
        }
    }
}
