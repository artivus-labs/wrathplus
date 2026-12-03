use super::*;
use wrathplus_protocol::wrath_guild_bank::Slot;
use wrathplus_protocol::wrath_guild_bank_log::Entry;
use wrathplus_protocol::wrath_guild_bank_text::Text;
use wrathplus_ui::script::ScriptValue;

fn dbg(command: Option<ClientCommand>) -> String {
    format!("{command:?}")
}

fn item(count: u32) -> Item {
    Item {
        flags: 0,
        random_property: 0,
        random_property_seed: None,
        count,
        enchantment: 0,
        charges: 0,
        sockets: Vec::new(),
    }
}

fn list(tab: u8, full_update: u8, slots: Vec<(u8, u32, u32)>) -> Packet {
    Packet::Contents(Contents {
        money: 5_000,
        tab,
        remaining_withdrawals: 3,
        full_update,
        tab_info: (tab == 0 && full_update != 0).then(|| {
            vec![TabInfo {
                name: b"Mats".to_vec(),
                icon: b"INV_Box_01".to_vec(),
            }]
        }),
        slots: slots
            .into_iter()
            .map(|(slot, item_id, count)| Slot {
                slot,
                item_id,
                item: (item_id != 0).then(|| item(count)),
            })
            .collect(),
    })
}

#[test]
fn lists_fill_tabs_and_slots_and_partial_updates_patch_them() {
    let mut bank = GuildBank::default();
    apply(&mut bank, list(0, 1, vec![(0, 100, 5), (3, 200, 1)]), false);
    assert!(!bank.open, "a list nobody asked for opens nothing");
    apply(&mut bank, list(0, 1, vec![(0, 100, 5), (3, 200, 1)]), true);
    assert!(bank.open);
    assert_eq!(bank.tabs.len(), 1);
    assert_eq!(bank.slots[0].len(), 2);
    // A partial update changes the named slots only; item 0 empties one.
    apply(&mut bank, list(0, 0, vec![(3, 0, 0), (7, 300, 2)]), true);
    assert_eq!(bank.slots[0].keys().copied().collect::<Vec<_>>(), [0, 7]);
    assert_eq!(
        bank.tabs.len(),
        1,
        "tab info only rides a full tab-0 update"
    );
    apply(&mut bank, Packet::RemainingMoney { remaining: -1 }, true);
    apply(
        &mut bank,
        Packet::Text(Text {
            tab: 0,
            text: b"Officers only".to_vec(),
        }),
        true,
    );
    apply(
        &mut bank,
        Packet::Log(Log {
            tab: MONEY_LOG_TAB,
            entries: vec![Entry {
                kind: 4,
                actor: 9,
                payload: Payload::Money { amount: 100 },
                elapsed: 60,
            }],
        }),
        true,
    );
    assert_eq!(bank.money_remaining, Some(-1));
    assert_eq!(bank.texts[&0], "Officers only");
    assert_eq!(bank.logs[&MONEY_LOG_TAB].entries.len(), 1);
}

#[test]
fn gestures_name_the_vault_and_zero_based_coordinates() {
    use wrathplus_protocol::wrath_guild_bank_query::Query;
    use wrathplus_protocol::wrath_guild_bank_text::Command as T;
    let mut bank = GuildBank::default();
    let mut open = GuildBankOpen::default();
    assert_eq!(
        dbg(command(
            &mut bank,
            &mut open,
            WrathGuildBankRequest::QueryTab { tab: 1 },
            None
        )),
        dbg(None),
        "no vault open"
    );
    open.open(0x77);
    apply(&mut bank, list(0, 1, vec![(4, 100, 5)]), true);
    assert_eq!(
        dbg(command(
            &mut bank,
            &mut open,
            WrathGuildBankRequest::QueryTab { tab: 1 },
            None
        )),
        dbg(Some(ClientCommand::GuildBankQuery(Query::Tab {
            banker: 0x77,
            tab: 0,
            full_update: 1
        })))
    );
    assert_eq!(
        dbg(command(
            &mut bank,
            &mut open,
            WrathGuildBankRequest::QueryLog { tab: 7 },
            None
        )),
        dbg(Some(ClientCommand::NativeGuildBankText(T::QueryLog {
            tab: 6
        }))),
        "tab 7 is the money log"
    );
    assert_eq!(
        dbg(command(
            &mut bank,
            &mut open,
            WrathGuildBankRequest::AutoStoreItem { tab: 1, slot: 5 },
            None
        )),
        dbg(Some(ClientCommand::NativeGuildBankSwap(Swap {
            banker: 0x77,
            transfer: Transfer::AutoStore {
                source: BankSlot {
                    tab: 0,
                    slot: 4,
                    item: 100
                },
                count: 5
            },
        })))
    );
    assert_eq!(
        dbg(command(
            &mut bank,
            &mut open,
            WrathGuildBankRequest::PickupItem { tab: 1, slot: 1 },
            None
        )),
        dbg(None),
        "picking a bank item up waits for the cursor mode"
    );
    assert_eq!(
        dbg(command(
            &mut bank,
            &mut open,
            WrathGuildBankRequest::PickupItem { tab: 1, slot: 1 },
            Some((255, 23, 0))
        )),
        dbg(Some(ClientCommand::NativeGuildBankSwap(Swap {
            banker: 0x77,
            transfer: Transfer::InventoryToBank {
                destination: BankSlot {
                    tab: 0,
                    slot: 0,
                    item: 0
                },
                container: 255,
                container_slot: 23,
                stack_count: 0,
            },
        })))
    );
    // A bag right-click deposits into the current tab's first free slot: slot 0xff, no item.
    let Some(ClientCommand::NativeGuildBankSwap(swap)) =
        crate::ui_items::guild_bank_deposit(open.banker, 2, 0, 1)
    else {
        panic!("a deposit");
    };
    assert_eq!(
        (swap.banker, format!("{:?}", swap.transfer)),
        (
            0x77,
            format!(
                "{:?}",
                Transfer::InventoryToBank {
                    destination: BankSlot {
                        tab: 2,
                        slot: 0xff,
                        item: 0
                    },
                    container: 255,
                    container_slot: 23,
                    stack_count: 0,
                }
            )
        )
    );
    assert_eq!(
        dbg(command(
            &mut bank,
            &mut open,
            WrathGuildBankRequest::Close,
            None
        )),
        dbg(None)
    );
    assert!(open.banker().is_none() && !bank.open);
    // Closing clears the bank guid only (`0x5a4270`): money and the tab count stay readable.
    assert_eq!(bank.tab_purchase(), (false, 1, 5_000));
    assert!(
        crate::ui_items::guild_bank_deposit(open.banker, 2, 0, 1).is_none(),
        "the vault closed"
    );
}

#[test]
fn the_frame_events_follow_the_view() {
    let names = |events: Vec<(&'static str, Vec<ScriptValue>)>| {
        events.into_iter().map(|(e, _)| e).collect::<Vec<_>>()
    };
    let open = WrathGuildBankView {
        open: true,
        money: 10,
        tabs: vec![WrathGuildBankTab::default()],
        slots: vec![Vec::new()],
        tab_text: vec![String::new()],
        ..Default::default()
    };
    assert_eq!(
        names(events(None, &open)),
        [
            "GUILDBANKFRAME_OPENED",
            "GUILDBANK_UPDATE_TABS",
            "GUILDBANK_UPDATE_MONEY",
            "GUILDBANKBAGSLOTS_CHANGED",
            "GUILDBANK_UPDATE_TEXT"
        ]
    );
    let mut richer = open.clone();
    richer.money = 20;
    richer.tab_text[0] = "hi".into();
    let changed = events(Some(&open), &richer);
    assert_eq!(
        names(changed.clone()),
        ["GUILDBANK_UPDATE_MONEY", "GUILDBANK_UPDATE_TEXT"]
    );
    assert_eq!(changed[1].1, [ScriptValue::Int(1)]);
    assert_eq!(
        names(events(Some(&richer), &WrathGuildBankView::default())),
        ["GUILDBANKFRAME_CLOSED"]
    );
    assert!(events(None, &WrathGuildBankView::default()).is_empty());
    // A closed vault's published state (rank rights from the roster, kept money) opens nothing.
    let closed = WrathGuildBankView {
        open: false,
        ..richer
    };
    assert!(events(None, &closed).is_empty());
}

#[test]
fn held_bank_items_move_to_bank_bag_and_worn_slots() {
    let mut bank = GuildBank::default();
    let mut open = GuildBankOpen::default();
    open.open(0x77);
    apply(&mut bank, list(0, 1, vec![(4, 100, 5)]), true);
    let source = BankSlot {
        tab: 0,
        slot: 4,
        item: 100,
    };
    assert_eq!(
        dbg(command(
            &mut bank,
            &mut open,
            WrathGuildBankRequest::MoveItem {
                from_tab: 1,
                from_slot: 5,
                to_tab: 1,
                to_slot: 9,
                count: Some(2)
            },
            None
        )),
        dbg(Some(ClientCommand::NativeGuildBankSwap(Swap {
            banker: 0x77,
            transfer: Transfer::BankToBank {
                destination: BankSlot {
                    tab: 0,
                    slot: 8,
                    item: 0
                },
                source,
                count: 2
            },
        })))
    );
    assert_eq!(
        dbg(command(
            &mut bank,
            &mut open,
            WrathGuildBankRequest::DropOnBag {
                tab: 1,
                slot: 5,
                bag: 0,
                bag_slot: 1,
                count: None
            },
            None
        )),
        dbg(Some(ClientCommand::NativeGuildBankSwap(Swap {
            banker: 0x77,
            transfer: Transfer::BankToInventory {
                source,
                container: 255,
                container_slot: 23,
                stack_count: 0
            },
        }))),
        "the backpack's first slot"
    );
    assert_eq!(
        dbg(command(
            &mut bank,
            &mut open,
            WrathGuildBankRequest::DropOnEquip {
                tab: 1,
                slot: 5,
                equip_slot: 1,
                count: None
            },
            None
        )),
        dbg(Some(ClientCommand::NativeGuildBankSwap(Swap {
            banker: 0x77,
            transfer: Transfer::BankToInventory {
                source,
                container: 255,
                container_slot: 0,
                stack_count: 0
            },
        }))),
        "the head slot"
    );
}

/// `GE_BANK_TEXT_CHANGED` (`0x6d92d0` case `0x13`) queues its 0-based tab; no other event does.
#[test]
fn a_bank_text_change_event_queues_its_tab() {
    use bevy::ecs::system::RunSystemOnce;
    use wrathplus_protocol::types::{guild_event, GuildEventNotice};
    let mut world = World::new();
    world.init_resource::<GuildBank>();
    for (event, param) in [
        (guild_event::BANK_TEXT_CHANGED, "2"),
        (guild_event::MOTD, "3"),
        (guild_event::BANK_TEXT_CHANGED, "x"),
    ] {
        let notice = GuildEventNotice {
            event,
            params: vec![param.into()],
            guid: None,
        };
        world
            .run_system_once_with(text_changed, SessionEvent::GuildEvent(notice))
            .unwrap();
    }
    assert_eq!(world.resource::<GuildBank>().text_changed, [2]);
}

/// The rank rights and the tab count are published with the vault shut: 12340's merchant and
/// guild-control panes read its globals (`CanGuildBankRepair` `0x5cc200`, `GetNumGuildBankTabs`
/// `0x5a44d0`).
#[test]
fn a_shut_vault_still_publishes_rank_rights_and_the_tab_count() {
    use wrathplus_protocol::wrath_guild_bank::{Permissions, TabPermission};
    let permissions = Permissions {
        rank: 0,
        flags: 0x40000,
        money_limit: 0,
        purchased_tabs: 2,
        tabs: std::array::from_fn(|_| TabPermission {
            rights: 1,
            remaining_items: 5,
        }),
    };
    let mut native = crate::ui_guild::NativeGuild::default();
    native.apply_permissions(&permissions);
    let mut bank = GuildBank::default();
    apply(&mut bank, Packet::Permissions(permissions), false);
    let view = view(&bank, &native, &|_, _| (None, None), &|_| None);
    assert!(!view.open);
    assert_eq!((view.tabs.len(), view.rank_rights.len()), (2, 1));
    assert_eq!(view.rank_rights[0].tabs[0], (1, 5));
}

/// A character that is in no guild and never opened a vault is still published a view that is not
/// the default one (it carries the seven tab logs) and is not open, so nothing may take "not the
/// default" for an open vault: the bag right-click did, and swallowed every use and equip.
#[test]
fn a_never_opened_vault_publishes_a_shut_view_that_is_not_the_default() {
    let bank = GuildBank::default();
    let native = crate::ui_guild::NativeGuild::default();
    let view = view(&bank, &native, &|_, _| (None, None), &|_| None);
    assert!(!view.open);
    assert_ne!(view, WrathGuildBankView::default());
    assert_eq!(view.tab_logs.len(), 7);

    let mut s = UiScript::new().unwrap();
    let mut bag = wrathplus_ui::script::ContainerState {
        num_slots: 16,
        ..Default::default()
    };
    bag.slots.insert(
        1,
        wrathplus_ui::script::ContainerSlot {
            item_id: 25,
            count: 1,
            ..Default::default()
        },
    );
    s.set_container(0, Some(bag));
    s.set_wrath_guild_bank(view);
    s.run("UseContainerItem(0, 1)").unwrap();
    assert!(s.take_guild_bank_deposits().is_empty());
    assert_eq!(s.take_container_uses(), vec![(0, 1)]);
}

/// A bank item on the cursor locks its slot, and each lock and release fires
/// `GUILDBANK_ITEM_LOCK_CHANGED` once (`0x5137ec`, `0x51381c`, `0x51940c`).
#[test]
fn a_held_bank_item_fires_the_lock_on_pickup_and_release() {
    let (tx, _rx) = crossbeam_channel::unbounded();
    let mut app = App::new();
    let mut bank = GuildBank::default();
    apply(&mut bank, list(0, 1, vec![(0, 100, 5)]), true);
    app.insert_resource(bank)
        .init_resource::<GuildBankOpen>()
        .init_resource::<crate::ui_guild::NativeGuild>()
        .init_resource::<NameCache>()
        .init_resource::<crate::items::Items>()
        .insert_resource(NetCommands(tx))
        .add_systems(Update, feed_guild_bank);
    let mut s = UiScript::new().unwrap();
    s.set_unit_guids(&wrathplus_ui::script::UnitGuids {
        player: 0x10,
        ..Default::default()
    });
    s.run("n = 0 local f = CreateFrame('Frame') f:RegisterEvent('GUILDBANK_ITEM_LOCK_CHANGED') f:SetScript('OnEvent', function() n = n + 1 end)")
        .unwrap();
    app.insert_non_send_resource(s);
    let after = |app: &mut App, lua: &str| {
        let s = app.world_mut().non_send_resource_mut::<UiScript>();
        s.run(lua).unwrap();
        app.update();
        app.world_mut()
            .non_send_resource_mut::<UiScript>()
            .tick(0.0);
        let s = app.world().non_send_resource::<UiScript>();
        s.eval::<i64>("return n").unwrap()
    };
    assert_eq!(after(&mut app, ""), 0);
    assert_eq!(after(&mut app, "PickupGuildBankItem(1, 1)"), 1);
    assert_eq!(after(&mut app, ""), 1, "held: no new edge");
    assert_eq!(after(&mut app, "ClearCursor()"), 2);
    assert_eq!(after(&mut app, "SplitGuildBankItem(1, 1, 2)"), 3);
    assert_eq!(
        after(
            &mut app,
            "ClearCursor() PickupGuildBankItem(1, 1) ClearCursor()"
        ),
        6
    );
    assert_eq!(after(&mut app, ""), 6);
}
