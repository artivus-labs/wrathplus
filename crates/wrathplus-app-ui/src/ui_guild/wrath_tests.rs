use super::*;
use crate::guild::GuildState;
use wrathplus_protocol::wrath_events::{WrathDispatch, WrathEventAdapter};

fn dispatch(
    app: &mut App,
    adapter: &mut WrathEventAdapter,
    opcode: u16,
    body: &[u8],
) -> Vec<SessionEvent> {
    let WrathDispatch::Handled { session_events, .. } = adapter.dispatch(opcode, body, 0).unwrap()
    else {
        panic!("{opcode:#x} unhandled")
    };
    crate::net::handlers::dispatch(app.world_mut(), session_events.clone());
    session_events
}

fn roster_body() -> Vec<u8> {
    let mut b = 1u32.to_le_bytes().to_vec();
    b.extend(b"motd\0info\0");
    b.extend(1u32.to_le_bytes());
    // Rank 0: flags, money/day, then six (rights, item limit) tabs.
    for word in [0xf_ffffu32, 50_000, 7, 10, 3, 5, 0, 0, 0, 0, 0, 0, 0, 0] {
        b.extend(word.to_le_bytes());
    }
    b.extend(0x99u64.to_le_bytes());
    b.push(1);
    b.extend(b"Bob\0");
    b.extend(0u32.to_le_bytes());
    b.extend([80, 1, 0]);
    b.extend(12u32.to_le_bytes());
    b.extend(b"pub\0off\0");
    b
}

#[test]
fn the_roster_reaches_the_shared_owner_and_keeps_its_bank_words_and_the_log_is_retained() {
    let mut app = App::new();
    app.init_resource::<GuildState>();
    register(&mut app);
    let mut adapter = WrathEventAdapter::new();
    let events = dispatch(&mut app, &mut adapter, 0x8a, &roster_body());
    let [SessionEvent::GuildRoster(roster), SessionEvent::WrathGuild { .. }] = &events[..] else {
        panic!("{events:?}")
    };
    assert_eq!(roster.rank_rights, [0xf_ffff]);
    assert_eq!(roster.members[0].name, "Bob");
    assert_eq!(roster.members[0].public_note, "pub");
    let native = app.world().resource::<NativeGuild>();
    let rank = native.rank(0).expect("rank 0");
    assert_eq!(
        (rank.money_limit, rank.tabs[0], rank.tabs[1]),
        (50_000, (7, 10), (3, 5))
    );
    assert!(native.rank(1).is_none());
    // `MSG_GUILD_PERMISSIONS` overwrites its rank's row of the same table (`0x5cba2a`-`0x5cbab7`).
    use wrathplus_protocol::wrath_guild_bank::{Permissions, TabPermission};
    let tab = |rights, remaining_items| TabPermission {
        rights,
        remaining_items,
    };
    let mut native = NativeGuild::default();
    native.apply_permissions(&Permissions {
        rank: 1,
        flags: 0x40000,
        money_limit: 0,
        purchased_tabs: 2,
        tabs: [
            tab(3, 4),
            tab(1, 0),
            tab(0, 0),
            tab(0, 0),
            tab(0, 0),
            tab(0, 0),
        ],
    });
    assert_eq!(native.ranks().len(), 2);
    assert_eq!(
        native.rank(1).map(|r| (r.flags, r.tabs[0])),
        Some((0x40000, (3, 4)))
    );

    // An invite and a promote, newest first, as AC writes them.
    let mut log = vec![2u8];
    log.push(3);
    log.extend(0x10u64.to_le_bytes());
    log.extend(0x11u64.to_le_bytes());
    log.push(1);
    log.extend(60u32.to_le_bytes());
    log.push(2);
    log.extend(0x12u64.to_le_bytes());
    log.extend(3600u32.to_le_bytes());
    let events = dispatch(&mut app, &mut adapter, 0x3ff, &log);
    assert!(matches!(&events[..], [SessionEvent::WrathGuild { .. }]));
    let names = |guid: u64| (guid != 0x11).then(|| format!("P{guid:x}"));
    let rows = events_for(&app.world().resource::<NativeGuild>().log, names);
    assert_eq!(rows.len(), 2);
    assert_eq!(
        (
            rows[0].kind,
            rows[0].player1.as_deref(),
            rows[0].player2.as_deref(),
            rows[0].rank.as_deref()
        ),
        (3, Some("P10"), None, Some("R1"))
    );
    assert_eq!(
        (rows[1].kind, rows[1].player2.clone(), rows[1].seconds_ago),
        (2, None, 3600)
    );

    // `GUILD_EVENT_LOG_UPDATE` once per answer, when its last player name lands (`0x5ca460`).
    let (tx, _rx) = crossbeam_channel::unbounded();
    app.insert_resource(NetCommands(tx))
        .init_resource::<NameCache>()
        .insert_resource(State::new(crate::app_core::state::ClientState::InWorld));
    let script = UiScript::new().unwrap();
    script
        .run("n = 0 local f = CreateFrame('Frame') f:RegisterEvent('GUILD_EVENT_LOG_UPDATE') f:SetScript('OnEvent', function() n = n + 1 end)")
        .unwrap();
    app.insert_non_send_resource(script);
    let fired = |app: &mut App, guid: Option<u64>| {
        if let Some(guid) = guid {
            let mut names = app.world_mut().resource_mut::<NameCache>();
            names.insert_player(guid, format!("P{guid:x}"), None);
        }
        app.update();
        let s = app.world().non_send_resource::<UiScript>();
        s.eval::<i64>("return n").unwrap()
    };
    assert_eq!(fired(&mut app, Some(0x10)), 0);
    assert_eq!(fired(&mut app, Some(0x12)), 0, "0x11 is still unnamed");
    assert_eq!(fired(&mut app, Some(0x11)), 1);
    assert_eq!(fired(&mut app, None), 1, "once per answer");
    dispatch(&mut app, &mut adapter, 0x3ff, &log);
    assert_eq!(fired(&mut app, None), 2, "every name cached: at once");
    // A completed NEGATIVE reply has no display name, but must release the log callback.
    app.world_mut()
        .resource_mut::<NameCache>()
        .insert_player(0x11, String::new(), None);
    dispatch(&mut app, &mut adapter, 0x3ff, &log);
    assert_eq!(
        fired(&mut app, None),
        3,
        "negative answer completes the log"
    );
    assert_eq!(fired(&mut app, None), 3, "negative completion fires once");
    dispatch(&mut app, &mut adapter, 0x3ff, &[0]);
    assert_eq!(fired(&mut app, None), 4, "an empty answer still fires");

    crate::net::handlers::dispatch(
        app.world_mut(),
        vec![SessionEvent::Disconnected {
            reason: "test".into(),
            end: wrathplus_protocol::SessionEnd::Lost,
        }],
    );
    let native = app.world().resource::<NativeGuild>();
    assert!(native.rank(0).is_none() && native.log.is_empty());
}

fn events_for(log: &[EventLogEntry], name: impl Fn(u64) -> Option<String>) -> Vec<WrathGuildEvent> {
    events(log, name, |rank| format!("R{rank}"))
}
