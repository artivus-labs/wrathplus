//! Build 12340's encounter list, which the `bossN` tokens and `Boss1..4TargetFrame` read:
//! `SMSG_UPDATE_INSTANCE_ENCOUNTER_UNIT` (`0x214`, handler `0x5eddd0`) keeps up to 16 slots
//! (`[0xc24300]`: guid, priority `+8`, order `+9`) and fires `INSTANCE_ENCOUNTER_ENGAGE_UNIT`
//! (`0x295`, no arguments) after each of these, in [`EncounterUnits::apply`]:
//! - kind 0, engage (`0x5ed7b0`): a guid not listed takes the first empty slot, allocating the 16;
//!   a listed one changes nothing and fires nothing;
//! - kind 1, disengage (`0x5ed870`): a listed guid's slot empties, and the list is freed once slot 0
//!   is empty; an unlisted guid fires nothing;
//! - kind 2, priority (`0x5ed930`): a listed guid's priority; an unlisted guid fires nothing;
//! - kind 7, refresh (`0x5ede90`): always.
//!
//! Each fire follows `0x5ed750`'s sort: held slots first, then by priority, then by order, each
//! order then renumbered to its position. Kinds 3 to 6 (timers and objectives, `0x5edd90`,
//! `0x5edd10`) fire nothing; not built. Leaving the world frees the list silently (`0x528c30` →
//! `0x5edb10`), and the handler is unregistered until the next world entry.

use bevy::prelude::*;
use wrathplus_protocol::wrath_instance_control::Packet;
use wrathplus_ui::script::{UiScript, UnitState};

use crate::app_core::session::SelfPlayer;
use crate::app_core::vm_memo::VmMemo;
use crate::net::wrath_instance_control_capture::NativeInstanceControlPackets;
use crate::ui_native::wrath_arena::SnapshotInputs;

/// `0x5ed7d3`: the list's one allocation size.
const SLOTS: usize = 16;

pub fn register(app: &mut App) {
    app.init_resource::<crate::app_core::arena::BossUnits>();
    app.init_resource::<EncounterUnits>().add_systems(
        Update,
        (
            take_encounter_units.after(wrathplus_world::schedule::WorldStage::Net),
            // Before `PLAYER_ENTERING_WORLD`, on which the boss frames re-read (`TargetFrame.lua:141`).
            feed_encounter_units
                .after(take_encounter_units)
                .before(crate::ui_unit::feed_units)
                .in_set(crate::app_core::schedule::UiFeed)
                .run_if(crate::app_core::ui_state::ingame_ui_up),
        ),
    );
}

/// One slot: the unit, its priority and its place in the order.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Slot {
    guid: u64,
    priority: u8,
    order: u8,
}

/// The list, empty while unallocated, and the events its packets owe the feed.
#[derive(Resource, Default)]
pub struct EncounterUnits {
    slots: Vec<Slot>,
    fires: u32,
}

impl EncounterUnits {
    /// One packet's kind, guid and first byte (`0x5ed930`, `0x5ede90`).
    fn apply(&mut self, kind: u32, guid: u64, param: u8) {
        let at = self.slots.iter().position(|s| s.guid == guid);
        match (kind, at) {
            (0, None) => {
                if self.slots.is_empty() {
                    self.slots = vec![Slot::default(); SLOTS];
                }
                if let Some(i) = self.slots.iter().position(|s| s.guid == 0) {
                    let order = i as u8;
                    self.slots[i] = Slot {
                        guid,
                        priority: param,
                        order,
                    };
                }
            }
            (1, Some(i)) => self.slots[i] = Slot::default(),
            (2, Some(i)) => self.slots[i].priority = param,
            (7, _) => {}
            _ => return,
        }
        self.slots
            .sort_by_key(|s| (s.guid == 0, s.priority, s.order));
        for (i, s) in self.slots.iter_mut().enumerate() {
            if s.guid != 0 {
                s.order = i as u8;
            }
        }
        self.fires += 1;
        // `0x5ed905`: the disengage frees the list once its first slot is empty.
        if kind == 1 && self.slots.first().is_some_and(|s| s.guid == 0) {
            self.slots.clear();
        }
    }

    /// `bossN`'s guid, slot N-1.
    fn guids(&self) -> Vec<u64> {
        self.slots.iter().map(|s| s.guid).collect()
    }
}

/// The capture's encounter receipts, in wire order; out of the world they are dropped and the list
/// freed, as the reference holds no handler then.
fn take_encounter_units(
    packets: Option<ResMut<NativeInstanceControlPackets>>,
    mut list: ResMut<EncounterUnits>,
    mut bosses: ResMut<crate::app_core::arena::BossUnits>,
    me: Query<(), With<SelfPlayer>>,
) {
    let in_world = !me.is_empty();
    if !in_world && (!list.slots.is_empty() || list.fires != 0) {
        *list = EncounterUnits::default();
    }
    bosses.0 = list.guids();
    let Some(mut packets) = packets else { return };
    packets.0.retain(|packet| {
        let Packet::Encounter {
            kind,
            guid,
            ref parameters,
        } = *packet
        else {
            return true;
        };
        if in_world {
            let param = parameters.first().copied().unwrap_or(0);
            list.apply(kind, guid.unwrap_or(0), param);
        }
        false
    });
    bosses.0 = list.guids();
}

/// Push the slots and each held slot's snapshot as `bossN`, its `UNIT_*` edges, then the owed
/// events, so `TargetFrame_Update` reads the new list.
fn feed_encounter_units(
    script: Option<NonSendMut<UiScript>>,
    mut list: ResMut<EncounterUnits>,
    inputs: SnapshotInputs,
    mut field_edges: MessageReader<crate::net::FieldChanged>,
    mut memo: Local<VmMemo<Vec<Option<UnitState>>>>,
) {
    let Some(mut script) = script else { return };
    let pushed = memo.get(&script);
    if list.slots.is_empty() && list.fires == 0 && pushed.iter().all(Option::is_none) {
        script.set_boss_units(&[]);
        field_edges.clear();
        return;
    }
    let guids = list.guids();
    script.set_boss_units(&guids);
    let edges = crate::net::FieldEdges::collect(&mut field_edges);
    let lookup = inputs.lookup();
    let held = inputs.held(&lookup);
    pushed.resize(SLOTS, None);
    let mut transitions = Vec::new();
    for (i, pushed) in pushed.iter_mut().enumerate() {
        let guid = guids.get(i).copied().unwrap_or(0);
        let now = (guid != 0)
            .then(|| inputs.store_of(guid))
            .flatten()
            .map(|store| held.state(store, guid));
        if *pushed == now {
            continue;
        }
        let token = format!("boss{}", i + 1);
        script.set_unit(&token, now.clone());
        if let Some(cur) = &now {
            transitions.push((token, pushed.clone(), cur.clone()));
        }
        *pushed = now;
    }
    // Publish every slot before any callback can re-read another slot after a swap.
    for (token, old, cur) in transitions {
        crate::ui_unit::fire_transitions(&mut script, &token, old.as_ref(), &cur, &edges);
    }
    for _ in 0..std::mem::take(&mut list.fires) {
        script.fire_event("INSTANCE_ENCOUNTER_ENGAGE_UNIT", vec![]);
    }
}

#[cfg(test)]
#[path = "wrath_encounter_tests.rs"]
mod tests;
