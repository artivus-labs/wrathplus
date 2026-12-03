//! Server open → real dispatcher → feed → Lua → list/read producers, without a socket.
use super::*;
use wrathplus_protocol::wrath_events::{WrathDispatch, WrathEventAdapter};
use wrathplus_protocol::{SessionEnd, SessionEvent};

fn fixture() -> (App, crossbeam_channel::Receiver<ClientCommand>) {
    let (tx, rx) = crossbeam_channel::unbounded();
    let mut app = App::new();
    app.init_resource::<MailOpen>()
        .init_resource::<MailPending>()
        .init_resource::<crate::ui_items::EquipErrors>()
        .init_resource::<crate::net::GuidIndex>()
        .init_resource::<Items>()
        .init_resource::<NameCache>()
        .init_resource::<crate::app_core::chat::ChatLog>()
        .init_resource::<crate::sound::MessageSounds>()
        .insert_resource(Time::<()>::default())
        .insert_resource(NetCommands(tx))
        .add_systems(Update, (feed_mail, drain_mail).chain());
    net::register(&mut app);
    let script = UiScript::new().unwrap();
    script
        .run(
            r#"
        shows, closes, updates, seen = 0, 0, 0, ""
        ERR_MAIL_SENT, ERR_MAIL_TARGET_NOT_FOUND, ERR_MAIL_ATTACHMENT_EXPIRED = "sent", "nf", "exp"
        local f = CreateFrame("Frame")
        for _, e in ipairs({ "MAIL_SHOW", "MAIL_CLOSED", "MAIL_INBOX_UPDATE", "MAIL_SUCCESS",
                             "MAIL_FAILED", "MAIL_SEND_SUCCESS", "UI_INFO_MESSAGE",
                             "UI_ERROR_MESSAGE" }) do f:RegisterEvent(e) end
        f:SetScript("OnEvent", function(_, event, text)
            if event == "MAIL_SHOW" then shows = shows + 1; CheckInbox()
            elseif event == "MAIL_CLOSED" then closes = closes + 1
            elseif event == "MAIL_INBOX_UPDATE" then updates = updates + 1
            else seen = seen .. event .. (text and ":" .. text or "") .. " " end
        end)
    "#,
        )
        .unwrap();
    app.insert_non_send_resource(script);
    (app, rx)
}

fn show(app: &mut App, guid: u64) {
    let result = WrathEventAdapter::new()
        .dispatch(0x297, &guid.to_le_bytes(), 0)
        .unwrap();
    let WrathDispatch::Handled { session_events, .. } = result else {
        panic!("show not decoded")
    };
    crate::net::handlers::dispatch(app.world_mut(), session_events);
    app.update();
}

fn number(app: &mut App, expression: &str) -> i64 {
    app.world_mut()
        .non_send_resource_mut::<UiScript>()
        .eval(expression)
        .unwrap()
}

#[test]
fn server_mailbox_open_dispatches_through_feed_list_read_and_close() {
    const MAILBOX: u64 = 0xF130_0070_2A00_0042;
    let (mut app, rx) = fixture();
    show(&mut app, MAILBOX);
    assert_eq!(number(&mut app, "return shows"), 1);
    assert!(matches!(
        rx.try_recv(),
        Ok(ClientCommand::GetMailList { mailbox: MAILBOX })
    ));
    assert!(rx.is_empty());
    let inbox = wrathplus_protocol::wrath_mail::Inbox {
        total_count: 1,
        mails: vec![wrathplus_protocol::wrath_mail::Mail {
            id: 77,
            kind: 0,
            sender: 0,
            cod: 0,
            unknown: 0,
            stationery: 41,
            money: 0,
            checked: 0,
            expire_days: 30.0,
            template_id: 0,
            subject: "subject".into(),
            body: "inline letter".into(),
            attachments: vec![],
        }],
    };
    crate::net::handlers::dispatch(app.world_mut(), vec![SessionEvent::WrathMailList { inbox }]);
    app.update();
    assert_eq!(number(&mut app, "return updates"), 1);
    app.world_mut()
        .non_send_resource_mut::<UiScript>()
        .run(r#"assert(GetInboxNumItems() == 1); assert(GetInboxText(1) == "inline letter")"#)
        .unwrap();
    app.update();
    assert!(matches!(
        rx.try_recv(),
        Ok(ClientCommand::NativeMailMutation(
            wrathplus_protocol::wrath_mail_mutations::Command::MarkRead {
                mailbox: MAILBOX,
                mail_id: 77
            }
        ))
    ));
    // Re-show retains rows and respects CheckInbox's throttle.
    show(&mut app, MAILBOX);
    assert_eq!(number(&mut app, "return shows"), 2);
    assert_eq!(number(&mut app, "return GetInboxNumItems()"), 1);
    assert!(rx.is_empty());
    // Switching mailbox drops the prior inbox and throttle, then lists the new GUID.
    show(&mut app, MAILBOX + 1);
    assert!(
        matches!(rx.try_recv(), Ok(ClientCommand::GetMailList { mailbox }) if mailbox == MAILBOX + 1)
    );
    assert_eq!(number(&mut app, "return GetInboxNumItems()"), 0);
    // `SMSG_SEND_MAIL_RESULT` (`0x5717b0`), one row per arm: the line, a sent mail's compose
    // reset, then `MAIL_SUCCESS` or `MAIL_FAILED` for every action; a done take, return, delete
    // or copy, and an expired attachment, re-list the inbox.
    number(&mut app, "seen = ''; return 0");
    for (id, action, error, tail, want, relists) in [
        (
            1u32,
            0u32,
            0u32,
            &[][..],
            "UI_INFO_MESSAGE:sent MAIL_SEND_SUCCESS MAIL_SUCCESS ",
            false,
        ),
        (2, 0, 4, &[], "UI_ERROR_MESSAGE:nf MAIL_FAILED ", false),
        (3, 1, 0, &[], "MAIL_SUCCESS ", true),
        (4, 2, 0, &[0x40, 1], "MAIL_SUCCESS ", true),
        (5, 3, 0, &[], "MAIL_SUCCESS ", true),
        (6, 4, 0, &[], "MAIL_SUCCESS ", true),
        (7, 5, 0, &[], "MAIL_SUCCESS ", true),
        // A take into full bags: the equip-error table's line, then the failure.
        (8, 2, 1, &[50], "MAIL_FAILED ", false),
        (
            9,
            2,
            21,
            &[0x40, 1],
            "UI_ERROR_MESSAGE:exp MAIL_FAILED ",
            true,
        ),
        (10, 0, 20, &[], "MAIL_FAILED ", false),
    ] {
        let mut body = Vec::new();
        for word in [id, action, error].iter().chain(tail) {
            body.extend(word.to_le_bytes());
        }
        let WrathDispatch::Handled { session_events, .. } =
            WrathEventAdapter::new().dispatch(0x239, &body, 0).unwrap()
        else {
            panic!("mail result not decoded")
        };
        crate::net::handlers::dispatch(app.world_mut(), session_events);
        app.update();
        let seen: String = app
            .world_mut()
            .non_send_resource_mut::<UiScript>()
            .eval("local s = seen; seen = ''; return s")
            .unwrap();
        assert_eq!(seen, want, "mail {id}");
        let relisted = matches!(rx.try_recv(), Ok(ClientCommand::GetMailList { .. }));
        assert_eq!(relisted, relists, "mail {id}");
        assert!(rx.is_empty(), "mail {id}");
    }
    let equip = &app.world().resource::<crate::ui_items::EquipErrors>().0;
    assert_eq!(equip.iter().map(|e| e.reason).collect::<Vec<_>>(), [50]);
    app.world_mut()
        .non_send_resource_mut::<UiScript>()
        .run("CloseMail()")
        .unwrap();
    app.update();
    app.update();
    assert_eq!(number(&mut app, "return closes"), 1);
    assert!(app.world().resource::<MailOpen>().mailbox.is_none());
    crate::net::handlers::dispatch(
        app.world_mut(),
        vec![SessionEvent::Disconnected {
            reason: "test".into(),
            end: SessionEnd::Lost,
        }],
    );
    assert!(app.world().resource::<MailOpen>().wrath_inbox.is_none());
}
