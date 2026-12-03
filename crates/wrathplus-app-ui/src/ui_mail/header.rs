//! A native row's `GetInboxHeaderInfo` (`0x56e520`) and `GetInboxText` (`0x570bd0`) answers, from
//! the row the list handler (`0x571c50`) stores.
use super::*;
use crate::go_templates::GameObjectTemplates;
use wrathplus_protocol::types::mail_message_type as kind;
use wrathplus_protocol::wrath_mail::Mail;
use wrathplus_ui::script::WrathMailAttachment;

/// The `ItemDisplayInfo.dbc` row whose icon a mail of two or more stacks shows (`0x56e637`).
const MULTI_ITEM_DISPLAY: u32 = 7913;

/// The tables a header reads beyond the item and name caches; `None` where the feed has none.
#[derive(Clone, Copy)]
pub(super) struct RowCatalogs<'a> {
    pub houses: Option<&'a crate::ui_auction::AuctionHouses>,
    pub stationery: Option<&'a wrathplus_formats::StationeryCatalog>,
    pub objects: Option<&'a GameObjectTemplates>,
    pub templates: Option<&'a wrathplus_formats::MailTemplateCatalog>,
    /// The `$`-macro subject `0x579590` expands a letter against: the active player (`0x4d3790`).
    pub macros: Option<&'a crate::npc_text::MacroContext<'a>>,
}

#[cfg(test)]
impl RowCatalogs<'_> {
    pub const NONE: Self = Self {
        houses: None,
        stationery: None,
        objects: None,
        templates: None,
        macros: None,
    };
}

/// The caches a header asks, and the VM's `GlobalStrings.lua`.
pub(super) struct Caches<'a> {
    pub items: &'a Items,
    pub icons: Option<&'a ItemDisplays>,
    pub names: &'a NameCache,
    pub commands: &'a NetCommands,
    pub get_text: &'a dyn Fn(&str) -> Option<String>,
}

/// `0x56d960` by message type; a cache still asking answers nil (`pushstring(NULL)`).
pub(super) fn sender(row: &Mail, c: &Caches, cat: RowCatalogs) -> Option<String> {
    let gm = row.stationery == STATIONERY_GM;
    match row.kind {
        kind::NORMAL | kind::CALENDAR if gm => (c.get_text)("GM_EMAIL_NAME"),
        kind::NORMAL | kind::CALENDAR => c
            .names
            .resolve(sender_guid(row), c.commands)
            .map(str::to_owned),
        kind::AUCTION => cat.houses?.0.get(row.sender as u32).map(|h| h.name.clone()),
        kind::CREATURE => c
            .names
            .resolve_creature(row.sender as u32, 0, c.commands)
            .map(str::to_owned),
        kind::GAMEOBJECT => object_name(cat.objects?, row.sender as u32, c.commands),
        _ => None,
    }
}

/// The player guid `0x56d960` names (`+0x8`): a player's mail carries it, a calendar notice's
/// subject leads with it, and every other kind has none.
pub(super) fn sender_guid(row: &Mail) -> u64 {
    match row.kind {
        kind::NORMAL => row.sender,
        kind::CALENDAR => calendar_subject(&row.subject).0,
        _ => 0,
    }
}

/// A calendar notice's `<remover guid>:<title>` subject (AzerothCore `BuildCalendarMailSubject`):
/// the decimal guid (`0x76fa50`) up to the first ':' (`0x76e6e0`), and the title after it.
fn calendar_subject(subject: &str) -> (u64, &str) {
    let (guid, title) = subject.split_once(':').unwrap_or((subject, ""));
    let digits = guid.bytes().take_while(u8::is_ascii_digit).count();
    (guid[..digits].parse().unwrap_or(0), title)
}

/// `0x56f520`'s calendar half: the title through `CALENDAR_INVITE_REMOVED_MAIL_SUBJECT` (flags &
/// 0x100) or `CALENDAR_EVENT_REMOVED_MAIL_SUBJECT`; blank when the string is (`0x56f588`).
pub(super) fn calendar_notice_subject(row: &Mail, c: &Caches) -> String {
    let key = if row.checked & 0x100 != 0 {
        "CALENDAR_INVITE_REMOVED_MAIL_SUBJECT"
    } else {
        "CALENDAR_EVENT_REMOVED_MAIL_SUBJECT"
    };
    (c.get_text)(key)
        .map(|format| format.replace("%s", calendar_subject(&row.subject).1))
        .unwrap_or_default()
}

/// A game object's template name by entry (`0x67bd40`), asked once on a miss.
pub(super) fn object_name(
    objects: &GameObjectTemplates,
    entry: u32,
    commands: &NetCommands,
) -> Option<String> {
    objects.request_entry(entry, 0, commands);
    objects.get_entry(entry).map(|t| t.name.clone())
}

/// `0x56d240` and `0x56e5a2`: only a slot with an item counts; two or more show the crate, one its
/// item's icon (nil while the template loads). AzerothCore never sends the package id (`+0x2054`)
/// whose branch runs first.
pub(super) fn stacks(
    attachments: &[WrathMailAttachment],
    icons: Option<&ItemDisplays>,
) -> (u32, Option<String>) {
    let stacks: Vec<_> = attachments.iter().filter(|a| a.entry != 0).collect();
    let icon = match stacks[..] {
        [] => None,
        [one] => one.texture.clone(),
        _ => crate::ui_items::item_icon(icons, MULTI_ITEM_DISPLAY),
    };
    (stacks.len() as u32, icon)
}

/// `0x56e6cb`: the stationery row's item icon; nil when the row or the item's template is missing.
pub(super) fn stationery_icon(id: u32, c: &Caches, cat: RowCatalogs) -> Option<String> {
    let row = cat.stationery?.rows().iter().find(|r| r.id == id)?;
    let template = c.items.template(row.item, 0, c.commands)?;
    crate::ui_items::item_icon(c.icons, template.display_info_id)
}

/// `0x56e77b`: a COD payment's subject is `COD_PAYMENT` over the stored subject, applied last.
pub(super) fn cod_subject(checked: u32, subject: String, c: &Caches) -> String {
    let format = (checked & net::CHECKED_COD_PAYMENT != 0)
        .then(|| (c.get_text)("COD_PAYMENT"))
        .flatten();
    match format {
        Some(format) => format.replace("%s", &subject),
        None => subject,
    }
}

/// `GetInboxText`'s text (`0x570c56`): an auction notice's is nil (its text is the invoice's
/// bookkeeping), a player's or calendar notice's as stored, a creature's or game object's through
/// the `$`-expander (`0x570d69`); an empty body is the template's, expanded (`0x570da3`), else nil.
/// Labelled, not built: a calendar notice's `CALENDAR_*_MAIL_BODY` over sender, title and the date
/// `0x5b7e50` formats.
pub(super) fn body(row: &Mail, cat: RowCatalogs) -> Option<String> {
    let expand = |text: &str| match cat.macros {
        Some(macros) => crate::npc_text::substitute(text, macros),
        None => text.to_owned(),
    };
    if row.body.is_empty() {
        return Some(expand(&cat.templates?.get(row.template_id)?.body));
    }
    match row.kind {
        kind::AUCTION => None,
        kind::NORMAL | kind::CALENDAR => Some(row.body.clone()),
        _ => Some(expand(&row.body)),
    }
}

/// `0x572147`: a template mail's subject is its row's, even an empty one, over any rewrite.
pub(super) fn template_subject(row: &Mail, subject: String, cat: RowCatalogs) -> String {
    match cat.templates.and_then(|t| t.get(row.template_id)) {
        Some(template) => template.subject.clone(),
        None => subject,
    }
}

/// `0x570e54`: the letter has text, was never copied, and is neither on GM stationery, a calendar
/// notice nor an auction notice without an invoice.
pub(super) fn is_takeable(row: &Mail, is_invoice: bool) -> bool {
    (!row.body.is_empty() || row.template_id != 0)
        && row.checked & CHECKED_COPIED == 0
        && row.stationery != STATIONERY_GM
        && row.kind != kind::CALENDAR
        && (row.kind != kind::AUCTION || is_invoice)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui_mail::wrath::snapshot;
    use wrathplus_protocol::types::mail_message_type;

    /// `0x56e520`'s sender, returned and canReply: an auction notice names its house, GM stationery
    /// names `GM_EMAIL_NAME` and cannot be answered, and a returned player's mail still can.
    #[test]
    fn the_inbox_header_names_houses_and_gms_and_replies_as_12340() {
        use wrathplus_protocol::wrath_mail::{Attachment, Inbox, Mail};
        let (tx, _rx) = crossbeam_channel::unbounded();
        let commands = NetCommands(tx);
        let mail_of = |kind: u8, sender: u64, stationery: u32, checked: u32| Mail {
            id: 1,
            kind,
            sender,
            cod: 0,
            unknown: 0,
            stationery,
            money: 0,
            checked,
            expire_days: 1.0,
            template_id: 0,
            subject: String::new(),
            body: String::new(),
            attachments: Vec::new(),
        };
        let mut mail = MailOpen {
            mailbox: Some(42),
            ..Default::default()
        };
        let stack = |slot, entry| Attachment {
            slot,
            guid_low: 1,
            entry,
            enchantments: [[0; 3]; 7],
            random_property: 0,
            suffix_factor: 0,
            count: 4,
            charges: 0,
            max_durability: 0,
            durability: 0,
            unknown: 0,
        };
        let mut cod = mail_of(mail_message_type::NORMAL, 12, 41, 0x8);
        cod.subject = "Sword".into();
        // Two stacks and a ghost whose item row is gone (entry 0); then a ghost before one stack.
        let mut crate_mail = mail_of(mail_message_type::NORMAL, 12, STATIONERY_GM, 0);
        crate_mail.attachments = vec![stack(0, 0), stack(3, 2589), stack(5, 2590)];
        let mut one = mail_of(mail_message_type::NORMAL, 12, 41, 0);
        one.attachments = vec![stack(0, 0), stack(2, 2589)];
        // AzerothCore's calendar notice: the event id as sender, `<remover guid>:<title>`.
        let mut calendar = mail_of(mail_message_type::CALENDAR, 77, 41, 0);
        calendar.subject = "66:Raid Night".into();
        let mut template = mail_of(mail_message_type::CREATURE, 3962, 41, 0);
        (template.template_id, template.subject) = (9, "raw".into());
        mail.wrath_inbox = Some(Inbox {
            total_count: 10,
            mails: vec![
                mail_of(mail_message_type::AUCTION, 2, 62, 0),
                mail_of(mail_message_type::NORMAL, 12, STATIONERY_GM, 0),
                mail_of(mail_message_type::NORMAL, 12, 41, 0x200),
                mail_of(mail_message_type::CREATURE, 3962, 41, 0),
                mail_of(mail_message_type::GAMEOBJECT, 1731, 41, 0),
                cod,
                crate_mail,
                one,
                calendar,
                template,
            ],
        });
        let rows = &mut mail.wrath_inbox.as_mut().unwrap().mails;
        for (i, body) in [
            (0, "notice"),
            (1, "Welcome"),
            (2, "Back to you"),
            (3, "Hello $N"),
            (5, "Pay up"),
            (8, "1234"),
        ] {
            rows[i].body = body.into();
        }
        rows[2].checked |= CHECKED_COPIED;
        let mut names = NameCache::default();
        names.insert_player(66, "Remover".into(), None);
        names.insert_creature(
            3962,
            Some(crate::names::CreatureRecord {
                name: "Haljan Oakheart".into(),
                subname: None,
                creature_type: 7,
                pet_family: 0,
                rank: 0,
                type_flags: 0,
                civilian: false,
                racial_leader: false,
                display_id: 0,
                modifiers: None,
            }),
        );
        let mut items = Items::default();
        let mut template = crate::items::test_template("Linen Cloth");
        template.display_info_id = 7798;
        items.insert_template(2589, Some(template.clone()));
        items.insert_template(9311, Some(template));
        let paper = |id, item, texture: &str| wrathplus_formats::StationeryRow {
            id,
            item,
            texture: texture.into(),
            flags: 0,
        };
        let stationery = wrathplus_formats::StationeryCatalog::from_rows(vec![
            paper(41, 9311, "STATIONERYTEST"),
            paper(61, 18154, "GMSTATIONERY"),
        ]);
        let mut objects = crate::go_templates::GameObjectTemplates::default();
        objects.insert(1731, 19, "Mailbox".into(), &[0; 24]);
        let icon = |path: &str| wrathplus_formats::ItemDisplay {
            icon: Some(path.into()),
            ..Default::default()
        };
        let icons =
            ItemDisplays::icons_for_tests(wrathplus_formats::ItemDisplayCatalog::from_displays(
                [(7798, icon("NOTE")), (7913, icon("CRATE"))].into(),
            ));
        let house = wrathplus_formats::AuctionHouseInfo {
            faction: 0,
            deposit_percent: 15,
            cut_percent: 5,
            name: "Alliance Auction House".into(),
        };
        let houses = crate::ui_auction::AuctionHouses(
            wrathplus_formats::AuctionHouseCatalog::from_rows([(2, house)].into()),
        );
        let text = |key: &str| match key {
            "GM_EMAIL_NAME" => Some("Game Master".into()),
            "COD_PAYMENT" => Some("COD<%s>".into()),
            "CALENDAR_EVENT_REMOVED_MAIL_SUBJECT" => Some("Event cancelled: %s".into()),
            _ => None,
        };
        let templates = wrathplus_formats::MailTemplateCatalog::from_rows(
            [(
                9,
                wrathplus_formats::MailTemplate {
                    subject: "Learn to Ride".into(),
                    body: "Good $gSir:Lady; $n,".into(),
                },
            )]
            .into(),
        );
        let player = crate::npc_text::Subject {
            name: "Thrall".into(),
            race: 2,
            class: 7,
            gender: 0,
        };
        let states = crate::app_core::state::WorldStates::default();
        let macros = crate::npc_text::MacroContext {
            subject: Some(&player),
            states: &states,
        };
        let view = snapshot(
            &mail,
            &items,
            Some(&icons),
            &names,
            &commands,
            crate::items::RollCatalogs::NONE,
            Some(80),
            &text,
            RowCatalogs {
                houses: Some(&houses),
                stationery: Some(&stationery),
                objects: Some(&objects),
                templates: Some(&templates),
                macros: Some(&macros),
            },
        )
        .unwrap();
        let h = |i: usize| &view.rows[i].header;
        assert_eq!(h(0).sender.as_deref(), Some("Alliance Auction House"));
        assert_eq!(
            (h(1).sender.as_deref(), h(1).can_reply),
            (Some("Game Master"), false)
        );
        assert_eq!((h(2).was_returned, h(2).can_reply), (true, true));
        // `0x56d960`: a creature or a game object by its template entry.
        assert_eq!(h(3).sender.as_deref(), Some("Haljan Oakheart"));
        assert_eq!(h(4).sender.as_deref(), Some("Mailbox"));
        // `0x56e6cb`: the stationery's item icon, nil while the GM paper's item is unknown.
        assert_eq!(
            (
                h(2).stationery_icon.as_deref(),
                h(1).stationery_icon.as_deref()
            ),
            (Some("NOTE"), None)
        );
        assert_eq!(h(5).subject, "COD<Sword>");
        // `0x56d240` counts the stacks with an item; two or more show display 7913's crate.
        assert_eq!(
            (h(6).item_count, h(6).package_icon.as_deref()),
            (2, Some("CRATE"))
        );
        assert_eq!(
            (h(7).item_count, h(7).package_icon.as_deref()),
            (1, Some("NOTE"))
        );
        // `0x570c56`: an auction notice's text and an empty body are nil.
        let body = |i: usize| h(i).body.as_deref();
        assert_eq!(
            [body(0), body(2), body(4), body(5)],
            [None, Some("Back to you"), None, Some("Pay up")]
        );
        // `0x570e54`: text, and not copied, GM stationery, calendar or a notice without invoice.
        assert_eq!(
            [0, 1, 2, 5, 8, 9].map(|i| h(i).is_takeable),
            [false, false, false, true, false, true]
        );
        // `0x570e15`: each row's own stationery texture, nil for a stationery the table lacks.
        assert_eq!(
            [0, 1, 2].map(|i| h(i).stationery_texture.as_deref()),
            [None, Some("GMSTATIONERY"), Some("STATIONERYTEST")]
        );
        // `0x5720fe`: a calendar notice's sender is the guid its subject leads with, and the title
        // goes through `CALENDAR_EVENT_REMOVED_MAIL_SUBJECT` (`0x56f53e`).
        assert_eq!(
            (h(8).sender.as_deref(), h(8).subject.as_str()),
            (Some("Remover"), "Event cancelled: Raid Night")
        );
        assert_eq!(view.rows[8].sender_guid, 66);
        // `0x570d69`, `0x572147`, `0x570da3`: a creature's text through the `$`-expander, and a
        // template mail's subject and body from `MailTemplate.dbc`.
        assert_eq!(body(3), Some("Hello Thrall"));
        assert_eq!(
            (h(9).subject.as_str(), body(9)),
            ("Learn to Ride", Some("Good Sir Thrall,"))
        );
    }
}
