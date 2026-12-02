//! The MCP server's `state_summary` Lua (`agents/mcp/src/state_summary.lua`), run as it is sent,
//! against the client's real quest-log bindings: the same quests whether or not a header is
//! collapsed, and the player's collapse left as it was; and worn gear's wear, read through
//! `Upkeep.durability()` from the real `GetInventoryItemDurability` binding, away from any merchant.

use wrathplus_ui::script::{
    InvSlotView, InventorySlots, QuestLogEntryView, QuestLogState, UiScript,
};

const SUMMARY: &str = include_str!("../../../agents/mcp/src/state_summary.lua");

pub(super) fn header(title: &str, collapsed: bool) -> QuestLogEntryView {
    QuestLogEntryView {
        title: title.into(),
        is_header: true,
        collapsed,
        ..Default::default()
    }
}

fn quest(quest_id: u32, title: &str, complete: i32, folded_under: u32) -> QuestLogEntryView {
    QuestLogEntryView {
        quest_id,
        title: title.into(),
        level: 5,
        complete,
        folded_under,
        ..Default::default()
    }
}

/// Two zones of two quests each; `fold` collapses the given headers (1-based among headers), their
/// quests moved after the visible rows as the client stores them.
pub(super) fn log(fold: &[u32]) -> QuestLogState {
    let zones = [
        (
            "Elwynn Forest",
            [(783, "A Threat Within", 0), (7, "Kobold Camp Cleanup", 1)],
        ),
        (
            "Westfall",
            [
                (184, "Furlbrow's Deed", 0),
                (12, "The People's Militia", -1),
            ],
        ),
    ];
    let (mut visible, mut folded) = (Vec::new(), Vec::new());
    for (h, (zone, quests)) in (1..).zip(zones) {
        let collapsed = fold.contains(&h);
        visible.push(header(zone, collapsed));
        for (id, title, complete) in quests {
            if collapsed {
                folded.push(quest(id, title, complete, h));
            } else {
                visible.push(quest(id, title, complete, 0));
            }
        }
    }
    visible.extend(folded);
    QuestLogState {
        entries: visible,
        num_quests: 4,
    }
}

/// The summary's quests as `id title complete failed`, sorted by id (a fold moves rows).
fn summary_quests(script: &UiScript) -> Vec<String> {
    let wrapped = format!(
        "local s = (function()\n{SUMMARY}\nend)()\nlocal out = {{}}\n\
         for _, q in ipairs(s.questLog) do out[#out + 1] = q.questId .. ' ' .. q.title .. ' ' .. \
         tostring(q.complete) .. ' ' .. tostring(q.failed) end\nreturn table.concat(out, '|')"
    );
    let joined: String = script.eval(&wrapped).unwrap();
    let mut quests: Vec<String> = joined.split('|').map(str::to_owned).collect();
    quests.sort_by_key(|q| q.split(' ').next().unwrap().parse::<u32>().unwrap());
    quests
}

#[test]
fn a_collapsed_header_keeps_its_quests_in_the_summary() {
    let mut script = UiScript::new().unwrap();
    let expected = [
        "7 Kobold Camp Cleanup true false",
        "12 The People's Militia false true",
        "184 Furlbrow's Deed false false",
        "783 A Threat Within false false",
    ];
    for fold in [&[][..], &[1], &[2], &[1, 2]] {
        script.set_quest_log(log(fold));
        assert_eq!(
            summary_quests(&script),
            expected,
            "headers collapsed: {fold:?}"
        );
        // The read leaves the player's collapse as it was: no collapse or expand is queued.
        assert!(script.take_quest_log_collapses().is_empty(), "{fold:?}");
    }
    // The fold really hides rows from GetNumQuestLogEntries: the summary reads past them.
    script.set_quest_log(log(&[1, 2]));
    assert_eq!(
        script
            .eval::<(i64, i64)>("return GetNumQuestLogEntries()")
            .unwrap(),
        (2, 4)
    );
}

#[test]
fn an_empty_log_is_an_empty_list() {
    let mut script = UiScript::new().unwrap();
    script.set_quest_log(QuestLogState::default());
    let n: i64 = script
        .eval(&format!(
            "local s = (function()\n{SUMMARY}\nend)() return #s.questLog"
        ))
        .unwrap();
    assert_eq!(n, 0);
}

/// The live case that hid broken gear: every armour piece at 0, two nearly so, no merchant open.
/// GetRepairAllCost reads 0 there; the summary's gear still counts the wear.
#[test]
fn the_summary_counts_broken_and_worn_gear_away_from_a_merchant() {
    let dir = std::env::temp_dir().join(format!("wp-agent-summary-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut script = UiScript::new().unwrap();
    super::install(&script, dir.clone()).unwrap();
    let mut slots: InventorySlots = Default::default();
    let worn = |cur, max| {
        Some(InvSlotView {
            item_id: 100,
            durability: Some((cur, max)),
            ..Default::default()
        })
    };
    for slot in [3, 5, 7, 8, 10, 16, 18] {
        slots[slot] = worn(0, 40);
    }
    slots[6] = worn(5, 35);
    slots[9] = worn(3, 25);
    slots[1] = worn(45, 45);
    script.set_inventory_slots(slots);
    script.set_quest_log(QuestLogState::default());
    let line: String = script
        .eval(&format!(
            "local s = (function()\n{SUMMARY}\nend)()\nlocal g = s.gear\nlocal w = {{}}\n\
             for _, i in ipairs(g.worst) do w[#w + 1] = i.name .. ' ' .. i.cur .. '/' .. i.max end\n\
             return GetRepairAllCost() .. ' ' .. g.broken .. ' ' .. g.low .. ' ' .. table.concat(w, ', ')"
        ))
        .unwrap();
    assert_eq!(line, "0 7 2 Shoulder 0/40, Chest 0/40, Legs 0/40");
    // The worst few past the broken ones: the lowest share first.
    let worst: String = script
        .eval(
            "local g = Upkeep.durability(0.2, 9) local w = {} \
             for _, i in ipairs(g.worst) do w[#w + 1] = i.slot end return table.concat(w, ' ')",
        )
        .unwrap();
    assert_eq!(worst, "3 5 7 8 10 16 18 9 6");
    // Nothing worn down: nothing to report.
    script.set_inventory_slots(Default::default());
    let quiet: String = script
        .eval("local g = Upkeep.durability() return g.broken .. ' ' .. g.low .. ' ' .. #g.worst")
        .unwrap();
    assert_eq!(quiet, "0 0 0");
    let _ = std::fs::remove_dir_all(&dir);
}
