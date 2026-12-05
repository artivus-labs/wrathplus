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
        f:RegisterEvent("CLOSE_INBOX_ITEM")
        f:SetScript("OnEvent", function(_, event, text)
            if event == "MAIL_SHOW" then shows = shows + 1; CheckInbox()
            elseif event == "MAIL_CLOSED" then closes = closes + 1
            else
                if event == "MAIL_INBOX_UPDATE" then updates = updates + 1 end
                if event == "MAIL_SUCCESS" or event == "MAIL_FAILED" then
                    -- What the getters answer inside the handler: rows/total, money, COD, items,
                    -- copied rows.
                    local n, total = GetInboxNumItems()
                    local m, c, i, t = 0, 0, 0, 0
                    for k = 1, n do
                        local _, _, _, _, money, cod, _, items, _, _, made = GetInboxHeaderInfo(k)
                        m, c, i, t = m + money, c + cod, i + (items or 0), t + (made and 1 or 0)
                    end
                    text = n .. "/" .. total .. " m" .. m .. " c" .. c .. " i" .. i .. " t" .. t
                end
                seen = seen .. event .. (text and ":" .. text or "") .. " "
            end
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

fn attachment(guid_low: u32) -> wrathplus_protocol::wrath_mail::Attachment {
    wrathplus_protocol::wrath_mail::Attachment {
        slot: (guid_low % 12) as u8,
        guid_low,
        entry: 2589,
        enchantments: [[0; 3]; 7],
        random_property: 0,
        suffix_factor: 0,
        count: 1,
        charges: 0,
        max_durability: 0,
        durability: 0,
        unknown: 0,
    }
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
    let list = SessionEvent::WrathMailList {
        inbox: inbox.clone(),
    };
    crate::net::handlers::dispatch(app.world_mut(), vec![list]);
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
    let row = |id, kind, money, cod, body: &str, guids: &[u32]| {
        let mut mail = inbox.mails[0].clone();
        (mail.id, mail.kind, mail.money, mail.cod) = (id, kind, money, cod);
        mail.body = body.into();
        mail.attachments = guids.iter().map(|&g| attachment(g)).collect();
        mail
    };
    let inbox = wrathplus_protocol::wrath_mail::Inbox {
        total_count: 9,
        mails: vec![
            row(3, 0, 500, 0, "a", &[]),
            row(4, 0, 0, 100, "b", &[0x40, 0x41]),
            row(5, 0, 0, 0, "c", &[]),
            row(6, 0, 0, 0, "d", &[]),
            row(7, 0, 0, 0, "e", &[]),
            row(9, 0, 0, 0, "f", &[0x40]),
            // An auction notice holding only money: its take purges it.
            row(11, 2, 300, 0, "", &[]),
            // No body and no template: its last item's take purges it.
            row(12, 0, 0, 0, "", &[0x42]),
        ],
    };
    // A known template, so the attachments ask nothing.
    app.world_mut()
        .resource_mut::<Items>()
        .insert_template(2589, Some(crate::items::test_template("Linen Cloth")));
    crate::net::handlers::dispatch(app.world_mut(), vec![SessionEvent::WrathMailList { inbox }]);
    app.update();
    // `SMSG_SEND_MAIL_RESULT` (`0x5717b0`), one row per arm: the line, a sent mail's compose
    // reset, the helper's local change with `CLOSE_INBOX_ITEM` (a purge) and `MAIL_INBOX_UPDATE`
    // (`0x56f770`, `0x56f8d0`, `0x56dc70`, `0x56dc20`), then `MAIL_SUCCESS` or `MAIL_FAILED`; a
    // purge sends `CMSG_MAIL_DELETE`, and nothing re-lists.
    number(&mut app, "seen = ''; return 0");
    for (id, action, error, tail, want, delete) in [
        (
            1u32,
            0u32,
            0u32,
            &[][..],
            "UI_INFO_MESSAGE:sent MAIL_SEND_SUCCESS MAIL_SUCCESS:8/9 m800 c100 i4 t0 ",
            None,
        ),
        (
            2,
            0,
            4,
            &[],
            "UI_ERROR_MESSAGE:nf MAIL_FAILED:8/9 m800 c100 i4 t0 ",
            None,
        ),
        (
            3,
            1,
            0,
            &[],
            "MAIL_INBOX_UPDATE MAIL_SUCCESS:8/9 m300 c100 i4 t0 ",
            None,
        ),
        (
            4,
            2,
            0,
            &[0x40, 1],
            "MAIL_INBOX_UPDATE MAIL_SUCCESS:8/9 m300 c0 i3 t0 ",
            None,
        ),
        (
            5,
            3,
            0,
            &[],
            "MAIL_INBOX_UPDATE MAIL_SUCCESS:7/8 m300 c0 i3 t0 ",
            None,
        ),
        (
            6,
            4,
            0,
            &[],
            "MAIL_INBOX_UPDATE MAIL_SUCCESS:6/7 m300 c0 i3 t0 ",
            None,
        ),
        (
            7,
            5,
            0,
            &[],
            "MAIL_INBOX_UPDATE MAIL_SUCCESS:6/7 m300 c0 i3 t1 ",
            None,
        ),
        // A take into full bags: the equip-error table's line, then the failure, row untouched.
        (4, 2, 1, &[50], "MAIL_FAILED:6/7 m300 c0 i3 t1 ", None),
        (
            9,
            2,
            21,
            &[0x40, 1],
            "UI_ERROR_MESSAGE:exp MAIL_INBOX_UPDATE MAIL_FAILED:6/7 m300 c0 i2 t1 ",
            None,
        ),
        (10, 0, 20, &[], "MAIL_FAILED:6/7 m300 c0 i2 t1 ", None),
        (
            11,
            1,
            0,
            &[],
            "CLOSE_INBOX_ITEM:5 MAIL_INBOX_UPDATE MAIL_SUCCESS:6/7 m0 c0 i2 t1 ",
            Some(2),
        ),
        // The purge's own delete result takes the row away.
        (
            11,
            4,
            0,
            &[],
            "MAIL_INBOX_UPDATE MAIL_SUCCESS:5/6 m0 c0 i2 t1 ",
            None,
        ),
        (
            12,
            2,
            0,
            &[0x42, 1],
            "CLOSE_INBOX_ITEM:5 MAIL_INBOX_UPDATE MAIL_SUCCESS:5/6 m0 c0 i1 t1 ",
            Some(3),
        ),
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
        assert_eq!(seen, want, "mail {id} action {action}");
        // Nothing re-lists; a purge delete's last word is 2 on the money leg (`0x56f85c`), 3 on
        // the item's (`0x56fa00`).
        let sent: Vec<_> = rx.try_iter().collect();
        use wrathplus_protocol::wrath_mail_mutations::Command::Delete;
        let deleted = matches!(sent[..], [ClientCommand::NativeMailMutation(
            Delete { mailbox, mail_id, template }
        )] if mailbox == MAILBOX + 1 && mail_id == id && Some(template) == delete);
        assert!(
            deleted == delete.is_some() && sent.len() == usize::from(delete.is_some()),
            "mail {id}: {sent:?}"
        );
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
