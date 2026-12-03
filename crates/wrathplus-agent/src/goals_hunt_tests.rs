//! `wp.hunt`: with nothing in sight that is a safe pull, the runner walks to a hunting spot for
//! our level and fights there (`go_hunt`), and a run of "no safe pull in sight" is told to the
//! planner once, with where to hunt, not every retry. Seen live: a level 23 mage in Darkshire with
//! an empty quest log, grind failing "no safe pull in sight" every few seconds and the planner
//! hearing only "goal progress blocked".

use super::{goals, text, ticks};
use wrathplus_ui::script::{ScriptValue, UiScript};

/// A level 23 mage in Darkshire (Duskwood, x = 0): a ghoul in sight the town's guards would join
/// (no safe pull), nothing else. The realm, when asked, names a camp of skeletons 600 yards east in
/// Duskwood and one in Deadwind Pass (above us).
const DARKSHIRE: &str = r#"
lvl = 23
zone = "Duskwood"
GetRealZoneText = function() return zone end
AgentZones = function() return {
  { id = 10, name = "Duskwood", map = 0, faction = "contested", city = false, min = 18, max = 30, x = 0, y = 0 },
  { id = 12, name = "Elwynn Forest", map = 0, faction = "Alliance", city = false, min = 1, max = 10, x = -3000, y = 0 },
  { id = 41, name = "Deadwind Pass", map = 0, faction = "contested", city = false, min = 55, max = 60, x = 1500, y = 0 },
} end
moves = {}
AgentMoveTo = function(x, y)
  calls[#calls + 1] = "move"
  moves[#moves + 1] = string.format("%d,%d", math.floor(x + 0.5), math.floor(y + 0.5))
  walking = true
  return {}
end
ghoul = { guid = "0xG", name = "Ghoul", kind = "unit", reaction = "hostile", level = 23, guarded = true,
  x = 40, y = 0, z = 0, distance = 40, dead = false }
skeleton = { guid = "0xS", name = "Skeletal Warrior", kind = "unit", reaction = "hostile", level = 23,
  x = 610, y = 0, z = 0, distance = 10, dead = false }
units = { ghoul }
local pull_ok = Survive.pull_ok
Survive.pull_ok = function(u, list)
  if u.guarded then return false, "the town guards would join" end
  return pull_ok(u, list)
end
realm = nil
camps = {
  { kind = "hunt", entry = 48, name = "Skeletal Warrior, Skeletal Mage", x = 600, y = 0, z = 0, map = 0,
    zone = "Duskwood", distance = 600, members = 12, level = 22, level_max = 24 },
  { kind = "hunt", entry = 7, name = "Deadwind Ogre", x = 300, y = 0, z = 0, map = 0,
    zone = "Deadwind Pass", distance = 300, members = 9, level = 23, level_max = 24 },
}
AgentServices = function(kinds)
  if type(kinds) == "table" and kinds[1] == "hunt" then
    if realm == false then return nil, "the realm is busy" end
    if realm then return realm end
    return nil, 'unknown service kind "hunt"'
  end
  return {}
end
function count(prefix)
  local n = 0
  for _, s in ipairs(said) do if s:find(prefix, 1, true) == 1 then n = n + 1 end end
  return n
end
"#;

fn darkshire() -> UiScript {
    let script = goals();
    script.run(DARKSHIRE).unwrap();
    script
}

#[test]
fn a_town_with_no_safe_pull_is_told_once_with_the_zones_that_fit() {
    let mut script = darkshire();
    // No hunting spot known (the client has no hunt kind): grind is all there is, and it fails.
    script.run("Goals.on = true").unwrap();
    ticks(&mut script, 150.0);
    let failed: i64 = script
        .eval("return count('ACTION_FAILED progress grind')")
        .unwrap();
    assert!(failed >= 3, "{failed} grind failures");
    assert_eq!(
        text(&script, "return tostring(Hunt.why)"),
        "unknown service kind \"hunt\""
    );
    // Told once, as the goal blocked, with why and where to go; the plain "no plan reaches" is
    // not said at every retry.
    let blocked = text(&script, "return heard('GOAL_BLOCKED')");
    assert_eq!(
        script.eval::<i64>("return count('GOAL_BLOCKED')").unwrap(),
        1,
        "{blocked}"
    );
    assert!(
        blocked.starts_with("GOAL_BLOCKED progress no safe pull in sight (3 times in "),
        "{blocked}"
    );
    assert!(blocked.contains("the town guards would join"), "{blocked}");
    assert!(blocked.contains("No hunting spot known"), "{blocked}");
    assert!(
        blocked.contains("Zones that fit: Duskwood 18-30 (here)"),
        "{blocked}"
    );
    assert!(!blocked.contains("Deadwind"), "{blocked}");
    // Nothing changes: nothing more is said, however long it goes on.
    ticks(&mut script, 300.0);
    assert_eq!(
        script.eval::<i64>("return count('GOAL_BLOCKED')").unwrap(),
        1,
        "{}",
        text(&script, "return heard('GOAL_BLOCKED')")
    );
    // A new level is a change: the next run is told again.
    script.run("lvl = 24").unwrap();
    script.fire_event("PLAYER_LEVEL_UP", vec![ScriptValue::Int(24)]);
    ticks(&mut script, 400.0);
    assert_eq!(
        script.eval::<i64>("return count('GOAL_BLOCKED')").unwrap(),
        2,
        "{}",
        text(&script, "return heard('GOAL_BLOCKED')")
    );
}

#[test]
fn go_hunt_walks_to_the_realms_spot_for_our_level_and_fights_there() {
    let mut script = darkshire();
    script.run("realm = camps Goals.on = true").unwrap();
    ticks(&mut script, 3.0);
    assert_eq!(text(&script, "return tostring(#Hunt.realm)"), "2");
    // The ghoul is no safe pull: grind fails once, then go_hunt heads for the skeletons, not the
    // nearer ogres in Deadwind Pass, above us.
    assert_eq!(text(&script, "return doing()"), "goal:go_hunt");
    assert_eq!(
        text(&script, "return Goals.current.args.going"),
        "Skeletal Warrior, Skeletal Mage (level 22-24, 12 mobs)"
    );
    assert_eq!(text(&script, "return moves[#moves]"), "600,0");
    assert!(text(&script, "return table.concat(Goals.log, ' | ')")
        .contains("hunt: going to Skeletal Warrior, Skeletal Mage (level 22-24, 12 mobs), 600 yd"));
    // There: a skeleton is a safe pull, and it is fought.
    script
        .run("walking = false pos = { x = 600, y = 0, z = 0, map = 0 } units = { skeleton }")
        .unwrap();
    ticks(&mut script, 1.0);
    assert_eq!(text(&script, "return doing()"), "goal:go_hunt");
    assert!(text(&script, "return table.concat(calls, ' ')").contains("target 0xS"));
    script.run("skeleton.dead = true").unwrap();
    ticks(&mut script, 2.0);
    assert!(text(&script, "return table.concat(Goals.log, ' | ')").contains("did go_hunt"));
    // The planner heard nothing of it but the one grind failure: no goal blocked.
    assert_eq!(text(&script, "return heard('GOAL_BLOCKED')"), "");
    assert_eq!(
        script
            .eval::<i64>("return count('ACTION_FAILED progress grind')")
            .unwrap(),
        1
    );
}

#[test]
fn a_hold_or_hunt_off_keeps_go_hunt_from_running() {
    let mut script = darkshire();
    script
        .run("realm = camps Goals.hold({ reason = 'thinking', seconds = 30 }) Goals.on = true")
        .unwrap();
    ticks(&mut script, 10.0);
    assert_eq!(text(&script, "return doing()"), "idle");
    assert!(text(&script, "return table.concat(moves, ' ')").is_empty());
    // Switched off: never planned, and the run is told with that said.
    script.run("Hunt.on = false Goals.release()").unwrap();
    assert!(!text(&script, "return plan_of('progress') or ''").contains("go_hunt"));
    ticks(&mut script, 150.0);
    assert!(!text(&script, "return table.concat(Goals.log, ' | ')").contains("start go_hunt"));
    let blocked = text(&script, "return heard('GOAL_BLOCKED')");
    assert!(
        blocked.contains(
            "Skeletal Warrior, Skeletal Mage (level 22-24, 12 mobs) 600 yd at (600, 0) in Duskwood"
        ),
        "{blocked}"
    );
    assert!(
        blocked.contains("go_hunt is off (Hunt.on = false)"),
        "{blocked}"
    );
    // On again: it goes.
    script.run("Hunt.on = true").unwrap();
    ticks(&mut script, 30.0);
    assert!(text(&script, "return table.concat(Goals.log, ' | ')").contains("start go_hunt"));
}

#[test]
fn a_spot_with_nothing_to_pull_waits_and_the_next_one_is_tried() {
    let mut script = darkshire();
    script
        .run(
            "camps[2] = { kind = 'hunt', entry = 9, name = 'Black Widow', x = 0, y = 900, z = 0, map = 0, \
               zone = 'Duskwood', distance = 900, members = 6, level = 23, level_max = 23 } \
             realm = camps Goals.on = true",
        )
        .unwrap();
    ticks(&mut script, 3.0);
    assert_eq!(text(&script, "return moves[#moves]"), "600,0");
    // There, and nothing at all: it looks around three times, then gives the camp up.
    script
        .run("walking = false pos = { x = 600, y = 0, z = 0, map = 0 } units = {}")
        .unwrap();
    for _ in 0..4 {
        ticks(&mut script, 1.0);
        script.run("walking = false").unwrap();
    }
    ticks(&mut script, 1.0);
    let failed = text(&script, "return heard('ACTION_FAILED progress go_hunt')");
    assert!(
        failed.starts_with("ACTION_FAILED progress go_hunt nothing to pull at Skeletal Warrior"),
        "{failed}"
    );
    assert_eq!(text(&script, "return Hunt.target().name"), "Black Widow");
    ticks(&mut script, 1.0);
    assert!(text(&script, "return table.concat(moves, ' ')").contains("0,900"));
    let log = text(&script, "return table.concat(Goals.log, ' | ')");
    assert!(
        log.contains("hunt: going to Black Widow (level 23, 6 mobs), 1081 yd at (0, 900)"),
        "{log}"
    );
}

/// A fresh answer from the realm is always taken: the same camp with other levels and count (a
/// new level's), and camps at the same coordinates on another map after a map switch.
#[test]
fn a_fresh_realm_answer_is_always_taken() {
    let mut script = darkshire();
    script.run("realm = camps").unwrap();
    ticks(&mut script, 2.0);
    assert_eq!(
        text(&script, "return Hunt.label(Hunt.spots()[1])"),
        "Skeletal Warrior, Skeletal Mage (level 22-24, 12 mobs)"
    );
    // The same camp, answered again with other mobs in it: taken, and spots() shows it at once.
    script
        .run(
            "realm = { { kind = 'hunt', entry = 49, name = 'Skeletal Fiend', x = 600, y = 0, z = 0, map = 0, \
               zone = 'Duskwood', distance = 600, members = 7, level = 24, level_max = 25 } } \
             Hunt.ask()",
        )
        .unwrap();
    ticks(&mut script, 2.0);
    assert_eq!(
        text(&script, "return Hunt.label(Hunt.spots()[1])"),
        "Skeletal Fiend (level 24-25, 7 mobs)"
    );
    assert_eq!(text(&script, "return tostring(#Hunt.spots())"), "1");
    // A new level: the old level's camps are not used while the realm refuses the new question.
    script.run("realm = false lvl = 24").unwrap();
    ticks(&mut script, 2.0);
    assert_eq!(text(&script, "return tostring(#Hunt.realm)"), "0");
    // Another map, camps at the very same coordinates there: taken and used.
    script
        .run(
            "lvl = 23 pos = { x = 0, y = 0, z = 0, map = 1 } \
             realm = { { kind = 'hunt', entry = 50, name = 'Kalimdor Boar', x = 600, y = 0, z = 0, map = 1, \
               distance = 600, members = 5, level = 23, level_max = 23 } }",
        )
        .unwrap();
    ticks(&mut script, 2.0);
    assert_eq!(text(&script, "return tostring(Hunt.realm[1].map)"), "1");
    assert_eq!(
        text(&script, "return Hunt.label(Hunt.spots()[1])"),
        "Kalimdor Boar (level 23, 5 mobs)"
    );
}
