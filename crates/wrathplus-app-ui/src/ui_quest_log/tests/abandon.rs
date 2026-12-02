use super::*;

/// The live log's shape (a header and its one quest, row 2): the abandon goes out in the
/// chunk's own frame, the row stays until the server's slot clear lands (a read in the same
/// chunk still lists it, and the cleared mark reads ""), and the first feed after the clear
/// drops it; a slot the server fills again lists the quest again, an accept like any other.
#[test]
fn an_abandon_sends_at_once_and_the_row_leaves_on_the_slot_clear() {
    const Q: u32 = 377;
    const SLOT: u8 = 3;
    let (tx, rx) = crossbeam_channel::unbounded();
    let mut app = App::new();
    app.insert_resource(NetCommands(tx));
    app.init_resource::<crate::net::GuidIndex>()
        .init_resource::<NameCache>()
        .init_resource::<Items>()
        .init_resource::<crate::app_core::state::WorldStates>()
        .init_resource::<crate::app_core::chat::ChatLog>()
        .init_resource::<crate::sound::MessageSounds>()
        .init_resource::<crate::ui_quest::QuestLines>();
    let mut log = QuestLog::default();
    let mut t = quest_template(std::array::from_fn(|_| obj(0, 0, 0, 0, "")));
    t.quest_id = Q;
    t.zone_or_sort = 7;
    t.title = "Crime and Punishment".into();
    t.level = 26;
    log.insert_template(t);
    app.insert_resource(log);
    let level = (Field::UnitLevel.span().unwrap().index, 23);
    let store = |id: u32| {
        ObjectStore(ObjectFields::from_pairs(&[
            (quest_id_field(SLOT), id),
            level,
        ]))
    };
    let player = app
        .world_mut()
        .spawn((store(Q), Guid(0x2A), SelfPlayer))
        .id();
    app.insert_non_send_resource(UiScript::new().unwrap());
    app.add_systems(Update, (feed_quest_log, drain_quest_log_abandons).chain());
    let eval = |app: &mut App, lua: &str| {
        app.world_mut()
            .non_send_resource_mut::<UiScript>()
            .eval::<String>(lua)
            .unwrap()
    };
    let removes = |rx: &crossbeam_channel::Receiver<ClientCommand>| {
        rx.try_iter()
            .filter(|c| matches!(c, ClientCommand::QuestlogRemove { .. }))
            .collect::<Vec<_>>()
    };

    app.update();
    let log_rows = "local o = {} for i = 1, GetNumQuestLogEntries() do \
         o[#o + 1] = (GetQuestLogTitle(i)) end return table.concat(o, '|')";
    assert_eq!(eval(&mut app, log_rows), "|Crime and Punishment");
    let same_chunk = eval(
        &mut app,
        "SelectQuestLogEntry(2) SetAbandonQuest() AbandonQuest() \
         return GetAbandonQuestName() .. '/' .. GetNumQuestLogEntries()",
    );
    assert_eq!(
        same_chunk, "/2",
        "the mark clears on the send; the row waits for the server"
    );
    app.update();
    assert!(
        matches!(
            removes(&rx).as_slice(),
            [ClientCommand::QuestlogRemove { slot: SLOT }]
        ),
        "the abandon goes out the next frame"
    );
    assert_eq!(
        eval(&mut app, log_rows),
        "|Crime and Punishment",
        "no reply yet"
    );

    // The server's `SetQuestSlot(slot, 0)` lands: the next feed drops the row and its header.
    app.world_mut().entity_mut(player).insert(store(0));
    app.update();
    assert_eq!(
        eval(&mut app, "return tostring(GetNumQuestLogEntries())"),
        "0"
    );

    // An accept elsewhere fills a slot again: the quest is back, with nothing sent from here.
    app.world_mut().entity_mut(player).insert(store(Q));
    app.update();
    assert_eq!(eval(&mut app, log_rows), "|Crime and Punishment");
    assert!(removes(&rx).is_empty());
}
