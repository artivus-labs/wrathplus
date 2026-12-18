//! Area triggers: notice the player entering an `AreaTrigger.dbc` volume and send
//! `CMSG_AREATRIGGER`; the server decides what the trigger does.
//!
//! The reference's check (`0x5e2110`, containment `0x5e22d0`): only the current map's rows are
//! candidates (`0x5e2080`); while the player is still inside the latched trigger nothing is sent;
//! once they leave, the first containing row in file order is latched and sent; a map change
//! clears the latch. So a portal fires once per entry, and a portal's destination is authored
//! outside the return trigger, so a round trip is not a loop.
//!
//! The server re-checks the claim and ignores it while taxi-flying: vmangos allows 5 yd of slop
//! (`Handlers/MiscHandler.cpp:622`), whereas AzerothCore enforces `0.0` slop on non-tavern
//! triggers such as instance portals (`Handlers/MiscHandler.cpp:716`). Because movement heartbeats
//! only go out every 500 ms (~3.5 yd at run speed), sending `CMSG_AREATRIGGER` the instant the
//! local position crosses the boundary lets the server reject the claim against the stale
//! pre-heartbeat position while our latch stays armed forever. We therefore require the server's
//! last genuinely transmitted movement pose (`Player::last_wire_pos`) to be inside the volume too;
//! when only the local position has crossed, we ask the movement stream for an immediate heartbeat
//! and fire on the next frame once `last_wire_pos` is synced.

use bevy::prelude::*;
use wrathplus_assets::coords::bevy_to_wow;
use wrathplus_formats::AreaTriggerCatalog;

use crate::app_core::player::{AreaTriggerHeartbeatFlush, Player};
use crate::net::{ClientCommand, NetCommands};
use wrathplus_assets::{AssetSet, LockRecover, WorldAssets};
use wrathplus_world::schedule::WorldStage;
use wrathplus_world::world_map::CurrentMap;

/// The `AreaTrigger.dbc` catalog, bucketed by map; absent when the data did not load.
#[derive(Resource)]
pub(crate) struct AreaTriggers(pub(crate) AreaTriggerCatalog);

/// The latched trigger and its map: the reference's current-trigger pointer (`0xc4d73c`), cleared
/// on a map change and kept across a same-map reconnect, as the reference does.
#[derive(Resource, Default)]
pub(crate) struct InsideTrigger(Option<(u32, u32)>);

/// Decision for one per-frame area-trigger check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TriggerAction {
    /// No unlatched trigger contains `here`, or we are still inside the latched trigger.
    None,
    /// Local position entered an unlatched trigger, but `Player::last_pos` is still outside it:
    /// flush a movement heartbeat first without latching, then fire once synced.
    FlushPosition,
    /// Both local and last-reported positions are inside this newly latched trigger.
    Fire(u32),
}

impl InsideTrigger {
    /// One check in the reference's order (`0x5e2110`): nothing while still inside the latched
    /// volume; on entering a new volume, require `reported` (`Player::last_pos`) to be inside too
    /// so the server's zero-slop radius check accepts `CMSG_AREATRIGGER`.
    fn step(
        &mut self,
        triggers: &AreaTriggerCatalog,
        map_id: u32,
        here: [f32; 3],
        reported: [f32; 3],
    ) -> TriggerAction {
        if let Some((latched_map, id)) = self.0 {
            let still_in = latched_map == map_id
                && triggers
                    .on_map(map_id)
                    .iter()
                    .find(|t| t.id == id)
                    .is_some_and(|t| t.contains(here));
            if still_in {
                return TriggerAction::None;
            }
            self.0 = None;
        }
        let Some(entered) = triggers.first_containing(map_id, here) else {
            return TriggerAction::None;
        };
        if !entered.contains(reported) {
            return TriggerAction::FlushPosition;
        }
        self.0 = Some((map_id, entered.id));
        TriggerAction::Fire(entered.id)
    }
}

pub struct AreaTriggerPlugin;

impl Plugin for AreaTriggerPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<InsideTrigger>()
            .init_resource::<AreaTriggerHeartbeatFlush>()
            .add_systems(Startup, load_area_triggers.after(AssetSet::Open))
            // After Input has moved the avatar, so the position tested is the one the movement
            // stream reports, which the server re-checks the claim against.
            .add_systems(
                Update,
                check_area_triggers
                    .in_set(WorldStage::Stream)
                    .in_set(crate::app_core::schedule::InWorldGated),
            );
    }
}

fn load_area_triggers(mut commands: Commands, assets: Option<Res<WorldAssets>>) {
    let Some(assets) = assets else { return };
    let mut chain = assets.chain.lock_recover();
    match wrathplus_formats::load_area_trigger_catalog(&mut chain) {
        Ok(cat) => {
            info!("area_trigger: {} triggers", cat.len());
            commands.insert_resource(AreaTriggers(cat));
        }
        Err(e) => warn!("area_trigger: AreaTrigger.dbc failed to load: {e:#}"),
    }
}

/// The per-frame check (`0x5e2110`).
fn check_area_triggers(
    triggers: Option<Res<AreaTriggers>>,
    map: Option<Res<CurrentMap>>,
    player: Res<Player>,
    mut inside: ResMut<InsideTrigger>,
    mut trigger_flush: ResMut<AreaTriggerHeartbeatFlush>,
    net: Res<NetCommands>,
) {
    let (Some(triggers), Some(map)) = (triggers, map) else {
        return;
    };
    // Before the server has placed us (or while settling, taxi/spline riding, free-fly, or driving
    // a Mind-Controlled creature), `pos` is not our server-authored position.
    if !player.active
        || player.settling
        || player.server_riding
        || player.detached
        || player.foreign_mover.is_some()
    {
        return;
    }
    let here = bevy_to_wow(player.pos);
    match inside.step(&triggers.0, map.0, here, player.last_wire_pos) {
        TriggerAction::None => {}
        TriggerAction::FlushPosition => {
            trigger_flush.0 = true;
        }
        TriggerAction::Fire(trigger_id) => {
            let _ = net.0.send(ClientCommand::AreaTrigger { trigger_id });
            // At `info`: entries are rare, and this line tells whether the client saw the volume at all.
            info!(
                "area_trigger: entered {trigger_id} on map {} at [{:.2}, {:.2}, {:.2}]",
                map.0, here[0], here[1], here[2]
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrathplus_formats::AreaTriggerRow;

    fn real_catalog() -> Option<AreaTriggerCatalog> {
        let data = wrathplus_formats::wow_data_or_skip!(None);
        let mut chain = wrathplus_formats::open_chain(&data).expect("open chain");
        Some(wrathplus_formats::load_area_trigger_catalog(&mut chain).expect("AreaTrigger.dbc"))
    }

    #[test]
    fn crossing_ahead_of_last_reported_pos_flushes_without_latching_then_fires_when_synced() {
        // Deadmines entrance trigger (78): 7 yd sphere on map 0.
        let cat = AreaTriggerCatalog::from_rows([AreaTriggerRow {
            id: 78,
            map_id: 0,
            position: [-11208.5, 1685.3, 25.8],
            radius: 7.0,
            box_size: [0.0; 3],
            box_yaw: 0.0,
        }]);
        let mut inside = InsideTrigger::default();

        // Pre-heartbeat server position is 10 yd away; local position just crossed into the 7 yd sphere.
        let stale_reported = [-11208.5, 1675.3, 25.8];
        let local_inside = [-11208.5, 1679.0, 25.8];
        assert_eq!(
            inside.step(&cat, 0, local_inside, stale_reported),
            TriggerAction::FlushPosition,
            "must not send CMSG_AREATRIGGER or latch while server position is still outside"
        );
        assert_eq!(inside.0, None, "latch stays clear until the trigger fires");

        // Next frame after the requested heartbeat syncs last_pos inside the sphere: fires immediately.
        let synced_inside = [-11208.5, 1679.5, 25.8];
        assert_eq!(
            inside.step(&cat, 0, synced_inside, synced_inside),
            TriggerAction::Fire(78)
        );
        // Subsequent frames inside stay quiet.
        assert_eq!(
            inside.step(&cat, 0, [-11208.5, 1681.0, 25.8], [-11208.5, 1681.0, 25.8]),
            TriggerAction::None
        );
    }

    /// The state machine over the real table: the Darnassus portal pair and the Southshore inn's
    /// box trigger. Skips without client data.
    #[test]
    fn a_trigger_fires_once_per_entry_and_re_arms_on_leaving() {
        let Some(cat) = real_catalog() else { return };
        let mut inside = InsideTrigger::default();

        // Rut'theran Village's portal (542, a 10 yd sphere).
        let ruttheran = [8799.41, 969.787, 30.2409];
        assert_eq!(
            inside.step(&cat, 1, ruttheran, ruttheran),
            TriggerAction::Fire(542)
        );
        assert_eq!(
            inside.step(&cat, 1, ruttheran, ruttheran),
            TriggerAction::None,
            "standing in a portal must not re-report it — that is the teleport loop"
        );

        // The Darnassus landing spot lies outside the return trigger (527, 10 yd), 17.2 yd from
        // its centre: nothing fires and the latch re-arms.
        let darnassus_arrival = [9946.25, 2612.97, 1316.49];
        assert_eq!(
            inside.step(&cat, 1, darnassus_arrival, darnassus_arrival),
            TriggerAction::None
        );

        let return_portal = [9947.48, 2630.04, 1318.6];
        assert_eq!(
            inside.step(&cat, 1, return_portal, return_portal),
            TriggerAction::Fire(527)
        );

        // The Southshore inn's box trigger (708) on map 0 fires while one is latched on map 1.
        let inn = [-854.547, -576.314, 18.4659];
        assert_eq!(inside.step(&cat, 0, inn, inn), TriggerAction::Fire(708));
        let inn_next = [-854.593, -576.207, 18.5563];
        assert_eq!(
            inside.step(&cat, 0, inn_next, inn_next),
            TriggerAction::None
        );

        // The Deadmines entrance (78), an instance portal: a 7 yd sphere on map 0.
        let dm = [-11208.5, 1685.34, 25.7612];
        assert_eq!(inside.step(&cat, 0, dm, dm), TriggerAction::Fire(78));
    }

    #[test]
    fn open_ground_and_unknown_maps_are_silent() {
        let Some(cat) = real_catalog() else { return };
        let mut inside = InsideTrigger::default();
        assert_eq!(
            inside.step(&cat, 0, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0]),
            TriggerAction::None
        );
        assert_eq!(
            inside.step(
                &cat,
                9999,
                [8799.41, 969.787, 30.2409],
                [8799.41, 969.787, 30.2409]
            ),
            TriggerAction::None
        );
    }
}
