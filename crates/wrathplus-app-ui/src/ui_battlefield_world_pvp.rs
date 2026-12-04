//! [`WorldPvp`]'s writers: the battlefield-manager handlers (`0x54b610`, `0x5498c0`, `0x54b680`,
//! `0x54b750`, `0x5499c0`, `0x54b7a0`) and the queue they share (`0x549500`).

use wrathplus_protocol::wrath_battleground::Packet;
use wrathplus_ui::script::ScriptValue;

use super::WorldPvp;

impl WorldPvp {
    /// `0x549500`: a different battle only takes over an idle queue.
    fn set(&mut self, battle_id: u32, status: u32, zone: u32, deadline: u32) {
        if self.battle_id != battle_id && self.zone != 0 && self.status != 0 {
            return;
        }
        if zone != 0 {
            self.zone = zone;
        }
        if deadline != 0 {
            self.deadline = deadline;
        }
        self.battle_id = battle_id;
        self.status = status;
    }

    /// The idle reset `0x5498c0` and `0x5499c0` share.
    fn idle(&mut self, battle_id: u32) {
        if self.battle_id == battle_id || self.zone == 0 || self.status == 0 {
            self.battle_id = battle_id;
            self.status = 0;
        }
    }

    pub(super) fn apply(&mut self, packet: &Packet, in_zone: impl Fn(u32) -> bool) {
        let int = |v: u32| ScriptValue::Int(i64::from(v));
        let b = ScriptValue::Bool;
        match *packet {
            Packet::BfEntryInvite {
                battle_id,
                zone,
                deadline,
            } => {
                self.set(battle_id, 2, zone, deadline);
                self.events
                    .push(("BATTLEFIELD_MGR_ENTRY_INVITE", vec![int(battle_id)]));
            }
            Packet::BfEntered {
                battle_id,
                raw_bytes,
                clear_afk,
            } => {
                self.cleared_afk |= clear_afk != 0;
                self.idle(battle_id);
                self.events.push((
                    "BATTLEFIELD_MGR_ENTERED",
                    vec![int(battle_id), b(raw_bytes[0] != 0), b(raw_bytes[1] != 0)],
                ));
            }
            Packet::BfQueueResponse {
                battle_id,
                zone,
                accepted,
                logging_in,
                warmup,
            } => {
                self.set(battle_id, u32::from(accepted != 0), zone, 0);
                self.events.push((
                    "BATTLEFIELD_MGR_QUEUE_REQUEST_RESPONSE",
                    vec![
                        int(battle_id),
                        b(accepted != 0),
                        b(warmup == 1),
                        b(in_zone(zone)),
                        b(logging_in != 0),
                    ],
                ));
            }
            Packet::BfEjected {
                battle_id,
                reason,
                battle_status,
                relocated,
            } => {
                if matches!(reason, 1 | 2 | 4 | 5 | 7..=11) {
                    self.idle(battle_id);
                }
                self.events.push((
                    "BATTLEFIELD_MGR_EJECTED",
                    vec![
                        int(battle_id),
                        b(reason == 8),
                        b(relocated != 0),
                        b(battle_status == 2),
                        b(reason == 10),
                    ],
                ));
            }
            Packet::BfQueueInvite {
                battle_id,
                raw_warmup,
            } => self.events.push((
                "BATTLEFIELD_MGR_QUEUE_INVITE",
                vec![int(battle_id), b(raw_warmup == 1)],
            )),
            // `0x54b750`: no state, only the event, `"%d%b"` with the byte read as `!= 0`.
            Packet::BfEjectPending { battle_id, remote } => self.events.push((
                "BATTLEFIELD_MGR_EJECT_PENDING",
                vec![int(battle_id), b(remote != 0)],
            )),
            _ => {}
        }
    }
}
