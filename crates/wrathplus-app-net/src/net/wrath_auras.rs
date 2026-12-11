//! Native packet aura snapshots and per-slot arrival clocks, independent of descriptors.
use std::collections::HashMap;

use bevy::prelude::*;
use wrathplus_protocol::wrath_auras::NativeAura;
use wrathplus_protocol::{SessionEvent, SessionEventKind};

use super::NetHandlerApp;

#[derive(Clone, Debug, PartialEq)]
pub struct StampedAura {
    pub aura: NativeAura,
    pub received_at: f64,
}

#[derive(Resource, Default)]
pub struct PacketAuras {
    pub by_guid: HashMap<u64, Vec<StampedAura>>,
    /// Each snapshot's object life, new whenever a guid's snapshot starts again after its object
    /// went (create, destroy, out of range), as a new unit object starts with empty aura lists.
    pub life: HashMap<u64, u64>,
    lives: u64,
}

/// Replace `guid`'s snapshot with helpful `(slot, spell)` auras, as `SMSG_AURA_UPDATE_ALL` does.
#[cfg(any(test, feature = "test-support"))]
pub fn set_for_test(world: &mut World, guid: u64, auras: &[(u8, u32)]) {
    let helpful: Vec<_> = auras
        .iter()
        .map(|&(slot, spell)| (slot, spell, true))
        .collect();
    set_signed_for_test(world, guid, &helpful);
}

/// [`set_for_test`] with each aura's polarity: `AFLAG_POSITIVE` (`0x10`) or `AFLAG_NEGATIVE`
/// (`0x80`), beside effect 0's bit, which a live aura on the wire always carries.
#[cfg(any(test, feature = "test-support"))]
pub fn set_signed_for_test(world: &mut World, guid: u64, auras: &[(u8, u32, bool)]) {
    let snapshot = auras
        .iter()
        .map(|&(slot, spell_id, helpful)| StampedAura {
            aura: NativeAura {
                slot,
                spell_id,
                flags: if helpful { 0x11 } else { 0x81 },
                level: 80,
                stacks: 1,
                caster_guid: None,
                max_duration_ms: None,
                remaining_ms: None,
            },
            received_at: 0.0,
        })
        .collect();
    world.init_resource::<PacketAuras>();
    world
        .resource_mut::<PacketAuras>()
        .by_guid
        .insert(guid, snapshot);
}

pub(super) fn register(app: &mut App) {
    use SessionEventKind as K;
    app.init_resource::<PacketAuras>()
        .net_handler(K::UnitAuras, on_auras)
        .net_handler(K::Connected, on_auras)
        .net_handler(K::Disconnected, on_auras)
        .net_handler(K::ObjectCreate, on_auras)
        .net_handler(K::ObjectsRemoved, on_auras)
        .net_handler(K::ObjectDestroyed, on_auras);
}

fn on_auras(In(event): In<SessionEvent>, mut state: ResMut<PacketAuras>, time: Res<Time<Real>>) {
    match event {
        SessionEvent::UnitAuras { .. }
        | SessionEvent::Connected { .. }
        | SessionEvent::Disconnected { .. }
        | SessionEvent::ObjectCreate { .. }
        | SessionEvent::ObjectsRemoved(_)
        | SessionEvent::ObjectDestroyed(_) => state.apply(event, time.elapsed_secs_f64()),
        _ => {}
    }
}

impl PacketAuras {
    fn apply(&mut self, event: SessionEvent, now: f64) {
        match event {
            SessionEvent::UnitAuras {
                guid,
                auras,
                updated_slots,
                ..
            } => {
                if !self.by_guid.contains_key(&guid) {
                    self.lives += 1;
                    self.life.insert(guid, self.lives);
                }
                let old = self.by_guid.entry(guid).or_default();
                let next = auras
                    .into_iter()
                    .map(|aura| {
                        let received_at = if updated_slots.contains(&aura.slot) {
                            now
                        } else {
                            old.iter()
                                .find(|s| s.aura == aura)
                                .map_or(now, |s| s.received_at)
                        };
                        StampedAura { aura, received_at }
                    })
                    .collect();
                *old = next;
            }
            SessionEvent::Connected { .. } | SessionEvent::Disconnected { .. } => {
                self.by_guid.clear();
                self.life.clear();
            }
            SessionEvent::ObjectCreate { guid, .. } | SessionEvent::ObjectDestroyed(guid) => {
                self.by_guid.remove(&guid);
                self.life.remove(&guid);
            }
            SessionEvent::ObjectsRemoved(guids) => {
                for guid in guids {
                    self.by_guid.remove(&guid);
                    self.life.remove(&guid);
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn aura(slot: u8) -> NativeAura {
        NativeAura {
            slot,
            spell_id: 123,
            flags: 0x10,
            level: 80,
            stacks: 2,
            caster_guid: Some(9),
            max_duration_ms: Some(30000),
            remaining_ms: Some(29000),
        }
    }
    #[test]
    fn snapshot_replacement_stamps_only_updated_slots_and_retains_authoritative_empty() {
        let mut state = PacketAuras::default();
        state.apply(
            SessionEvent::UnitAuras {
                guid: 7,
                auras: vec![aura(2)],
                updated_slots: vec![2],
                full: false,
            },
            1.0,
        );
        state.apply(
            SessionEvent::UnitAuras {
                guid: 7,
                auras: vec![aura(2), aura(5)],
                updated_slots: vec![5],
                full: false,
            },
            4.0,
        );
        assert_eq!(state.by_guid[&7][0].received_at, 1.0);
        assert_eq!(state.by_guid[&7][1].received_at, 4.0);
        state.apply(
            SessionEvent::UnitAuras {
                guid: 7,
                auras: vec![aura(2)],
                updated_slots: vec![2],
                full: false,
            },
            5.0,
        );
        assert_eq!(state.by_guid[&7][0].received_at, 5.0);
        state.apply(
            SessionEvent::UnitAuras {
                guid: 7,
                auras: vec![],
                updated_slots: vec![],
                full: false,
            },
            6.0,
        );
        assert!(state.by_guid[&7].is_empty());
        state.apply(SessionEvent::ObjectsRemoved(vec![7]), 7.0);
        assert!(!state.by_guid.contains_key(&7));
        state.apply(
            SessionEvent::UnitAuras {
                guid: 8,
                auras: vec![aura(0)],
                updated_slots: vec![0],
                full: false,
            },
            8.0,
        );
        let life = state.life[&8];
        state.apply(SessionEvent::ObjectDestroyed(8), 9.0);
        assert!(state.by_guid.is_empty());
        state.apply(
            SessionEvent::UnitAuras {
                guid: 8,
                auras: vec![aura(0)],
                updated_slots: vec![0],
                full: false,
            },
            10.0,
        );
        assert_ne!(state.life[&8], life, "a recreated object is a new life");
    }
}
