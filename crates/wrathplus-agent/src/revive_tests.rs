//! `wp.revive` against a stubbed game: release, the corpse run, the reclaim, the spirit healer.

use wrathplus_ui::script::UiScript;

/// The game around a dead character, stubbed: state the test flips, calls it records.
const GAME: &str = r#"
calls = {}
dead, ghost, delay, hostiles = true, false, 0, {}
me = { x = 0, y = 0, z = 0 }
walking = false
healer = nil
UnitIsDead = function() return dead end
UnitIsGhost = function() return ghost end
GetNumPartyMembers = function() return 0 end
RepopMe = function() calls[#calls + 1] = "repop" end
RetrieveCorpse = function() calls[#calls + 1] = "reclaim" end
AcceptXPLoss = function() calls[#calls + 1] = "accept xp loss" end
GetCorpseRecoveryDelay = function() return delay end
AgentCorpse = function() return { x = 100, y = 0, z = 0 } end
AgentPosition = function() return me end
AgentNearby = function() return hostiles end
AgentFindNpc = function(service) if service == "spirithealer" then return healer end end
AgentInteract = function(guid) calls[#calls + 1] = "interact " .. guid end
AgentWalk = function() return { status = walking and "walking" or "idle" } end
AgentMoveTo = function(x, y) calls[#calls + 1] = string.format("move %d,%d", x, y) walking = true end
"#;

const WOLF_AT: &str = "hostiles = { { name = 'Mangy Wolf', reaction = 'hostile', x = WOLF_X, y = 0, kind = 'unit' } }";

fn revive(tag: &str) -> UiScript {
    let dir = std::env::temp_dir().join(format!("wp-agent-revive-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let script = UiScript::new().unwrap();
    super::install(&script, dir).unwrap();
    script.run(GAME).unwrap();
    script
}

fn ticks(script: &mut UiScript, n: usize) {
    (0..n).for_each(|_| script.tick(0.6));
}

fn calls(script: &UiScript) -> String {
    script.eval("return table.concat(calls, ' ')").unwrap()
}

fn state(script: &UiScript) -> String {
    script.eval("return Revive.state or ''").unwrap()
}

fn wolf_at(script: &UiScript, x: i32) {
    script
        .run(&WOLF_AT.replace("WOLF_X", &x.to_string()))
        .unwrap();
}

#[test]
fn revive_releases_runs_back_and_reclaims_clear_of_hostiles() {
    // A solo character dead 100 yards from its corpse.
    let mut script = revive("reclaim");
    ticks(&mut script, 2);
    assert!(
        state(&script).starts_with("dead, releasing in"),
        "{}",
        state(&script)
    );
    ticks(&mut script, 5);
    assert_eq!(calls(&script), "repop");
    // A ghost far away runs to the corpse, which nothing hostile stands over.
    script.run("dead, ghost = false, true").unwrap();
    ticks(&mut script, 1);
    assert_eq!(calls(&script), "repop move 100,0");
    // At the corpse: the reclaim delay, then a wolf that wandered close, then clear.
    script
        .run("me = { x = 99, y = 0, z = 0 } walking = false delay = 12")
        .unwrap();
    ticks(&mut script, 1);
    assert_eq!(
        state(&script),
        "ghost at the corpse, waiting 12s for the reclaim delay"
    );
    script.run("delay = 0").unwrap();
    wolf_at(&script, 104);
    ticks(&mut script, 1);
    assert_eq!(
        state(&script),
        "ghost at the corpse, waiting for Mangy Wolf to move off"
    );
    // It moves away from the wolf, 30 yards out on the far side of the corpse, and stands up.
    ticks(&mut script, 1);
    assert!(calls(&script).ends_with("move 70,0"), "{}", calls(&script));
    script
        .run("me = { x = 70, y = 0, z = 0 } walking = false")
        .unwrap();
    ticks(&mut script, 1);
    assert!(calls(&script).ends_with("reclaim"), "{}", calls(&script));
    // Alive again: nothing more to do.
    script.run("ghost = false").unwrap();
    ticks(&mut script, 1);
    assert_eq!(state(&script), "");
}

#[test]
fn a_corpse_kept_unsafe_falls_back_to_the_spirit_healer() {
    let mut script = revive("healer");
    // A ghost at its corpse with a wolf standing on it, and a spirit healer seen at release.
    script
        .run(
            "dead, ghost = false, true \
             healer = { guid = '0xF1300018BB000001', name = 'Spirit Healer' } \
             me = { x = 99, y = 0, z = 0 } Revive.spirit_after = 2",
        )
        .unwrap();
    wolf_at(&script, 101);
    ticks(&mut script, 1);
    assert_eq!(
        state(&script),
        "ghost at the corpse, waiting for Mangy Wolf to move off"
    );
    ticks(&mut script, 4);
    assert!(
        calls(&script).contains("interact 0xF1300018BB000001"),
        "{}",
        calls(&script)
    );
    assert_eq!(
        state(&script),
        "ghost, resurrecting at the spirit healer (the corpse stayed unsafe)"
    );
    // The healer's confirmation is accepted, since Revive asked for it.
    script.fire_event("CONFIRM_XP_LOSS", vec![]);
    assert!(
        calls(&script).ends_with("accept xp loss"),
        "{}",
        calls(&script)
    );
}

#[test]
fn an_agents_own_spirit_healer_ask_is_left_to_it() {
    let mut script = revive("own-ask");
    script.run("dead, ghost = false, true").unwrap();
    ticks(&mut script, 1);
    script.fire_event("CONFIRM_XP_LOSS", vec![]);
    assert!(
        !calls(&script).contains("accept xp loss"),
        "{}",
        calls(&script)
    );
}

#[test]
fn the_spirit_healer_out_of_sight_from_the_corpse_is_run_back_to() {
    let mut script = revive("healer-far");
    // Released at the graveyard, the healer beside us: remembered, with where it stands. From the
    // corpse 400 yards on it is out of sight (in the playtest the ghost then stood at its corpse
    // for good, interacting with a unit the client no longer had).
    script
        .run(
            "dead, ghost = false, true \
             healer = { guid = '0xF1300018BB000001', name = 'Spirit Healer', x = -300, y = 0, z = 0 } \
             AgentFindNpc = function() if math.abs(me.x - healer.x) < 60 then return healer end end \
             me = { x = -295, y = 0, z = 0 } Revive.spirit_after = 2",
        )
        .unwrap();
    ticks(&mut script, 1);
    script
        .run("me = { x = 99, y = 0, z = 0 } walking = false calls = {}")
        .unwrap();
    wolf_at(&script, 101);
    ticks(&mut script, 5);
    assert_eq!(calls(&script), "move 70,0 move -300,0");
    assert_eq!(
        state(&script),
        "ghost, running back to the spirit healer (the corpse stayed unsafe)"
    );
    // Back in sight of it: ask.
    script
        .run("me = { x = -290, y = 0, z = 0 } walking = false")
        .unwrap();
    ticks(&mut script, 1);
    assert!(
        calls(&script).ends_with("interact 0xF1300018BB000001"),
        "{}",
        calls(&script)
    );
}

/// Moves arrive at once: the ghost stands where it was sent, the walk over.
const ARRIVE: &str = "AgentMoveTo = function(x, y) \
     calls[#calls + 1] = string.format('move %d,%d', x, y) me = { x = x, y = y, z = 0 } walking = false end";

/// The moves made, as `(x, y)`.
fn moves(script: &UiScript) -> Vec<(f64, f64)> {
    calls(script)
        .split(' ')
        .collect::<Vec<_>>()
        .windows(2)
        .filter(|w| w[0] == "move")
        .map(|w| {
            let (x, y) = w[1].split_once(',').unwrap();
            (x.parse().unwrap(), y.parse().unwrap())
        })
        .collect()
}

fn from_corpse((x, y): (f64, f64)) -> f64 {
    (x - 100.0).hypot(y)
}

#[test]
fn a_tuning_past_reach_stands_up_within_reach_and_stays_put() {
    // The playtest (Fizzwick, 2026-12-02): `clear` 120 put the spot 120 yards out, past reach, so
    // each tick picked it again and the ghost ran between it and the corpse for 45 minutes.
    let mut script = revive("past-reach");
    script
        .run(&format!(
            "dead, ghost = false, true {ARRIVE} me = {{ x = 99, y = 0, z = 0 }} \
             Revive.reach, Revive.clear, Revive.safe, Revive.spirit_after = 38, 120, 90, 600 \
             hostiles = {{ \
               {{ name = 'Skeletal Mage', reaction = 'hostile', x = 110, y = 0, kind = 'unit' }}, \
               {{ name = 'Skeletal Warrior', reaction = 'hostile', x = 100, y = 15, kind = 'unit' }} }}"
        ))
        .unwrap();
    ticks(&mut script, 40);
    let moves = moves(&script);
    assert_eq!(moves.len(), 1, "one spot, kept: {}", calls(&script));
    assert!(from_corpse(moves[0]) <= 36.0, "{moves:?}");
    // Away from both: west and south of the corpse.
    assert!(moves[0].0 < 100.0 && moves[0].1 < 0.0, "{moves:?}");
    let state = state(&script);
    assert!(
        state.starts_with("ghost at the corpse, waiting for Skeletal Mage to move off")
            && state.contains("reach 38 read as 36")
            && state.contains("clear 120 read as 45")
            && state.contains("safe 90 read as 45"),
        "{state}"
    );
}

#[test]
fn hostiles_on_one_side_send_the_ghost_to_the_other_within_reach() {
    let mut script = revive("other-side");
    script
        .run(&format!(
            "dead, ghost = false, true {ARRIVE} me = {{ x = 99, y = 0, z = 0 }} \
             hostiles = {{ \
               {{ name = 'Mangy Wolf', reaction = 'hostile', x = 108, y = 6, kind = 'unit' }}, \
               {{ name = 'Mangy Wolf', reaction = 'hostile', x = 108, y = -6, kind = 'unit' }} }}"
        ))
        .unwrap();
    ticks(&mut script, 3);
    let moves = moves(&script);
    assert_eq!(moves.len(), 1, "{}", calls(&script));
    assert!(
        moves[0].0 < 75.0 && moves[0].1.abs() < 1.0 && from_corpse(moves[0]) <= 32.0,
        "{moves:?}"
    );
    assert!(calls(&script).ends_with("reclaim"), "{}", calls(&script));
}

#[test]
fn a_healer_never_seen_in_this_client_is_found_at_the_graveyards_near_the_corpse() {
    // The client restarted mid-run: the healer seen at release is forgotten. The graveyards come
    // from the client's WorldSafeLocs; the nearest has no healer, the next one has.
    let mut script = revive("restart");
    script
        .run(
            "dead, ghost = false, true healer = nil \
             spirit = { guid = '0xF1300018BB000001', name = 'Spirit Healer', x = -300, y = 0, z = 0 } \
             AgentFindNpc = function() if math.abs(me.x - spirit.x) < 60 then return spirit end end \
             AgentGraveyards = function(x, y, n) \
               calls[#calls + 1] = string.format('graveyards near %d,%d', x, y) \
               return { { name = 'Raven Hill', x = -150, y = 0, z = 0 }, \
                        { name = 'Darkshire', x = -300, y = 0, z = 0 } } end \
             me = { x = 99, y = 0, z = 0 } Revive.spirit_after = 2",
        )
        .unwrap();
    wolf_at(&script, 101);
    ticks(&mut script, 5);
    assert_eq!(
        calls(&script),
        "move 70,0 graveyards near 100,0 move -150,0"
    );
    assert_eq!(
        state(&script),
        "ghost, running to the graveyard Raven Hill for its spirit healer (the corpse stayed unsafe)"
    );
    // At Raven Hill, no healer in sight: on to Darkshire, and there, ask it.
    script
        .run("me = { x = -148, y = 0, z = 0 } walking = false")
        .unwrap();
    ticks(&mut script, 1);
    assert!(
        calls(&script).ends_with("move -300,0"),
        "{}",
        calls(&script)
    );
    script
        .run("me = { x = -290, y = 0, z = 0 } walking = false")
        .unwrap();
    ticks(&mut script, 1);
    assert!(
        calls(&script).ends_with("interact 0xF1300018BB000001"),
        "{}",
        calls(&script)
    );
    script.fire_event("CONFIRM_XP_LOSS", vec![]);
    assert!(
        calls(&script).ends_with("accept xp loss"),
        "{}",
        calls(&script)
    );
}

#[test]
fn a_ghost_kept_from_its_corpse_says_so_once_per_interval() {
    let mut script = revive("stuck");
    script
        .run(
            "dead, ghost = false, true me = { x = 99, y = 0, z = 0 } \
             Revive.stuck_every, Revive.spirit_after = 2.9, 600 \
             AgentSignal = function(name, minutes, state, about, known) \
               calls[#calls + 1] = string.format('signal %s %d [%s] [%s] %s', name, minutes, state, about, tostring(known)) end",
        )
        .unwrap();
    wolf_at(&script, 101);
    let signals = |script: &UiScript| -> Vec<String> {
        script
            .eval::<String>("local out = {} for _, c in ipairs(calls) do if c:find('^signal') then out[#out + 1] = c end end return table.concat(out, '|')")
            .unwrap()
            .split('|')
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect()
    };
    ticks(&mut script, 5);
    assert!(signals(&script).is_empty(), "{:?}", signals(&script));
    ticks(&mut script, 1);
    assert_eq!(
        signals(&script),
        [
            "signal GHOST_STUCK 0 [ghost at the corpse, waiting for Mangy Wolf to move off] \
          [Mangy Wolf 1 yd from the corpse] false"
        ]
    );
    ticks(&mut script, 4);
    assert_eq!(signals(&script).len(), 1, "{:?}", signals(&script));
    ticks(&mut script, 1);
    assert_eq!(signals(&script).len(), 2, "{:?}", signals(&script));
}

/// Two graveyards west of the corpse, and a healer at the first that shows only up close.
const GRAVEYARDS: &str = "healer = nil \
     spirit = { guid = '0xF1300018BB000001', name = 'Spirit Healer', x = -150, y = 0, z = 0 } \
     AgentFindNpc = function() if math.abs(me.x - spirit.x) < 60 then return spirit end end \
     AgentGraveyards = function() \
       return { { name = 'Raven Hill', x = -150, y = 0, z = 0 }, \
                { name = 'Darkshire', x = -300, y = 0, z = 0 } } end";

fn count(script: &UiScript, call: &str) -> usize {
    calls(script).matches(call).count()
}

#[test]
fn a_corpse_out_of_reach_with_nothing_hostile_about_still_falls_back_to_the_healer() {
    // The review's probe: horizontally near the corpse, but a ledge apart. Walks never arrive and
    // reclaims never take; with no hostile about, nothing used to count that as kept from it.
    let mut script = revive("unreachable");
    script
        .run(&format!(
            "dead, ghost = false, true {GRAVEYARDS} me = {{ x = 80, y = 0, z = 0 }} \
             AgentMoveTo = function(x, y) calls[#calls + 1] = string.format('move %d,%d', x, y) end \
             Revive.spirit_after = 2"
        ))
        .unwrap();
    ticks(&mut script, 15);
    assert!(
        state(&script).starts_with("ghost, running to the graveyard Raven Hill"),
        "{}",
        state(&script)
    );
    assert!(count(&script, "move -150,0") > 0, "{}", calls(&script));
    assert!(count(&script, "reclaim") <= 3, "{}", calls(&script));
}

#[test]
fn the_last_walk_to_a_graveyard_is_let_finish() {
    // Three walks to Raven Hill end short; the fourth is still walking when it would have been
    // given up on. It arrives, the healer is there: ask it, and accept.
    let mut script = revive("last-walk");
    script
        .run(&format!(
            "dead, ghost = false, true {GRAVEYARDS} me = {{ x = 99, y = 0, z = 0 }} \
             Revive.spirit_after = 2"
        ))
        .unwrap();
    wolf_at(&script, 101);
    ticks(&mut script, 5);
    assert_eq!(count(&script, "move -150,0"), 1, "{}", calls(&script));
    for walk in 2..=4 {
        script.run("walking = false").unwrap();
        ticks(&mut script, 6);
        assert_eq!(count(&script, "move -150,0"), walk, "{}", calls(&script));
    }
    ticks(&mut script, 10);
    assert_eq!(count(&script, "move -300,0"), 0, "{}", calls(&script));
    assert!(
        state(&script).starts_with("ghost, running to the graveyard Raven Hill"),
        "{}",
        state(&script)
    );
    script
        .run("me = { x = -148, y = 0, z = 0 } walking = false")
        .unwrap();
    ticks(&mut script, 1);
    assert!(
        calls(&script).ends_with("interact 0xF1300018BB000001"),
        "{}",
        calls(&script)
    );
    script.fire_event("CONFIRM_XP_LOSS", vec![]);
    assert!(
        calls(&script).ends_with("accept xp loss"),
        "{}",
        calls(&script)
    );
}
