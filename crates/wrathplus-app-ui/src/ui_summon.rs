//! Being summoned: `SMSG_SUMMON_REQUEST` (handler `0x5e6140`) latches the question and fires
//! `CONFIRM_SUMMON` with no arguments; Accept sends `CMSG_SUMMON_RESPONSE` with the summoner's
//! guid. Declining sends nothing: 1.12 has no `CancelSummon`, and the server's two-minute expiry
//! refuses.
//!
//! - The latch (`0x4963a0`) writes four globals, the guid's two halves, the zone and an absolute
//!   deadline, then a bare `SignalEvent(516)`.
//! - A dead or ghost player is refused before the latch (`0x5e6194`), so a live question is
//!   untouched. The test is `0x605f30`: health <= 0, or a player with the `PLAYER_FLAGS` ghost bit
//!   (a ghost's health is 1). With no player object, it latches.
//! - `GetSummonConfirmSummoner()` (`0x48b6a0`) answers `""` on a cache miss and queries the name
//!   (`0x55f1fa`); the popup re-reads it every frame (`StaticPopup.lua:1746`) until it lands.
//! - `ConfirmSummon()` (`0x48b770`) checks no deadline, so two Accepts are two packets; vmangos
//!   ignores the guid and checks its own `m_summon_expire`.
//! - `CANCEL_SUMMON` (no arguments) fires from four handlers ([`net::on_cancel`]) that leave the
//!   latch as it is; stock `UIParent.lua` hides the popup on it.
//!
//! Deviation: the latch is dropped at session end and an Accept with nothing latched sends
//! nothing, so no stale or zero guid reaches the server. The reference never clears the guid or
//! zone, only the deadline (`0x49014a`), so its `ConfirmSummon()` sends whatever is left.

use bevy::prelude::*;
use wrathplus_ui::script::{SummonConfirmUiState, UiScript};

use crate::app_core::schedule::UiFeed;
use crate::app_core::schedule::UiInput;
use crate::area::AreaTableRes;
use crate::names::NameCache;
use crate::net::{ClientCommand, NetCommands};

/// The latched question, the reference's four globals: written by [`net::request`], read by
/// [`feed_summon`] and [`drain_summon`].
#[derive(Resource, Default)]
pub(crate) struct SummonState {
    /// `[0xb4e358]`/`[0xb4e35c]`, echoed by Accept; 0 when nothing has asked this session.
    summoner: u64,
    /// `[0xb4e354]`: the summoner's `AreaTable` id, not ours and not a map id.
    zone: u32,
    /// `[0xb4e350]`, an absolute ms stamp there; here `Time<Real>` seconds, as the server's window
    /// runs in real time. `None` is the zeroed deadline.
    expires_at: Option<f64>,
    /// Packet-order notifications, with each question's getter snapshot at that packet.
    events: Vec<SummonEvent>,
}

enum SummonEvent {
    Confirm {
        summoner: u64,
        zone: u32,
        expires_at: Option<f64>,
    },
    Cancel {
        summoner: u64,
        zone: u32,
        expires_at: Option<f64>,
    },
}

impl SummonState {
    /// The latch, `0x4963a0`.
    fn latch(&mut self, summoner: u64, zone: u32, delay_ms: u32, now: f64) {
        self.summoner = summoner;
        self.zone = zone;
        self.expires_at = Some(now + f64::from(delay_ms) / 1000.0);
        self.events.push(SummonEvent::Confirm {
            summoner,
            zone,
            expires_at: self.expires_at,
        });
    }

    pub(crate) fn pending(&self) -> Option<u64> {
        (self.summoner != 0).then_some(self.summoner)
    }

    /// Build 12340's `CancelSummon()` (`0x51b110`): the question is answered, so the latch goes.
    pub(crate) fn cancel(&mut self) {
        *self = Self::default();
    }

    /// `0x4963e0`: ms left, clamped at zero; the binding (`0x48b660`) truncates to seconds.
    fn time_left_ms(&self, now: f64) -> u32 {
        self.expires_at.map_or(0.0, |at| {
            ((at - now).max(0.0) * 1000.0).min(f64::from(u32::MAX))
        }) as u32
    }
}

/// Replay per-packet notifications in wire order, publishing each question before its callback,
/// then refresh the current latch's countdown and resolved name.
fn feed_summon(
    script: Option<NonSendMut<UiScript>>,
    mut summon: ResMut<SummonState>,
    names: Res<NameCache>,
    commands: Res<NetCommands>,
    areas: Option<Res<AreaTableRes>>,
    // Real: the deadline was stamped on this clock.
    time: Res<Time<Real>>,
) {
    let Some(mut script) = script else {
        return;
    };
    let events = std::mem::take(&mut summon.events);
    let mut remaining_questions = events
        .iter()
        .filter(|e| matches!(e, SummonEvent::Confirm { .. }))
        .count();
    for event in events {
        match event {
            SummonEvent::Confirm {
                summoner,
                zone,
                expires_at,
            } => {
                remaining_questions -= 1;
                let question = SummonState {
                    summoner,
                    zone,
                    expires_at,
                    ..Default::default()
                };
                feed_question(
                    &mut script,
                    &question,
                    &names,
                    &commands,
                    areas.as_deref(),
                    &time,
                );
                if wrathplus_assets::trace::enabled_for("summon") {
                    wrathplus_assets::trace::line(
                        "summon",
                        &format!("fire CONFIRM_SUMMON summoner={summoner:#x} zone={zone}"),
                    );
                }
                script.fire_event("CONFIRM_SUMMON", Vec::new());
                if answer_question(&mut script, &commands, question.pending())
                    && remaining_questions == 0
                {
                    summon.cancel();
                }
            }
            SummonEvent::Cancel {
                summoner,
                zone,
                expires_at,
            } => {
                let question = SummonState {
                    summoner,
                    zone,
                    expires_at,
                    ..Default::default()
                };
                feed_question(
                    &mut script,
                    &question,
                    &names,
                    &commands,
                    areas.as_deref(),
                    &time,
                );
                script.fire_event("CANCEL_SUMMON", Vec::new());
                if answer_question(&mut script, &commands, question.pending())
                    && remaining_questions == 0
                {
                    summon.cancel();
                }
            }
        }
    }
    feed_question(
        &mut script,
        &summon,
        &names,
        &commands,
        areas.as_deref(),
        &time,
    );
}

/// Synchronous callback answers belong to this packet's question, not the drain's final latch.
fn answer_question(script: &mut UiScript, commands: &NetCommands, summoner: Option<u64>) -> bool {
    let confirms = script.take_summon_confirms();
    let cancels = script.take_summon_cancels();
    if let Some(summoner) = summoner {
        for _ in 0..confirms {
            let _ = commands.0.send(ClientCommand::SummonResponse { summoner });
        }
        for _ in 0..cancels {
            let _ = commands.0.send(ClientCommand::NativeDeath(
                wrathplus_protocol::wrath_death::Command::SummonResponse {
                    summoner,
                    agree: false,
                },
            ));
        }
    }
    cancels > 0
}

fn feed_question(
    script: &mut UiScript,
    summon: &SummonState,
    names: &NameCache,
    commands: &NetCommands,
    areas: Option<&AreaTableRes>,
    time: &Time<Real>,
) {
    // A miss asks and reports `""` this frame; a zero guid names nobody and is never asked about.
    let summoner_name = match summon.pending() {
        Some(guid) => names
            .resolve(guid, commands)
            .unwrap_or_default()
            .to_string(),
        None => String::new(),
    };
    script.set_summon_confirm(SummonConfirmUiState {
        summoner: summoner_name,
        area: area_name(summon.zone, areas),
        time_left_ms: summon.time_left_ms(time.elapsed_secs_f64()),
    });
}

/// `GetSummonConfirmAreaName()` (`0x48b720`): the summoner's bare `AreaTable.dbc` row name or
/// `""`, with no parent walk and no GlobalString tail, unlike [`crate::ui_binder`]'s chain.
fn area_name(zone: u32, areas: Option<&AreaTableRes>) -> String {
    areas
        .and_then(|a| a.0.name(zone))
        .unwrap_or_default()
        .to_string()
}

/// Turn each Accept into `CMSG_SUMMON_RESPONSE`, gated on a latched summoner, never the deadline;
/// then build 12340's StaticPopup host ([`crate::ui_static_popup`]), whose `CancelSummon` answers
/// this latch.
fn drain_summon(
    script: Option<NonSendMut<UiScript>>,
    mut summon: ResMut<SummonState>,
    commands: Res<NetCommands>,
    popups: crate::ui_static_popup::PopupInputs,
) {
    let Some(mut script) = script else {
        return;
    };
    let confirms = script.take_summon_confirms();
    if confirms > 0 {
        match summon.pending() {
            None => {
                debug!("ui_summon: ConfirmSummon() with nothing latched — nothing to answer with")
            }
            Some(summoner) => {
                if wrathplus_assets::trace::enabled_for("summon") {
                    wrathplus_assets::trace::line(
                        "summon",
                        &format!("SEND CMSG_SUMMON_RESPONSE summoner={summoner:#x} n={confirms}"),
                    );
                }
                for _ in 0..confirms {
                    let _ = commands.0.send(ClientCommand::SummonResponse { summoner });
                }
            }
        }
    }
    crate::ui_static_popup::drive(&mut script, &commands, &mut summon, popups);
}

/// The latch dies with the session (the module's deviation), on `DisconnectedMessage`, which a
/// socket death, a kick and `/logout` all reach. A `/reload` keeps it, as the reference's does.
fn end_session_summon(
    mut msgs: MessageReader<crate::app_core::session::DisconnectedMessage>,
    mut summon: ResMut<SummonState>,
) {
    if msgs.read().next().is_some() {
        *summon = SummonState::default();
    }
}

/// The summon's packet handler.
pub(crate) mod net {
    use bevy::prelude::*;

    use super::SummonState;
    use wrathplus_protocol::{SessionEvent, SessionEventKind};

    use crate::app_core::session::ObjectStore;
    use crate::app_core::session::SelfGuid;
    use crate::net::GuidIndex;
    use crate::net::NetHandlerApp;

    pub(super) fn register(app: &mut App) {
        app.net_handler(SessionEventKind::SummonRequest, on_request)
            .net_handler(SessionEventKind::SummonCancel, on_cancel)
            .net_handler(SessionEventKind::WrathGroup, on_cancel)
            .net_handler(SessionEventKind::GroupDestroyed, on_cancel);
    }

    /// The four handlers that fire `CANCEL_SUMMON` and leave the latch alone: `SMSG_SUMMON_CANCEL`
    /// (`0x6cbcf0`), `SMSG_GROUP_UNINVITE` (`0x6cbe10`), `SMSG_GROUP_DESTROYED` (`0x6cbe40`) and
    /// `SMSG_PARTY_COMMAND_RESULT` for our own leave, operation 2 with result 0 (`0x6cbf27`).
    pub(super) fn on_cancel(In(ev): In<SessionEvent>, mut summon: ResMut<SummonState>) {
        use wrathplus_protocol::types::{party_operation::LEAVE, party_result::OK};
        use wrathplus_protocol::wrath_group::{raid::Packet as Raid, Packet};
        let fires = match ev {
            SessionEvent::SummonCancel | SessionEvent::GroupDestroyed => true,
            SessionEvent::WrathGroup { packet } => matches!(
                *packet,
                Packet::Uninvite
                    | Packet::Raid(Raid::CommandResult {
                        operation: LEAVE,
                        result: OK,
                        ..
                    })
            ),
            _ => false,
        };
        if fires {
            let event = super::SummonEvent::Cancel {
                summoner: summon.summoner,
                zone: summon.zone,
                expires_at: summon.expires_at,
            };
            summon.events.push(event);
        }
    }

    /// `0x605f30` over the self object, not `unit_reads_dead` (`0x605f90`). An unstreamed self
    /// latches (`0x5e6189`).
    fn on_request(
        In(ev): In<SessionEvent>,
        mut summon: ResMut<SummonState>,
        self_guid: Res<SelfGuid>,
        index: Res<GuidIndex>,
        stores: Query<&ObjectStore>,
        real_clock: Res<Time<Real>>,
    ) {
        if let SessionEvent::SummonRequest {
            summoner,
            zone,
            delay_ms,
        } = ev
        {
            let dead_or_ghost = self_guid
                .0
                .and_then(|g| index.0.get(&g))
                .and_then(|e| stores.get(*e).ok())
                .is_some_and(|s| s.0.is_dead_or_ghost());
            request(
                summoner,
                zone,
                delay_ms,
                dead_or_ghost,
                real_clock.elapsed_secs_f64(),
                &mut summon,
            );
        }
    }

    /// `SMSG_SUMMON_REQUEST`: latch the offer unless `dead_or_ghost` (`0x605f30`), which touches
    /// nothing, so a live question survives.
    pub(crate) fn request(
        summoner: u64,
        zone: u32,
        delay_ms: u32,
        dead_or_ghost: bool,
        now: f64,
        summon: &mut SummonState,
    ) {
        // The `summon` trace's first link, with the gate's verdict: a refusal looks like a bug.
        if wrathplus_assets::trace::enabled_for("summon") {
            wrathplus_assets::trace::line(
                "summon",
                &format!(
                    "recv SMSG_SUMMON_REQUEST summoner={summoner:#x} zone={zone} \
                     delay_ms={delay_ms} dead_or_ghost={dead_or_ghost}"
                ),
            );
        }
        if dead_or_ghost {
            debug!("ui_summon: summon request from {summoner:#x} dropped — we are dead or a ghost");
            return;
        }
        summon.latch(summoner, zone, delay_ms, now);
    }
}

/// The summon flow: the question's feed and its one answer.
pub struct UiSummonPlugin;

impl Plugin for UiSummonPlugin {
    fn build(&self, app: &mut App) {
        net::register(app);
        app.init_resource::<SummonState>().add_systems(
            Update,
            (
                // Before the feed, so the frame a session ends feeds nothing from it.
                end_session_summon.before(feed_summon),
                feed_summon.in_set(UiFeed),
                // After the social drain: the StaticPopup host reads the friend list it writes.
                drain_summon
                    .after(UiInput)
                    .after(crate::ui_social::feed::drain_social)
                    // And after our mover's control, whose falling bit it publishes.
                    .after(crate::player::PlayerControlSet)
                    // And after the targeting chain, whose vault click names the banker the
                    // guild-bank answers send to.
                    .after(crate::target::TargetUpdate)
                    // And after the item bind, whose refund and trade-window prompts it resumes.
                    .after(crate::spell::targeting::commit_item_cast_on_pick),
            ),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A decline leaves the guid latched, so only a per-packet flag sees the second summon.
    #[test]
    fn asking_twice_owes_two_dialogs() {
        let mut summon = SummonState::default();
        assert_eq!(summon.pending(), None);

        summon.latch(0x2a, 1519, 120_000, 100.0);
        assert!(!summon.events.is_empty());
        summon.events.clear(); // the feed fired the first dialog
        assert_eq!(summon.pending(), Some(0x2a), "the guid outlives the fire");

        summon.latch(0x2a, 1519, 120_000, 200.0);
        assert!(
            !summon.events.is_empty(),
            "the same summoner asking again owes a dialog"
        );
    }

    /// `0x4963e0`'s three cases: never armed, running, expired.
    #[test]
    fn the_countdown_runs_from_the_packets_delay_and_never_goes_negative() {
        let mut summon = SummonState::default();
        assert_eq!(summon.time_left_ms(0.0), 0, "a zeroed deadline reads 0");

        summon.latch(0x2a, 1519, 120_000, 100.0);
        assert_eq!(summon.time_left_ms(100.0), 120_000);
        assert_eq!(summon.time_left_ms(160.0), 60_000);
        assert_eq!(summon.time_left_ms(220.0), 0, "expired, not negative");
        assert_eq!(summon.time_left_ms(9_999.0), 0);
    }

    /// A refused request leaves a live question exactly as it was.
    #[test]
    fn a_summon_that_arrives_while_refused_latches_nothing() {
        let mut summon = SummonState::default();
        net::request(0x2a, 1519, 120_000, true, 100.0, &mut summon);
        assert_eq!(summon.pending(), None);
        assert!(summon.events.is_empty());
        assert_eq!(summon.time_left_ms(100.0), 0);

        // A live question, then a refused second request.
        net::request(0x2a, 1519, 120_000, false, 100.0, &mut summon);
        summon.events.clear();
        net::request(0x99, 1, 120_000, true, 150.0, &mut summon);
        assert_eq!(
            summon.pending(),
            Some(0x2a),
            "the live offer is undisturbed"
        );
        assert_eq!(summon.zone, 1519);
        assert!(summon.events.is_empty(), "and no second dialog is owed");
    }

    /// No parent-zone hop and no GlobalString tail, unlike [`crate::ui_binder`]'s chain.
    #[test]
    fn the_area_name_is_the_bare_row_with_no_fallback_chain() {
        let data = wrathplus_formats::wow_data_or_skip!();
        let mut chain = wrathplus_formats::open_chain(&data).expect("open chain");
        let areas = AreaTableRes(
            wrathplus_formats::load_area_table_catalog(&mut chain).expect("AreaTable.dbc"),
        );

        assert_eq!(area_name(1519, Some(&areas)), "Stormwind City");
        // 186 is Dolanaar, a sub-area of Teldrassil: the row itself answers.
        assert_eq!(area_name(186, Some(&areas)), "Dolanaar");
        assert_eq!(area_name(0xffff, Some(&areas)), "", "no row, no name");
        assert_eq!(area_name(1519, None), "", "no catalog, no name");
    }

    /// Each cancelling packet owes one argless `CANCEL_SUMMON`, latched or not, fired after the
    /// question; a frame with nothing owed fires nothing, and an invite ack is no cancel.
    #[test]
    fn the_cancelling_packets_each_fire_cancel_summon_once() {
        use bevy::ecs::system::RunSystemOnce;
        use wrathplus_protocol::wrath_group::{raid::Packet as Raid, Packet};
        use wrathplus_protocol::SessionEvent as E;
        let mut app = App::new();
        net::register(&mut app);
        let (tx, rx) = crossbeam_channel::unbounded();
        app.init_resource::<SummonState>()
            .init_resource::<NameCache>()
            .init_resource::<Time<Real>>()
            .init_resource::<crate::app_core::session::SelfGuid>()
            .init_resource::<crate::net::GuidIndex>()
            .insert_resource(NetCommands(tx));
        let script = UiScript::new().unwrap();
        script
            .run(
                "seen = {} local f = CreateFrame('Frame') f:RegisterEvent('CANCEL_SUMMON') \
                 f:RegisterEvent('CONFIRM_SUMMON') \
                 f:SetScript('OnEvent', function(_, e, a) seen[#seen+1] = e .. ':' .. tostring(a) end)",
            )
            .unwrap();
        app.insert_non_send_resource(script);
        let frame = |app: &mut App, events: Vec<E>| {
            crate::net::handlers::dispatch(app.world_mut(), events);
            app.world_mut().run_system_once(feed_summon).unwrap();
            app.world()
                .non_send_resource::<UiScript>()
                .eval::<String>("local out = table.concat(seen, ' ') seen = {} return out")
                .unwrap()
        };
        let result = |operation| E::WrathGroup {
            packet: Box::new(Packet::Raid(Raid::CommandResult {
                operation,
                member: String::new(),
                result: 0,
                value: 0,
            })),
        };
        let cancel = "CANCEL_SUMMON:nil";
        assert_eq!(frame(&mut app, vec![E::SummonCancel]), cancel);
        assert_eq!(frame(&mut app, vec![]), "", "nothing owed, nothing fired");
        assert_eq!(frame(&mut app, vec![result(2)]), cancel, "our leave's ack");
        assert_eq!(frame(&mut app, vec![result(0)]), "", "an invite ack");
        let uninvite = E::WrathGroup {
            packet: Box::new(Packet::Uninvite),
        };
        assert_eq!(frame(&mut app, vec![uninvite]), cancel);
        let asked = E::SummonRequest {
            summoner: 0x2a,
            zone: 1519,
            delay_ms: 120_000,
        };
        assert_eq!(
            frame(&mut app, vec![asked, E::GroupDestroyed]),
            "CONFIRM_SUMMON:nil CANCEL_SUMMON:nil"
        );
        assert_eq!(
            app.world().resource::<SummonState>().pending(),
            Some(0x2a),
            "the cancel leaves the latch"
        );
        assert_eq!(
            frame(
                &mut app,
                vec![
                    E::SummonCancel,
                    E::SummonRequest {
                        summoner: 0x99,
                        zone: 1,
                        delay_ms: 60_000,
                    }
                ]
            ),
            "CANCEL_SUMMON:nil CONFIRM_SUMMON:nil",
            "a new valid question must remain shown after an earlier cancel"
        );
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "local f = CreateFrame('Frame') f:RegisterEvent('CONFIRM_SUMMON') \
             f:SetScript('OnEvent', function() \
             seen[#seen+1] = tostring(GetSummonConfirmTimeLeft()) ConfirmSummon() end)",
            )
            .unwrap();
        assert_eq!(
            frame(
                &mut app,
                vec![
                    E::SummonRequest {
                        summoner: 0x11,
                        zone: 1,
                        delay_ms: 30_000,
                    },
                    E::SummonRequest {
                        summoner: 0x22,
                        zone: 2,
                        delay_ms: 90_000,
                    }
                ]
            ),
            "CONFIRM_SUMMON:nil 30 CONFIRM_SUMMON:nil 90",
            "two requests in one drain each publish their own getters"
        );
        assert_eq!(frame(&mut app, vec![]), "", "no replay next frame");
        let answers: Vec<_> = rx
            .try_iter()
            .filter_map(|c| match c {
                ClientCommand::SummonResponse { summoner } => Some(summoner),
                _ => None,
            })
            .collect();
        assert_eq!(
            answers,
            [0x11, 0x22],
            "each callback answers its own request"
        );
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "local f = CreateFrame('Frame') f:RegisterEvent('CONFIRM_SUMMON') \
             f:SetScript('OnEvent', function() \
             if GetSummonConfirmTimeLeft() == 30 then CancelSummon() end end)",
            )
            .unwrap();
        frame(
            &mut app,
            vec![
                E::SummonRequest {
                    summoner: 0x33,
                    zone: 1,
                    delay_ms: 30_000,
                },
                E::SummonRequest {
                    summoner: 0x44,
                    zone: 2,
                    delay_ms: 90_000,
                },
            ],
        );
        assert_eq!(
            app.world().resource::<SummonState>().pending(),
            Some(0x44),
            "declining the earlier callback must not clear the newer offer"
        );
        let declines: Vec<_> = rx
            .try_iter()
            .filter_map(|c| match c {
                ClientCommand::NativeDeath(
                    wrathplus_protocol::wrath_death::Command::SummonResponse {
                        summoner,
                        agree: false,
                    },
                ) => Some(summoner),
                _ => None,
            })
            .collect();
        assert_eq!(declines, [0x33]);
    }

    /// The module's deviation: an Accept with nothing latched has nothing to send.
    #[test]
    fn nothing_pending_means_nothing_to_answer_with() {
        let summon = SummonState::default();
        assert_eq!(summon.pending(), None);
    }
}
