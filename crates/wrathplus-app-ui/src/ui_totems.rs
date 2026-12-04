//! Build 12340's totem slots and multi-cast bar lists for the UI (`wrathplus_ui::script::TotemState`).
//! `SMSG_TOTEM_CREATED` fills a slot (AzerothCore `Totem::InitStats`: the slot 0-based from fire,
//! the totem's guid, its duration and spell); nothing on the wire empties one, so a slot clears
//! when its duration runs out or when its totem, once streamed, leaves the world.
//! `PLAYER_TOTEM_UPDATE` fires when a slot's totem streams in or the slot empties, never at the
//! packet (`0x526d18` fills the slot silently). A slot's multi-cast list is every known spell
//! whose `SUMMON` effect names a `SummonProperties.dbc` row with that totem slot (1 fire .. 4
//! air), in book order; the client's own list builder is not traced.

use std::time::{Duration, Instant};

use bevy::prelude::*;

use wrathplus_ui::script::{ScriptValue, TotemState, TotemView, UiScript};

use crate::app_core::state::PlayerActions;
use crate::app_core::state::Spells;
use crate::net::{GuidIndex, NetHandlerApp};
use crate::ui_companions::SummonSlots;
use wrathplus_protocol::{SessionEvent, SessionEventKind};

const SPELL_EFFECT_SUMMON: u32 = 28;

/// One created totem.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct TotemSlot {
    pub(crate) guid: u64,
    pub(crate) spell_id: u32,
    pub(crate) at: Instant,
    pub(crate) duration_ms: u32,
    /// The totem was streamed: its later absence is its end.
    pub(crate) seen: bool,
}

/// The four totem slots, fire, earth, water, air.
#[derive(Resource, Default, Debug)]
pub(crate) struct NativeTotems(pub(crate) [Option<TotemSlot>; 4]);

impl NativeTotems {
    /// `SMSG_TOTEM_CREATED`: a 0-based slot; a zero guid empties it.
    pub(crate) fn created(&mut self, slot: u8, guid: u64, duration_ms: u32, spell_id: u32) {
        let Some(entry) = self.0.get_mut(usize::from(slot)) else {
            return;
        };
        *entry = (guid != 0).then_some(TotemSlot {
            guid,
            spell_id,
            at: Instant::now(),
            duration_ms,
            seen: false,
        });
    }

    /// Drop the slots whose totem expired or left the world; the mask of slots whose totem first
    /// streamed in (`0x740140`) or that emptied (`0x5197d0`), `PLAYER_TOTEM_UPDATE`'s edges.
    fn expire(&mut self, now: Instant, index: &GuidIndex) -> u8 {
        let mut changed = 0;
        for (i, entry) in self.0.iter_mut().enumerate() {
            let Some(slot) = entry.as_mut() else {
                continue;
            };
            let streamed = index.0.contains_key(&slot.guid);
            let arrived = streamed && !slot.seen;
            slot.seen |= streamed;
            let expired = slot.duration_ms > 0
                && now.duration_since(slot.at)
                    >= Duration::from_millis(u64::from(slot.duration_ms));
            if expired || (slot.seen && !streamed) {
                *entry = None;
            }
            if arrived || entry.is_none() {
                changed |= 1 << i;
            }
        }
        changed
    }
}

pub struct UiTotemsPlugin;

impl Plugin for UiTotemsPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<NativeTotems>()
            // After `net::wrath_spell_control_capture` keeps the receipt.
            .net_handler(SessionEventKind::WrathSpellControl, on_totem_created)
            .net_handler(SessionEventKind::Connected, clear)
            .net_handler(SessionEventKind::Disconnected, clear)
            .add_systems(
                Update,
                feed_totems
                    .in_set(crate::app_core::schedule::UnitFeed)
                    .after(crate::ui_action::ActionBook),
            );
    }
}

/// `SMSG_TOTEM_CREATED` into its slot.
fn on_totem_created(In(event): In<SessionEvent>, mut totems: ResMut<NativeTotems>) {
    if let SessionEvent::WrathSpellControl {
        packet:
            wrathplus_protocol::wrath_spell_control::Packet::TotemCreated {
                slot,
                totem,
                duration_ms,
                spell_id,
            },
    } = event
    {
        totems.created(slot, totem, duration_ms, spell_id);
    }
}

fn clear(In(event): In<SessionEvent>, mut totems: ResMut<NativeTotems>) {
    if matches!(
        event,
        SessionEvent::Connected { .. } | SessionEvent::Disconnected { .. }
    ) {
        *totems = NativeTotems::default();
    }
}

/// The known spells that summon into each totem slot.
fn multicast_lists(
    known: &std::collections::BTreeSet<u32>,
    spells: &Spells,
    slots: Option<&SummonSlots>,
) -> [Vec<u32>; 4] {
    let mut lists: [Vec<u32>; 4] = Default::default();
    let Some(slots) = slots else {
        return lists;
    };
    for &id in known {
        let Some(d) = spells.catalog.get(id) else {
            continue;
        };
        let slot = (0..3).find_map(|i| {
            (d.effects[i] == SPELL_EFFECT_SUMMON)
                .then(|| u32::try_from(d.effect_misc_value_b[i]).ok())
                .flatten()
                .and_then(|row| slots.0.slot(row))
                .filter(|s| (1..=4).contains(s))
        });
        if let Some(slot) = slot {
            lists[slot as usize - 1].push(id);
        }
    }
    lists
}

#[allow(clippy::too_many_arguments)]
fn feed_totems(
    script: Option<NonSendMut<UiScript>>,
    mut totems: ResMut<NativeTotems>,
    index: Res<GuidIndex>,
    actions: Res<PlayerActions>,
    spells: Option<Res<Spells>>,
    slots: Option<Res<SummonSlots>>,
    clock: Res<crate::app_core::ui_flags::UiClock>,
    mut memory: Local<crate::app_core::vm_memo::VmMemo<Option<TotemState>>>,
    rebuilds: Option<Res<crate::spell::multi_cast::MultiCastRebuilds>>,
    mut answered: Local<crate::app_core::vm_memo::VmMemo<u32>>,
) {
    let (Some(mut script), Some(spells)) = (script, spells) else {
        return;
    };
    let changed = totems.expire(Instant::now(), &index);
    let get_time =
        |at: Instant| clock.ui_now - clock.anchor.saturating_duration_since(at).as_secs_f64();
    let mut state = TotemState {
        multicast: multicast_lists(&actions.spells, &spells, slots.as_deref()),
        ..Default::default()
    };
    for (view, slot) in state.slots.iter_mut().zip(totems.0.iter()) {
        *view = slot.map(|t| {
            let d = spells.catalog.get(t.spell_id);
            TotemView {
                name: d.map(|d| d.name.clone()).unwrap_or_default(),
                icon: d.and_then(|d| d.icon.clone()).unwrap_or_default(),
                start: get_time(t.at),
                duration: f64::from(t.duration_ms) / 1000.0,
            }
        });
    }
    let pushed = memory.get(&script);
    if pushed.as_ref() != Some(&state) {
        *pushed = Some(state.clone());
        script.set_totems(state);
    }
    fire_updates(&mut script, changed);
    let (answered, fresh) = answered.get_reset(&script);
    fire_rebuilds(&mut script, answered, rebuilds.map_or(0, |r| r.0), fresh);
}

/// One `UPDATE_MULTI_CAST_ACTIONBAR` for a frame whose learns and unlearns called the rebuild:
/// `0x5abaaa` defers it (`0x615020`), so they coalesce. A fresh VM is owed none.
fn fire_rebuilds(script: &mut UiScript, answered: &mut u32, rebuilds: u32, fresh: bool) {
    if !fresh && *answered != rebuilds {
        script.fire_event("UPDATE_MULTI_CAST_ACTIONBAR", vec![]);
    }
    *answered = rebuilds;
}

/// `PLAYER_TOTEM_UPDATE` per changed slot, 1-based as `GetTotemInfo` reads it (`0x74015d`).
fn fire_updates(script: &mut UiScript, changed: u8) {
    for slot in (0..4).filter(|i| changed & 1 << i != 0) {
        script.fire_event("PLAYER_TOTEM_UPDATE", vec![ScriptValue::Int(slot + 1)]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_slot_fills_from_the_packet_and_empties_on_expiry_or_despawn() {
        let mut totems = NativeTotems::default();
        totems.created(1, 0x77, 60_000, 8071);
        totems.created(9, 0x78, 60_000, 8071);
        assert_eq!(
            totems.0[1].map(|t| (t.guid, t.spell_id)),
            Some((0x77, 8071))
        );
        let mut index = GuidIndex::default();
        // Not yet streamed: kept, and no edge.
        assert_eq!(totems.expire(Instant::now(), &index), 0);
        assert!(totems.0[1].is_some());
        // Streamed (an edge once), then gone: cleared, an edge.
        index.0.insert(0x77, Entity::PLACEHOLDER);
        assert_eq!(totems.expire(Instant::now(), &index), 0b10);
        assert!(totems.0[1].is_some_and(|t| t.seen));
        assert_eq!(totems.expire(Instant::now(), &index), 0);
        index.0.remove(&0x77);
        assert_eq!(totems.expire(Instant::now(), &index), 0b10);
        assert!(totems.0[1].is_none());
        // Expiry, and a zero guid.
        totems.created(0, 0x79, 1, 3599);
        let later = Instant::now() + Duration::from_millis(5);
        assert_eq!(totems.expire(later, &index), 0b1);
        assert!(totems.0[0].is_none());
        totems.created(2, 0x7a, 0, 5394);
        totems.created(2, 0, 0, 0);
        assert!(totems.0[2].is_none());
        // The edges fire 1-based, as `GetTotemInfo` takes the slot.
        let mut script = UiScript::new().unwrap();
        script
            .run(
                "SEEN = '' local f = CreateFrame('Frame') f:RegisterEvent('PLAYER_TOTEM_UPDATE') \
                  f:SetScript('OnEvent', function(_, _, s) SEEN = SEEN .. s end)",
            )
            .unwrap();
        fire_updates(&mut script, 0b1010);
        assert_eq!(script.eval::<String>("return SEEN").unwrap(), "24");
        // A frame's rebuilds answer once; a fresh VM's first look and an unmoved count, none.
        script
            .run(
                "N = 0 local g = CreateFrame('Frame') g:RegisterEvent('UPDATE_MULTI_CAST_ACTIONBAR') \
                  g:SetScript('OnEvent', function() N = N + 1 end)",
            )
            .unwrap();
        let mut answered = 0;
        for (rebuilds, fresh, total) in [(2, true, 0), (4, false, 1), (4, false, 1), (5, false, 2)]
        {
            fire_rebuilds(&mut script, &mut answered, rebuilds, fresh);
            assert_eq!(script.eval::<f64>("return N").unwrap(), f64::from(total));
        }
    }
}
