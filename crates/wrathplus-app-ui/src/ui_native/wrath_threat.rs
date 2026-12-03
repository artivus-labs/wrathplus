//! The threat table's engine-free Lua snapshot and its events: the server-authoritative state the
//! wire layer keeps (`crate::net::wrath_threat`), with each member's melee or ranged pull threshold.

use std::collections::BTreeSet;

use bevy::prelude::*;
use wrathplus_ui::script::{ScriptValue, ThreatTable, UiScript};

pub(crate) use crate::net::wrath_threat::ThreatStore;

pub(crate) fn register(app: &mut App) {
    // Packet handlers run in WorldStage::Net; publish before this frame's Lua tick.
    app.init_resource::<WarningMoves>()
        .add_observer(on_cvar)
        .add_systems(
            Update,
            feed.in_set(crate::app_core::schedule::UnitFeed)
                .after(crate::app_core::schedule::AuraEvents)
                .before(WorldEntry),
        );
}

/// `threatWarning`'s accepted moves: its change callback (`0x51d990`) runs `0x519df0`.
#[derive(Resource, Default)]
struct WarningMoves(u32);

fn on_cvar(ev: On<crate::cvars::CvarChanged>, mut moves: ResMut<WarningMoves>) {
    if ev.is("threatWarning") {
        moves.0 = moves.0.wrapping_add(1);
    }
}

/// What the feed last answered: the table, the group lists and the `threatWarning` moves.
type Seen = (ThreatTable, u32, u32);

/// The unit events a table move queues (`0x6143f0`, flushed once a frame by `0x614760`, once per
/// guid and event): a unit whose status on a mob moved (`0x71c47c`, `0x7376f9`, `0x7345f9`,
/// `0x7377fd`), then a mob whose list a packet touched (`0x7419a7`, `0x73466e`, `0x737826`).
fn threat_events(was: &ThreatTable, now: &ThreatTable) -> Vec<(&'static str, u64)> {
    let (mut units, mut mobs) = (BTreeSet::new(), BTreeSet::new());
    let none = Default::default();
    for &mob in was.mobs.keys().chain(now.mobs.keys()) {
        let (a, b) = (was.mobs.get(&mob), now.mobs.get(&mob));
        if a != b {
            mobs.insert(mob);
        }
        let (a, b) = (a.unwrap_or(&none), b.unwrap_or(&none));
        let moved = |unit: &&u64| a.situation(**unit) != b.situation(**unit);
        units.extend(a.members.keys().chain(b.members.keys()).filter(moved));
    }
    let units = units
        .into_iter()
        .map(|g| ("UNIT_THREAT_SITUATION_UPDATE", g));
    units
        .chain(mobs.into_iter().map(|g| ("UNIT_THREAT_LIST_UPDATE", g)))
        .collect()
}

#[allow(clippy::too_many_arguments)] // Bevy system parameters
fn feed(
    state: Res<ThreatStore>,
    index: Res<crate::net::GuidIndex>,
    // Threat distances belong to streamed units, never off-screen portrait cameras.
    units: Query<
        (&Transform, &crate::app_core::session::ObjectStore),
        Without<crate::portrait::BoothCam>,
    >,
    script: Option<NonSendMut<UiScript>>,
    group: Option<Res<crate::app_core::group::GroupState>>,
    moves: Res<WarningMoves>,
    mut seen: Local<crate::app_core::vm_memo::VmMemo<Option<Seen>>>,
) {
    let Some(mut script) = script else { return };
    let lists = group.map_or(0, |g| g.lists_applied);
    let seen = seen.get(&script);
    // World entry owns its pair in `feed_units`; VM discovery is not world entry.
    // `0x519df0` also runs on `threatWarning` and per group list (`0x6d8db2`).
    let (mut events, mut pairs) = (Vec::new(), 0);
    if let Some((was, l, m)) = seen.as_mut() {
        // A count that ran backwards is a new session's, all of whose lists are new.
        pairs = lists.checked_sub(*l).unwrap_or(lists) + moves.0.wrapping_sub(*m);
        if *was != state.0 {
            events = threat_events(was, &state.0);
            *was = state.0.clone();
        }
        (*l, *m) = (lists, moves.0);
    } else {
        events = threat_events(&ThreatTable::default(), &state.0);
        *seen = Some((state.0.clone(), lists, moves.0));
    }
    let mut table = state.0.clone();
    for (&guid, mob) in &mut table.mobs {
        let Some((pose, store)) = index.0.get(&guid).and_then(|&e| units.get(e).ok()) else {
            continue;
        };
        for &member in mob.members.keys() {
            let Some((other_pose, other_store)) =
                index.0.get(&member).and_then(|&e| units.get(e).ok())
            else {
                continue;
            };
            // AzerothCore Unit::GetMeleeRange: both combat reaches + 4/3, floor 5 yards.
            let range =
                (store.0.unit_combat_reach() + other_store.0.unit_combat_reach() + 4.0 / 3.0)
                    .max(5.0);
            let melee = pose.translation.distance_squared(other_pose.translation) <= range * range;
            mob.thresholds
                .insert(member, if melee { 110.0 } else { 130.0 });
        }
    }
    script.set_threat(table);
    for (event, guid) in events {
        for token in script.unit_event_tokens(guid) {
            script.fire_event(event, vec![ScriptValue::Str(token)]);
        }
    }
    for _ in 0..pairs {
        script.fire_event("UNIT_THREAT_SITUATION_UPDATE", vec![]);
        script.fire_event("UNIT_THREAT_LIST_UPDATE", vec![]);
    }
}

#[cfg(test)]
pub(crate) fn feed_type() -> std::any::TypeId {
    crate::ui_unit::aura_readers::system_type(feed)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn threat_feed_publishes_packets_before_the_same_frames_lua_tick() {
        use crate::app_core::schedule::UiFeed;
        use crate::app_core::schedule::UiInput;
        use wrathplus_protocol::SessionEvent;
        use wrathplus_ui::script::UnitGuids;
        use wrathplus_world::schedule::WorldStage;

        // The packet lands on the second frame, after world entry's seed.
        #[derive(Resource, Default)]
        struct Frame(u32);
        fn packet(world: &mut World) {
            world.resource_mut::<Frame>().0 += 1;
            if world.resource::<Frame>().0 != 2 {
                return;
            }
            crate::net::handlers::dispatch(
                world,
                vec![SessionEvent::ThreatUpdate {
                    guid: 2,
                    highest: Some(1),
                    threats: vec![(1, 100)],
                }],
            );
        }
        fn tick(script: NonSend<UiScript>, frame: Res<Frame>) {
            if frame.0 != 2 {
                return;
            }
            assert_eq!(
                script
                    .eval::<u8>("return UnitThreatSituation('player','target')")
                    .unwrap(),
                3
            );
        }
        let script = UiScript::new().unwrap();
        script
            .run(
                r#"LOG = {}
                   local f = CreateFrame("Frame")
                   f:RegisterEvent("UNIT_THREAT_SITUATION_UPDATE")
                   f:RegisterEvent("UNIT_THREAT_LIST_UPDATE")
                   f:SetScript("OnEvent", function(_, e, unit)
                       LOG[#LOG + 1] = e:sub(13, 16) .. ":" .. tostring(unit)
                   end)"#,
            )
            .unwrap();
        let mut app = App::new();
        app.insert_non_send_resource(script)
            .init_resource::<crate::net::GuidIndex>()
            .init_resource::<crate::app_core::group::GroupState>()
            .init_resource::<Frame>()
            .configure_sets(Update, (WorldStage::Net, UiFeed, UiInput).chain())
            .configure_sets(Update, crate::app_core::schedule::UnitFeed.in_set(UiFeed));
        crate::net::wrath_threat::register(&mut app);
        register(&mut app);
        // Publish tokens in the authoritative phase, on the packet frame, not fixture setup.
        fn tokens(mut script: NonSendMut<UiScript>, frame: Res<Frame>) {
            if frame.0 == 2 {
                script.set_unit_guids(&UnitGuids {
                    player: 1,
                    target: 2,
                    ..Default::default()
                });
            }
        }
        app.add_systems(
            Update,
            tokens
                .in_set(crate::app_core::schedule::AuraEvents)
                .in_set(crate::app_core::schedule::UnitFeed),
        )
        .add_systems(Update, packet.in_set(WorldStage::Net))
        .add_systems(Update, tick.in_set(UiInput));
        let log = |app: &mut App| {
            app.update();
            let s = app.world().non_send_resource::<UiScript>();
            let log = s.eval::<String>("local l = table.concat(LOG, ' ') LOG = {} return l");
            log.unwrap()
        };
        // VM discovery is silent; the packet's unit then mob; a still frame; cvar; group list.
        assert_eq!(log(&mut app), "");
        assert_eq!(log(&mut app), "SITU:player LIST:target");
        assert_eq!(log(&mut app), "");
        app.world_mut().trigger(crate::cvars::CvarChanged {
            name: "threatWarning".into(),
            old: "3".into(),
            new: "0".into(),
        });
        assert_eq!(log(&mut app), "SITU:nil LIST:nil");
        let mut group = app
            .world_mut()
            .resource_mut::<crate::app_core::group::GroupState>();
        group.count_list();
        assert_eq!(log(&mut app), "SITU:nil LIST:nil");
    }
}

/// Snapshot publication and the authoritative world-entry events.
#[derive(SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct WorldEntry;
