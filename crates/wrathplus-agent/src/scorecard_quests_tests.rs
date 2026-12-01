//! The quest-log read shared by the scorecard's sample and the example agent's status line
//! (`agents/mcp/src/quest_rows.lua`), run as it is sent, against the client's real quest-log
//! bindings: collapsing a header does not change the sampled quests, and the read leaves the
//! player's collapse as it was. The log is `state_summary_tests`'.

use super::state_summary_tests::log;
use wrathplus_ui::script::{QuestLogState, UiScript};

const ROWS: &str = include_str!("../../../agents/mcp/src/quest_rows.lua");

/// `quest_states()` as `id complete`, sorted by id (a fold moves rows).
fn sampled(script: &UiScript) -> Vec<String> {
    let joined: String = script
        .eval(&format!(
            "{ROWS}\nlocal out = {{}}\nfor id, done in pairs(quest_states()) do \
             out[#out + 1] = id .. ' ' .. tostring(done) end\nreturn table.concat(out, '|')"
        ))
        .unwrap();
    let mut quests: Vec<String> = joined
        .split('|')
        .filter(|q| !q.is_empty())
        .map(str::to_owned)
        .collect();
    quests.sort_by_key(|q| q.split(' ').next().unwrap().parse::<u32>().unwrap());
    quests
}

#[test]
fn collapsing_a_header_does_not_change_the_sampled_quests() {
    let mut script = UiScript::new().unwrap();
    let expected = ["7 true", "12 false", "184 false", "783 false"];
    for fold in [&[][..], &[1], &[2], &[1, 2]] {
        script.set_quest_log(log(fold));
        assert_eq!(sampled(&script), expected, "headers collapsed: {fold:?}");
        // Every row, headers included, whatever is folded.
        let rows: i64 = script
            .eval(&format!("{ROWS}\nreturn quest_rows()"))
            .unwrap();
        assert_eq!(rows, 6, "{fold:?}");
        // No collapse or expand is queued: the player's collapse is left as it was.
        assert!(script.take_quest_log_collapses().is_empty(), "{fold:?}");
    }
}

#[test]
fn an_empty_log_samples_no_quests() {
    let mut script = UiScript::new().unwrap();
    script.set_quest_log(QuestLogState::default());
    assert!(sampled(&script).is_empty());
}
