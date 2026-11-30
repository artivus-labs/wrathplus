//! `Quests.list()` and `Quests.text()` against the client's real quest-log bindings: a collapsed
//! header hides its quests from `GetNumQuestLogEntries()`, not from the agent, and reading them
//! leaves the player's collapse as it was. The goal runner's quest facts follow. The log is laid
//! out as `state_summary_tests`' is, with objective lines and detail panes added.

use super::quest_tests::quests;
use super::state_summary_tests::header;
use wrathplus_ui::script::{
    QuestLogDetail, QuestLogEntryView, QuestLogObjectiveView, QuestLogState, UiScript,
};

/// A quest with one objective line, finished or not, and the log's objectives paragraph.
fn quest(id: u32, title: &str, line: (&str, bool), folded_under: u32) -> QuestLogEntryView {
    QuestLogEntryView {
        quest_id: id,
        title: title.into(),
        level: 5,
        complete: i32::from(line.1),
        folded_under,
        objectives: vec![QuestLogObjectiveView {
            text: line.0.into(),
            kind: "monster".into(),
            finished: line.1,
            ..Default::default()
        }],
        detail: Some(QuestLogDetail {
            objectives_text: format!("Do {title}."),
            ..Default::default()
        }),
        ..Default::default()
    }
}

type Zone<'a> = (&'a str, &'a [(u32, &'a str, (&'a str, bool))]);

/// The zones as the client stores them: visible rows first, then the quests of each header in
/// `fold` (1-based among the headers), folded.
fn log(zones: &[Zone], fold: &[u32]) -> QuestLogState {
    let (mut visible, mut folded, mut num_quests) = (Vec::new(), Vec::new(), 0);
    for (h, (zone, quests)) in (1..).zip(zones) {
        let collapsed = fold.contains(&h);
        visible.push(header(zone, collapsed));
        for &(id, title, line) in *quests {
            num_quests += 1;
            if collapsed {
                folded.push(quest(id, title, line, h));
            } else {
                visible.push(quest(id, title, line, 0));
            }
        }
    }
    visible.extend(folded);
    QuestLogState {
        entries: visible,
        num_quests,
    }
}

const TWO_ZONES: &[Zone] = &[
    (
        "Elwynn Forest",
        &[
            (783, "A Threat Within", ("Marshal McBride spoken to", false)),
            (
                7,
                "Kobold Camp Cleanup",
                ("Kobold Vermin slain: 10/10", true),
            ),
        ],
    ),
    (
        "Westfall",
        &[(184, "Furlbrow's Deed", ("Farmer Furlbrow found", false))],
    ),
];

/// `Quests.list()` as `id title complete objective:done`, sorted by id (a fold moves rows).
fn listed(script: &UiScript) -> Vec<String> {
    let joined: String = script
        .eval(
            "local out = {} for _, q in ipairs(Quests.list()) do \
               local o = q.objectives[1] \
               out[#out + 1] = q.id .. ' ' .. q.title .. ' ' .. tostring(q.complete) .. ' ' \
                 .. #q.objectives .. ':' .. o.text .. ':' .. tostring(o.done) \
             end return table.concat(out, '|')",
        )
        .unwrap();
    let mut out: Vec<String> = joined.split('|').map(str::to_owned).collect();
    out.sort_by_key(|q| q.split(' ').next().unwrap().parse::<u32>().unwrap_or(0));
    out
}

#[test]
fn a_collapsed_header_keeps_its_quests_in_the_list() {
    let mut script = quests();
    let expected = [
        "7 Kobold Camp Cleanup true 1:Kobold Vermin slain: 10/10:true",
        "184 Furlbrow's Deed false 1:Farmer Furlbrow found:false",
        "783 A Threat Within false 1:Marshal McBride spoken to:false",
    ];
    for fold in [&[][..], &[1], &[2], &[1, 2]] {
        script.set_quest_log(log(TWO_ZONES, fold));
        assert_eq!(listed(&script), expected, "headers collapsed: {fold:?}");
        // The read leaves the player's collapse as it was: no collapse or expand is queued.
        assert!(script.take_quest_log_collapses().is_empty(), "{fold:?}");
    }
    // The fold really hides the rows from GetNumQuestLogEntries: the list reads past it.
    script.set_quest_log(log(TWO_ZONES, &[1, 2]));
    assert_eq!(
        script
            .eval::<(i64, i64)>("return GetNumQuestLogEntries()")
            .unwrap(),
        (2, 3)
    );
    script.set_quest_log(QuestLogState::default());
    assert_eq!(script.eval::<i64>("return #Quests.list()").unwrap(), 0);
}

#[test]
fn text_finds_a_folded_quest_and_puts_the_selection_back() {
    let mut script = quests();
    script.set_quest_log(log(TWO_ZONES, &[2]));
    // Row 2 is A Threat Within, visible; Furlbrow's Deed is folded at row 5.
    script.run("SelectQuestLogEntry(2)").unwrap();
    assert_eq!(
        script
            .eval::<(String, i64)>("return Quests.text(184), GetQuestLogSelection()")
            .unwrap(),
        ("Do Furlbrow's Deed.".to_string(), 2)
    );
    assert!(script.take_quest_log_collapses().is_empty());
}

/// The goal runner plans from `Quests.list()`: a quest under a collapsed header is still work
/// to do, and a finished one there is still to be handed in.
#[test]
fn the_goal_facts_see_the_quests_under_a_collapsed_header() {
    let mut script = quests();
    let facts = |script: &UiScript| -> (bool, bool) {
        script
            .eval("local f = Goals.facts() return f.objectives_open, f.quest_ready")
            .unwrap()
    };
    let open: &[Zone] = &[
        ("Elwynn Forest", &[]),
        (
            "Westfall",
            &[(184, "Furlbrow's Deed", ("Farmer Furlbrow found", false))],
        ),
    ];
    let ready: &[Zone] = &[(
        "Elwynn Forest",
        &[(
            7,
            "Kobold Camp Cleanup",
            ("Kobold Vermin slain: 10/10", true),
        )],
    )];
    for fold in [&[][..], &[1], &[2], &[1, 2]] {
        script.set_quest_log(log(open, fold));
        assert_eq!(facts(&script), (true, false), "open, collapsed: {fold:?}");
    }
    for fold in [&[][..], &[1]] {
        script.set_quest_log(log(ready, fold));
        assert_eq!(facts(&script), (false, true), "ready, collapsed: {fold:?}");
    }
    assert!(script.take_quest_log_collapses().is_empty());
}
