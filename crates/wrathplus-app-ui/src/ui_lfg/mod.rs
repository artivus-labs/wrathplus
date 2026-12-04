//! Sole native dungeon finder capture owner. Packets stay ordered and lossless; the L1 lock and
//! preview receipts are reduced by [`l1`], the queue, role check, proposal, boot and status ones by
//! [`l2`] (in the same drain); the other families stay queued for their owners.
pub(crate) mod auth;
pub(crate) mod catalog;
mod l1;
mod l2;

use crate::net::NetHandlerApp;
use bevy::prelude::*;
use std::collections::VecDeque;
use wrathplus_protocol::{wrath_lfg::Packet, SessionEvent, SessionEventKind};

#[derive(Resource, Default)]
pub(crate) struct NativeLfgPackets(pub(crate) VecDeque<Packet>);

/// `SMSG_PARTY_COMMAND_RESULT` with result 27 (`ERR_VOTE_KICK_REASON_NEEDED`, AzerothCore's answer
/// to a dungeon-group kick with no reason): 12340's jump table `0x6cc288` sends it, whatever the
/// operation, to `0x6cc266`, which fires `VOTE_KICK_REASON_NEEDED(name)` and prints nothing.
#[derive(Resource, Default)]
pub(crate) struct VoteKickAsks(Vec<String>);

pub struct UiLfgPlugin;
impl Plugin for UiLfgPlugin {
    fn build(&self, app: &mut App) {
        auth::register(app);
        // The request gates read the OS boot-relative clock, as the reference's `GetTickCount`.
        wrathplus_ui::script::set_wrath_lfg_request_clock(std::sync::Arc::new(l1::boot_clock_ms));
        l1::register(app);
        app.init_resource::<NativeLfgPackets>()
            .init_resource::<VoteKickAsks>()
            .net_handler(SessionEventKind::WrathLfg, receive)
            .net_handler(SessionEventKind::WrathGroup, ask_kick_reason)
            .net_handler(SessionEventKind::Disconnected, clear)
            .add_systems(
                Startup,
                catalog::load.after(wrathplus_assets::AssetSet::Open),
            )
            .add_systems(
                Update,
                (
                    catalog::feed.in_set(crate::app_core::schedule::UiFeed),
                    // After the catalog, and after `feed_item_stats` (`UnitFeed`), so an answered
                    // template is in the VM before its callback event; not before the in-game UI
                    // exists, so receipts wait in the queue instead of firing into the boot VM.
                    l1::feed
                        .in_set(crate::app_core::schedule::UiFeed)
                        .after(catalog::feed)
                        .after(crate::app_core::schedule::UnitFeed)
                        .run_if(crate::app_core::ui_state::ingame_ui_up),
                    feed_vote_kick
                        .in_set(crate::app_core::schedule::UiFeed)
                        .run_if(crate::app_core::ui_state::ingame_ui_up),
                ),
            );
    }
}
fn receive(In(event): In<SessionEvent>, mut packets: ResMut<NativeLfgPackets>) {
    if let SessionEvent::WrathLfg { packet } = event {
        packets.0.push_back(packet);
    }
}
fn clear(
    In(_): In<SessionEvent>,
    mut packets: ResMut<NativeLfgPackets>,
    mut asks: ResMut<VoteKickAsks>,
) {
    packets.0.clear();
    asks.0.clear();
}
fn ask_kick_reason(In(event): In<SessionEvent>, mut asks: ResMut<VoteKickAsks>) {
    use wrathplus_protocol::wrath_group::{raid::Packet as Raid, Packet as Group};
    if let SessionEvent::WrathGroup { packet } = event {
        if let Group::Raid(Raid::CommandResult {
            member, result: 27, ..
        }) = *packet
        {
            asks.0.push(member);
        }
    }
}
fn feed_vote_kick(
    script: Option<NonSendMut<wrathplus_ui::script::UiScript>>,
    mut asks: ResMut<VoteKickAsks>,
) {
    let Some(mut script) = script else {
        return;
    };
    for name in asks.0.drain(..) {
        script.fire_event(
            "VOTE_KICK_REASON_NEEDED",
            vec![wrathplus_ui::script::ScriptValue::Str(name)],
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrathplus_protocol::wrath_lfg::{DungeonLock, PlayerInfo, RandomDungeonReward};

    #[test]
    fn queue_capture_keeps_signed_waits_and_absent_versus_empty_join_blocks() {
        use wrathplus_protocol::wrath_lfg::queue;
        let packets = vec![
            Packet::Queue(queue::Packet::JoinResult {
                result: 6,
                state: 7,
                locks: None,
            }),
            Packet::Queue(queue::Packet::JoinResult {
                result: 6,
                state: 7,
                locks: Some(vec![]),
            }),
            Packet::Queue(queue::Packet::QueueStatus {
                dungeon: 0xfe000007,
                average_wait: -1,
                wait: i32::MIN,
                tank_wait: i32::MAX,
                healer_wait: -7,
                dps_wait: 0,
                tanks: 255,
                healers: 2,
                dps: 3,
                queued_time: u32::MAX,
            }),
        ];
        let mut app = App::new();
        app.add_plugins(UiLfgPlugin);
        crate::net::handlers::dispatch(
            app.world_mut(),
            packets
                .iter()
                .cloned()
                .map(|packet| SessionEvent::WrathLfg { packet })
                .collect(),
        );
        assert_eq!(
            app.world()
                .resource::<NativeLfgPackets>()
                .0
                .iter()
                .cloned()
                .collect::<Vec<_>>(),
            packets
        );
    }

    #[test]
    fn sole_capture_preserves_order_raw_values_duplicates_empties_and_disconnect_scope() {
        let mut app = App::new();
        app.add_plugins(UiLfgPlugin);
        let raw = Packet::PlayerInfo(PlayerInfo {
            rewards: vec![RandomDungeonReward {
                entry: 0xfe00_0007,
                done: 0x83,
                money: 1,
                xp: 2,
                reserved: [u32::MAX, 4],
                items: vec![],
            }],
            locks: vec![DungeonLock {
                entry: 0xfa00_0009,
                reason: u32::MAX,
            }],
        });
        let packets = vec![
            raw.clone(),
            Packet::PartyInfo(vec![]),
            raw,
            Packet::PlayerInfo(PlayerInfo {
                rewards: vec![],
                locks: vec![],
            }),
        ];
        crate::net::handlers::dispatch(
            app.world_mut(),
            packets
                .iter()
                .cloned()
                .map(|packet| SessionEvent::WrathLfg { packet })
                .collect(),
        );
        assert_eq!(
            app.world()
                .resource::<NativeLfgPackets>()
                .0
                .iter()
                .cloned()
                .collect::<Vec<_>>(),
            packets
        );
        crate::net::handlers::dispatch(
            app.world_mut(),
            vec![SessionEvent::Disconnected {
                reason: "test".into(),
                end: wrathplus_protocol::SessionEnd::Lost,
            }],
        );
        assert!(app.world().resource::<NativeLfgPackets>().0.is_empty());
        crate::net::handlers::dispatch(
            app.world_mut(),
            vec![SessionEvent::WrathLfg {
                packet: packets[1].clone(),
            }],
        );
        assert_eq!(
            app.world().resource::<NativeLfgPackets>().0.front(),
            Some(&packets[1])
        );
    }

    /// Result 27 fires the target's name once under any operation; another result, or a frame
    /// with nothing owed, fires nothing.
    #[test]
    fn a_kick_with_no_reason_fires_vote_kick_reason_needed_once() {
        use bevy::ecs::system::RunSystemOnce;
        use wrathplus_protocol::wrath_group::{raid::Packet as Raid, Packet as Group};
        use wrathplus_ui::script::UiScript;
        let mut app = App::new();
        app.add_plugins(UiLfgPlugin);
        let script = UiScript::new().unwrap();
        script
            .run(
                "seen = {} local f = CreateFrame('Frame') f:RegisterEvent('VOTE_KICK_REASON_NEEDED') \
                 f:SetScript('OnEvent', function(_, e, a, b) seen[#seen+1] = a .. ':' .. tostring(b) end)",
            )
            .unwrap();
        app.insert_non_send_resource(script);
        let result = |operation, result| SessionEvent::WrathGroup {
            packet: Box::new(Group::Raid(Raid::CommandResult {
                operation,
                member: "Mate".into(),
                result,
                value: 0,
            })),
        };
        let mut frame = |events| {
            crate::net::handlers::dispatch(app.world_mut(), events);
            app.world_mut().run_system_once(feed_vote_kick).unwrap();
            app.world()
                .non_send_resource::<UiScript>()
                .eval::<String>("local out = table.concat(seen, ' ') seen = {} return out")
                .unwrap()
        };
        assert_eq!(frame(vec![result(1, 27)]), "Mate:nil");
        assert_eq!(frame(vec![]), "");
        assert_eq!(frame(vec![result(1, 24)]), "", "another refusal");
        assert_eq!(frame(vec![result(0, 27)]), "Mate:nil", "any operation");
    }
}

#[cfg(test)]
mod transport_tests;
