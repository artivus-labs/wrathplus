//! The MCP server's `state_summary` Lua (`agents/mcp/src/state_summary.lua`), run as it is sent,
//! against the client's real quest-log bindings: the same quests whether or not a header is
//! collapsed, and the player's collapse left as it was.

use wrathplus_ui::script::{QuestLogEntryView, QuestLogState, UiScript};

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
