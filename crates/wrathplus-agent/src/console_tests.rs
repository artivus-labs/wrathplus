//! The console's reads: `/status`'s `world`, `/nearby` off the snapshot, and `/quests` run against
//! the client's real quest-log bindings, folded quests included and the log left as it was.

use super::*;
use crate::world::Seen;
use wrathplus_formats::AreaTableRow;
use wrathplus_ui::script::{QuestLogEntryView, QuestLogObjectiveView, QuestLogState, UiScript};

const ME: Me = Me {
    pos: [-8949.5, -132.5, 83.5],
    facing: 1.25,
    map: 0,
};

fn areas() -> AreaTableCatalog {
    let row = |zone_id, name: &str| AreaTableRow {
        map_id: 0,
        zone_id,
        explore_flag: 0,
        flags: 0,
        faction_group_mask: 0,
        exploration_level: 0,
        name: name.into(),
    };
    AreaTableCatalog::from_rows(vec![
        (12, row(0, "Elwynn Forest")),
        (9, row(12, "Northshire Valley")),
    ])
}

#[test]
fn world_places_the_player_with_area_and_zone() {
    assert_eq!(world(None, Some(9), Some(&areas())), Value::Null);
    let w = world(Some(ME), Some(9), Some(&areas()));
    assert_eq!(
        w,
        json!({"map": 0, "x": -8949.5, "y": -132.5, "z": 83.5, "facing": 1.25,
               "area_id": 9, "zone_id": 12})
    );
    // A top-level zone is its own zone; an unknown area or no table leaves the zone unknown.
    assert_eq!(world(Some(ME), Some(12), Some(&areas()))["zone_id"], 12);
    assert_eq!(
        world(Some(ME), Some(77), Some(&areas()))["zone_id"],
        Value::Null
    );
    assert_eq!(world(Some(ME), Some(9), None)["zone_id"], Value::Null);
    assert_eq!(
        world(Some(ME), None, Some(&areas()))["area_id"],
        Value::Null
    );
}

#[test]
fn yards_default_and_clamp() {
    assert_eq!(yards(None), DEFAULT_YARDS);
    assert_eq!(yards(Some("40")), 40.0);
    assert_eq!(yards(Some("-3")), DEFAULT_YARDS);
    assert_eq!(yards(Some("NaN")), DEFAULT_YARDS);
    assert_eq!(yards(Some("far")), DEFAULT_YARDS);
    assert_eq!(yards(Some("5000")), MAX_YARDS);
}

#[test]
fn nearby_lists_the_nearest_within_the_radius_and_caps_them() {
    let snapshot = Snapshot {
        me: Some(ME),
        objects: (0..MAX_NEARBY + 50)
            .map(|i| Seen {
                guid: i as u64,
                kind: "unit",
                distance: i as f32 * 0.5,
                ..Default::default()
            })
            .collect(),
        cinematic: true,
        ..Default::default()
    };
    let all = nearby(&snapshot, MAX_YARDS);
    assert_eq!(all["total"], MAX_NEARBY + 50);
    assert_eq!(all["truncated"], true);
    assert_eq!(all["objects"].as_array().unwrap().len(), MAX_NEARBY);
    assert_eq!(all["objects"][0]["guid"], "0x0000000000000000");
    assert_eq!(all["cinematic"], true);
    assert_eq!(all["me"]["facing"], 1.25);
    let near = nearby(&snapshot, 2.0);
    assert_eq!(near["total"], 5);
    assert_eq!(near["truncated"], false);
    let empty = nearby(&Snapshot::default(), DEFAULT_YARDS);
    assert_eq!(empty["me"], Value::Null);
    assert_eq!(empty["objects"], json!([]));
}

/// `/nearby` gives each object the fields `AgentNearby` gives the agent, no more and no fewer.
#[test]
fn nearby_objects_have_agent_nearbys_fields() {
    let full = Seen {
        guid: 0xF130_0000_0000_002A,
        kind: "unit",
        name: Some("Marshal McBride".into()),
        entry: Some(197),
        // Fractional: Lua reads a whole float back as an integer, which JSON would tell apart.
        pos: [1.5, 2.5, 3.5],
        distance: 12.345,
        level: Some(20),
        health: Some(50),
        health_max: Some(100),
        reaction: Some("friendly"),
        target: Some(7),
        creature_type: Some("Humanoid"),
        npc: vec!["questgiver"],
        title: Some("Marshal".into()),
        quest: Some("available"),
        classification: Some("elite"),
        critter: true,
        quests: vec![(783, true)],
        taxi: Some(false),
        go_type: Some(3),
        lock: Some("Mine"),
        ..Default::default()
    };
    let lua = mlua::Lua::new();
    let bare = Seen {
        pos: [0.5, 0.5, 0.5],
        distance: 1.25,
        ..Default::default()
    };
    for seen in [full, bare] {
        let table = crate::world::seen_table(&lua, &seen).unwrap();
        let from_lua = crate::lua::to_json(&mlua::Value::Table(table), 0);
        assert_eq!(seen_json(&seen), from_lua);
    }
}

fn quest(id: u32, title: &str, lines: &[(&str, bool)], folded_under: u32) -> QuestLogEntryView {
    QuestLogEntryView {
        quest_id: id,
        title: title.into(),
        level: 7,
        complete: i32::from(!lines.is_empty() && lines.iter().all(|l| l.1)),
        folded_under,
        objectives: lines
            .iter()
            .map(|&(text, finished)| QuestLogObjectiveView {
                text: text.into(),
                kind: "monster".into(),
                finished,
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    }
}

fn header(title: &str, collapsed: bool) -> QuestLogEntryView {
    QuestLogEntryView {
        title: title.into(),
        is_header: true,
        collapsed,
        ..Default::default()
    }
}

/// Elwynn Forest open, Westfall collapsed: its quest sits after the visible rows.
fn log() -> QuestLogState {
    QuestLogState {
        entries: vec![
            header("Elwynn Forest", false),
            quest(
                7,
                "Kobold Camp Cleanup",
                &[("Kobold Vermin slain: 10/10", true)],
                0,
            ),
            quest(783, "A Threat Within", &[], 0),
            header("Westfall", true),
            quest(
                12,
                "The People's Militia",
                &[("Defias Trapper slain: 3/15", false)],
                2,
            ),
        ],
        num_quests: 3,
    }
}

#[test]
fn quests_read_the_whole_log_and_leave_it_as_it_was() {
    let mut script = UiScript::new().unwrap();
    script.set_quest_log(log());
    script.set_quest_log_selection(2);
    let read = quests_of(crate::lua::read(&script, QUESTS_LUA, 200_000_000));
    assert_eq!(read["count"], 3);
    let quests = read["quests"].as_array().unwrap();
    let ids: Vec<_> = quests.iter().map(|q| q["id"].clone()).collect();
    assert_eq!(ids, [json!(7), json!(783), json!(12)]);
    assert_eq!(
        quests[0],
        json!({"id": 7, "title": "Kobold Camp Cleanup", "level": 7, "tag": null, "group": 0,
               "daily": false, "header": "Elwynn Forest", "complete": true, "failed": false,
               "objectives": [{"text": "Kobold Vermin slain: 10/10", "type": "monster",
                               "done": true}]})
    );
    // Nothing to do: an empty list, not an object.
    assert_eq!(quests[1]["objectives"], json!([]));
    // The folded quest keeps its own header and its line.
    assert_eq!(quests[2]["header"], "Westfall");
    assert_eq!(quests[2]["complete"], false);
    assert_eq!(quests[2]["objectives"][0]["done"], false);
    // Read by index: the selection and the collapse are as they were.
    assert_eq!(script.quest_log_selection(), 2);
    assert!(script.take_quest_log_collapses().is_empty());
}

#[test]
fn quests_of_an_empty_log_and_of_an_error() {
    let mut script = UiScript::new().unwrap();
    script.set_quest_log(QuestLogState::default());
    let read = quests_of(crate::lua::read(&script, QUESTS_LUA, 200_000_000));
    assert_eq!(read, json!({"count": 0, "quests": []}));
    let failed = quests_of(json!({"ok": false, "error": "boom"}));
    assert_eq!(failed["error"], "boom");
}
