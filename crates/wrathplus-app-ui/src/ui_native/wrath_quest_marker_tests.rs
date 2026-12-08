use super::*;
use wrathplus_protocol::types::{QuestObjective, QuestTemplate};
use wrathplus_ui::script::{
    QuestLogEntryView, QuestLogObjectiveView, QuestLogState, WrathQuestPoi, WrathQuestPoiBlob,
};

fn template(quest_id: u32, map_id: u32, x: f32, y: f32, opt: u32, title: &str) -> QuestTemplate {
    QuestTemplate {
        wrath: None,
        quest_id,
        method: 0,
        level: 2,
        zone_or_sort: 14,
        quest_type: 0,
        rep_objective_faction: 0,
        rep_objective_value: 0,
        next_quest_in_chain: 0,
        money: 0,
        money_max_level: 0,
        reward_spell: 0,
        src_item_id: 0,
        flags: 0,
        rewards: [(0, 0); 4],
        choices: [(0, 0); 6],
        point_map_id: map_id,
        point_x: x,
        point_y: y,
        point_opt: opt,
        title: title.into(),
        objectives_text: String::new(),
        details: String::new(),
        end_text: String::new(),
        objectives: std::array::from_fn(|_| QuestObjective {
            creature_or_go: 0,
            required_count: 0,
            item_id: 0,
            item_count: 0,
            text: String::new(),
        }),
    }
}

fn header(title: &str) -> QuestLogEntryView {
    QuestLogEntryView {
        title: title.into(),
        is_header: true,
        ..Default::default()
    }
}

fn objective(poi_bit: u8, finished: bool) -> QuestLogObjectiveView {
    QuestLogObjectiveView {
        text: "Objective".into(),
        kind: "monster".into(),
        finished,
        poi_bit: Some(poi_bit),
        ..Default::default()
    }
}

fn blob(objective_index: i32, map_id: u32, points: Vec<(i32, i32)>) -> WrathQuestPoiBlob {
    WrathQuestPoiBlob {
        objective_index,
        map_id,
        area_id: 464,
        floor: 0,
        points,
    }
}

fn marker_app(map_id: u32, log: QuestLog, script: UiScript) -> App {
    let mut app = App::new();
    let (tx, _rx) = crossbeam_channel::unbounded();
    app.insert_resource(crate::net::NetCommands(tx));
    app.init_resource::<PoiMarker>();
    app.insert_resource(wrathplus_world::world_map::CurrentMap(map_id));
    app.insert_resource(log);
    app.insert_non_send_resource(script);
    app.add_systems(Update, sync_quest_marker);
    app
}

/// Selecting a POI-less incomplete quest points slot 0 at its legacy template record; selecting a
/// header clears the slot.
#[test]
fn the_selection_points_slot_zero_at_the_quests_record() {
    let mut log = QuestLog::default();
    log.insert_template(template(792, 1, -600.0, -4200.0, 0, "Vile Familiars"));
    let mut script = UiScript::new().unwrap();
    script.set_quest_log(QuestLogState {
        entries: vec![
            header("Durotar"),
            QuestLogEntryView {
                quest_id: 792,
                title: "Vile Familiars".into(),
                ..Default::default()
            },
        ],
        ..Default::default()
    });
    script.set_quest_log_selection(2);
    let mut app = marker_app(1, log, script);

    app.update();
    let marker = app.world().resource::<PoiMarker>();
    let quest = marker.markers_on_map(1).next().expect("slot 0");
    assert_eq!(quest.name, "Vile Familiars");
    assert_eq!((quest.pos[0], quest.pos[1]), (-600.0, -4200.0));

    app.world_mut()
        .non_send_resource_mut::<UiScript>()
        .set_quest_log_selection(1);
    app.update();
    assert!(
        app.world().resource::<PoiMarker>().quest.is_none(),
        "a header clears it"
    );
}

/// Completing the selected quest retargets slot 0 from its objective POI to its `-1` turn-in POI
/// without needing a re-select, overriding the static legacy `QuestTemplate` objective point.
#[test]
fn completed_quest_points_minimap_arrow_at_turnin_poi_not_objective() {
    // Inoculation (#9303) in Ammen Vale (map 530): legacy point + objective 0 in Nestlewood Hills,
    // turn-in (-1) at Vindicator Aldar (Crash Site).
    let mut log = QuestLog::default();
    log.insert_template(template(9303, 530, -4520.0, -13510.0, 0, "Inoculation"));

    let mut script = UiScript::new().unwrap();
    script.set_quest_log(QuestLogState {
        entries: vec![
            header("Azuremyst Isle"),
            QuestLogEntryView {
                quest_id: 9303,
                title: "Inoculation".into(),
                objectives: vec![objective(0, false)],
                ..Default::default()
            },
        ],
        ..Default::default()
    });
    script.set_wrath_quest_pois(vec![WrathQuestPoi {
        quest_id: 9303,
        blobs: vec![
            blob(0, 530, vec![(-4500, -13500), (-4540, -13520)]),
            blob(-1, 530, vec![(-3950, -13850)]),
        ],
    }]);
    script.set_quest_log_selection(2);
    let mut app = marker_app(530, log, script);

    // While incomplete, points at objective 0 centroid (-4520, -13510).
    app.update();
    let p = app
        .world()
        .resource::<PoiMarker>()
        .markers_on_map(530)
        .next()
        .expect("objective marker");
    assert_eq!(p.name, "Inoculation");
    assert_eq!((p.pos[0], p.pos[1]), (-4520.0, -13510.0));

    // Once Inoculation completes, without changing selection, slot 0 immediately moves to the
    // `-1` turn-in at Crash Site (-3950, -13850).
    app.world_mut()
        .non_send_resource_mut::<UiScript>()
        .set_quest_log(QuestLogState {
            entries: vec![
                header("Azuremyst Isle"),
                QuestLogEntryView {
                    quest_id: 9303,
                    title: "Inoculation".into(),
                    complete: 1,
                    done: true,
                    objectives: vec![objective(0, true)],
                    ..Default::default()
                },
            ],
            ..Default::default()
        });
    app.update();
    let p = app
        .world()
        .resource::<PoiMarker>()
        .markers_on_map(530)
        .next()
        .expect("turn-in marker");
    assert_eq!(p.name, "Inoculation");
    assert_eq!((p.pos[0], p.pos[1]), (-3950.0, -13850.0));
}

/// Multi-objective quest picks the nearest open objective blob, advances when that objective
/// finishes, and switches to `-1` once all objectives finish.
#[test]
fn multi_objective_quest_tracks_nearest_open_blob_then_turnin() {
    let mut script = UiScript::new().unwrap();
    script.set_quest_log(QuestLogState {
        entries: vec![
            header("Elwynn Forest"),
            QuestLogEntryView {
                quest_id: 100,
                title: "Two Tasks".into(),
                objectives: vec![objective(0, false), objective(1, false)],
                ..Default::default()
            },
        ],
        ..Default::default()
    });
    script.set_wrath_quest_pois(vec![WrathQuestPoi {
        quest_id: 100,
        blobs: vec![
            blob(0, 0, vec![(100, 0)]),
            blob(1, 0, vec![(500, 0)]),
            blob(-1, 0, vec![(-200, 0)]),
        ],
    }]);
    // Player is closer to objective 1 (at x = 450) than objective 0 (at x = 100).
    script.set_wrath_quest_player_position(Some((450.0, 0.0)));
    script.set_quest_log_selection(2);
    let mut app = marker_app(0, QuestLog::default(), script);

    app.update();
    let p = app
        .world()
        .resource::<PoiMarker>()
        .markers_on_map(0)
        .next()
        .expect("nearest open objective");
    assert_eq!((p.pos[0], p.pos[1]), (500.0, 0.0));

    // Finishing objective 1 retargets to remaining open objective 0.
    app.world_mut()
        .non_send_resource_mut::<UiScript>()
        .set_quest_log(QuestLogState {
            entries: vec![
                header("Elwynn Forest"),
                QuestLogEntryView {
                    quest_id: 100,
                    title: "Two Tasks".into(),
                    objectives: vec![objective(0, false), objective(1, true)],
                    ..Default::default()
                },
            ],
            ..Default::default()
        });
    app.update();
    let p = app
        .world()
        .resource::<PoiMarker>()
        .markers_on_map(0)
        .next()
        .expect("remaining open objective");
    assert_eq!((p.pos[0], p.pos[1]), (100.0, 0.0));

    // Completing both retargets to turn-in (-1).
    app.world_mut()
        .non_send_resource_mut::<UiScript>()
        .set_quest_log(QuestLogState {
            entries: vec![
                header("Elwynn Forest"),
                QuestLogEntryView {
                    quest_id: 100,
                    title: "Two Tasks".into(),
                    complete: 1,
                    done: true,
                    objectives: vec![objective(0, true), objective(1, true)],
                    ..Default::default()
                },
            ],
            ..Default::default()
        });
    app.update();
    let p = app
        .world()
        .resource::<PoiMarker>()
        .markers_on_map(0)
        .next()
        .expect("turn-in");
    assert_eq!((p.pos[0], p.pos[1]), (-200.0, 0.0));
}

/// Off-map turn-ins, completed POI-less quests, and zero-coord legacy templates clear slot 0
/// instead of pointing at stale objectives or `(0, 0)`; worldport clearing repopulates on next tick.
#[test]
fn off_map_or_completed_poiless_quests_clear_instead_of_pointing_to_old_objective() {
    let mut log = QuestLog::default();
    log.insert_template(template(501, 530, -4520.0, -13510.0, 0, "Cross Map"));
    log.insert_template(template(502, 530, -4520.0, -13510.0, 0, "No Poi Done"));
    log.insert_template(template(503, 530, 0.0, 0.0, 0, "Zero Legacy"));

    let mut script = UiScript::new().unwrap();
    script.set_quest_log(QuestLogState {
        entries: vec![
            header("Azuremyst Isle"),
            QuestLogEntryView {
                quest_id: 501,
                title: "Cross Map".into(),
                complete: 1,
                done: true,
                ..Default::default()
            },
            QuestLogEntryView {
                quest_id: 502,
                title: "No Poi Done".into(),
                complete: 1,
                done: true,
                ..Default::default()
            },
            QuestLogEntryView {
                quest_id: 503,
                title: "Zero Legacy".into(),
                ..Default::default()
            },
        ],
        ..Default::default()
    });
    // 501's turn-in is on map 0 while the player is on map 530.
    script.set_wrath_quest_pois(vec![WrathQuestPoi {
        quest_id: 501,
        blobs: vec![
            blob(0, 530, vec![(-4520, -13510)]),
            blob(-1, 0, vec![(-8900, -130)]),
        ],
    }]);
    script.set_quest_log_selection(2);
    let mut app = marker_app(530, log, script);

    // 501 complete, turn-in on map 0: cleared on map 530 (does not fall back to objective).
    app.update();
    assert!(app.world().resource::<PoiMarker>().quest.is_none());

    // Moving to map 0 immediately shows 501's turn-in.
    app.world_mut()
        .resource_mut::<wrathplus_world::world_map::CurrentMap>()
        .0 = 0;
    app.update();
    let p = app
        .world()
        .resource::<PoiMarker>()
        .markers_on_map(0)
        .next()
        .expect("turn-in on map 0");
    assert_eq!((p.pos[0], p.pos[1]), (-8900.0, -130.0));

    // Worldport clears PoiMarker.quest externally; next update repopulates it.
    app.world_mut().resource_mut::<PoiMarker>().quest = None;
    app.update();
    assert!(app.world().resource::<PoiMarker>().quest.is_some());

    // 502 complete with no POI blobs: cleared (does not fall back to legacy objective).
    app.world_mut()
        .resource_mut::<wrathplus_world::world_map::CurrentMap>()
        .0 = 530;
    app.world_mut()
        .non_send_resource_mut::<UiScript>()
        .set_quest_log_selection(3);
    app.update();
    assert!(app.world().resource::<PoiMarker>().quest.is_none());

    // 503 incomplete with (0.0, 0.0) legacy coords: cleared (does not point at world origin).
    app.world_mut()
        .non_send_resource_mut::<UiScript>()
        .set_quest_log_selection(4);
    app.update();
    assert!(app.world().resource::<PoiMarker>().quest.is_none());
}
