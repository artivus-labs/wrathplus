//! The selected quest's minimap marker. 12340's `SelectQuestLogEntry` (`0x5e02f0` → `0x5dffa0`)
//! points static POI slot 0 at the selected quest's active POI (`0x5deb60` → `0x7f4930`), and
//! updates as POI blobs, objective completion, or quest completion changes. Out of range the slot
//! draws the rim's guide arrow (`0x57d860`: slots 0 and 1 take `Rotating-MinimapGuideArrow`).
//!
//! When `SMSG_QUEST_POI_QUERY_RESPONSE` blobs are present for the selected quest, the marker tracks
//! the same active blob the world map draws: the `-1` turn-in POI once the quest is complete, else
//! the nearest open-objective blob on the current map (or cleared when no active blob lies on the
//! current map). Only quests without POI blobs fall back while incomplete to `QuestTemplate`'s
//! legacy `PointX`/`PointY`/`PointMapId` coordinates.

use bevy::prelude::*;
use wrathplus_ui::script::{SelectedQuestPoi, UiScript};

use crate::net::NetCommands;
use crate::poi_marker::PoiMarker;
use crate::ui_quest_log::QuestLog;

pub fn register(app: &mut App) {
    app.add_systems(
        Update,
        sync_quest_marker
            .after(crate::ui_quest_log::feed_quest_log)
            .after(super::wrath_quest_pois::feed_quest_pois)
            .after(crate::poi_marker::PoiMarkerUpkeep)
            .in_set(crate::app_core::schedule::UiFeed)
            .run_if(crate::app_core::ui_state::ingame_ui_up),
    );
}

#[derive(Clone, Debug, PartialEq)]
struct ResolvedMarker {
    x: f32,
    y: f32,
    opt: u32,
    map_id: u32,
    title: String,
}

/// What slot 0 was last written from, so selection, POI, completion, or map changes re-point it.
type Shown = Option<ResolvedMarker>;

fn sync_quest_marker(
    script: Option<NonSend<UiScript>>,
    quest_log: Option<Res<QuestLog>>,
    commands: Res<NetCommands>,
    current_map: Option<Res<wrathplus_world::world_map::CurrentMap>>,
    mut marker: ResMut<PoiMarker>,
    mut shown: Local<crate::app_core::vm_memo::VmMemo<Shown>>,
) {
    let (Some(script), Some(quest_log)) = (script, quest_log) else {
        return;
    };
    let map_id = current_map.as_ref().map_or(0, |m| m.0);
    let now: Shown = match script.selected_quest_poi_point(map_id) {
        SelectedQuestPoi::None | SelectedQuestPoi::PoiOffMap { .. } => None,
        SelectedQuestPoi::Poi {
            map_id,
            x,
            y,
            title,
            ..
        } => Some(ResolvedMarker {
            x,
            y,
            opt: 0,
            map_id,
            title,
        }),
        SelectedQuestPoi::NoPoi { quest_id, done } => (!done)
            .then(|| quest_log.template(quest_id, &commands))
            .flatten()
            .filter(|t| t.point_x != 0.0 || t.point_y != 0.0)
            .map(|t| ResolvedMarker {
                x: t.point_x,
                y: t.point_y,
                opt: t.point_opt,
                map_id: t.point_map_id,
                title: t.title.clone(),
            }),
    };
    let shown = shown.get(&script);
    if now == *shown && (now.is_none() || marker.quest.is_some()) {
        return;
    }
    *shown = now.clone();
    match now {
        Some(m) => marker.set_quest_point(Some((m.x, m.y, m.opt, m.title.as_str())), m.map_id),
        None => marker.set_quest_point(None, map_id),
    }
}

#[cfg(test)]
#[path = "wrath_quest_marker_tests.rs"]
mod tests;
